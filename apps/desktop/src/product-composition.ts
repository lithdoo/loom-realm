import { createHash, randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { createHostraRuntimeHosting, prepareHostraGame, type HostraRunnerPolicy } from "@loomrealm/game-launcher-hostra";
import { runMain, type MainPolicy, type MainSessionResult } from "@loomrealm/main";
import { createSharedStateAuthority, type SharedStateAuthority } from "@loomrealm/shared-state";
import { createHostLifecyclePublisher, createSessionEventFatalLatch, createSessionEventHub, type HostLifecyclePublisher, type SessionEventHub } from "@loomrealm/session-events";
import { createDesktopContentService, prepareDesktopContentView, type DesktopContentGrant, type PreparedDesktopContentView } from "./content-service.js";
import { DesktopDataConnectionBroker } from "./data-broker.js";
import { DESKTOP_BOOTSTRAP_CHANNEL, type DesktopRendererBootstrapEnvelope } from "./desktop-bootstrap.js";
import { connectHostraRpc, type HostraRpc } from "./hostra-rpc.js";
import { createDesktopHostLifecycleEndpoint, type DesktopHostLifecycleEndpoint } from "./host-lifecycle-websocket.js";
import { createLoopbackDataSettlement, type LoopbackDataSettlement } from "./loopback-data-settlement.js";
import { LoopbackRendererControlBinding, type LoopbackRendererDocument } from "./loopback-renderer-control.js";
import {
  createDesktopPresentationEventEndpoint,
  type DesktopPresentationEventEndpoint,
} from "./presentation-events-websocket.js";

// Pinned Hostra 1.0.1-beta.1 terminates its child forcibly after this grace.
const HOSTRA_SHUTDOWN_GRACE_MS = 1_000;
const DEFAULT_DEADLINES: HostraRunnerPolicy & MainPolicy = Object.freeze({
  helloDeadlineMs: 10_000,
  frameDeadlineMs: 10_000,
  terminalCleanupDeadlineMs: 100,
  terminationGraceMs: 100,
  runtimeBootstrapDeadlineMs: 10_000,
  shutdownDeadlineMs: 100,
  terminationDeadlineMs: 250,
});

export interface DesktopProduct {
  readonly windowId: string;
  readonly main: Promise<MainSessionResult>;
  readonly closed: Promise<void>;
  close(): Promise<void>;
}

export interface DesktopProductOptions {
  readonly installationRoot: string;
  readonly window?: DesktopWindowIntent;
  readonly deadlines?: Partial<HostraRunnerPolicy & MainPolicy>;
  readonly signal?: AbortSignal;
  readonly observe?: (event: Readonly<Record<string, unknown> & { type: string }>) => void;
}

export interface DesktopWindowIntent {
  readonly title?: string;
  readonly width?: number;
  readonly height?: number;
  readonly icon?: string;
  readonly fullscreen?: boolean;
}

function hostraWindow(intent: DesktopWindowIntent | undefined) {
  if (intent === undefined) return {};
  if (!intent || typeof intent !== "object" || Array.isArray(intent)) throw new TypeError("Invalid Desktop window intent");
  const { title, width, height, icon, fullscreen } = intent;
  if (title !== undefined && typeof title !== "string") throw new TypeError("Invalid Desktop window title");
  for (const size of [width, height]) {
    if (size !== undefined && (!Number.isSafeInteger(size) || size < 1)) throw new TypeError("Invalid Desktop window size");
  }
  // The pinned Hostra RPC has no native icon or fullscreen controls.
  if (icon !== undefined || (fullscreen !== undefined && fullscreen !== false)) {
    throw new TypeError("Hostra openWindow does not support icon or fullscreen");
  }
  return { title, width, height };
}

export async function startDesktopProduct(options: DesktopProductOptions): Promise<DesktopProduct> {
  const windowOptions = hostraWindow(options.window);
  if (options.deadlines !== undefined && (!options.deadlines || typeof options.deadlines !== "object" ||
      Array.isArray(options.deadlines) || Object.keys(options.deadlines).some((key) => !Object.hasOwn(DEFAULT_DEADLINES, key)))) {
    throw new TypeError("Invalid Desktop deadlines");
  }
  const deadlines = Object.freeze({ ...DEFAULT_DEADLINES, ...options.deadlines });
  if (deadlines.terminationGraceMs >= deadlines.terminationDeadlineMs) {
    throw new TypeError("Runner termination grace must precede Main termination deadline");
  }
  if (deadlines.terminationDeadlineMs >= HOSTRA_SHUTDOWN_GRACE_MS) {
    throw new TypeError("Main termination deadline must precede Hostra forced shutdown");
  }
  const observe = (event: Readonly<Record<string, unknown> & { type: string }>) => { try { options.observe?.(Object.freeze(event)); } catch {} };
  let hostra: HostraRpc | null = null;
  let content: Awaited<ReturnType<typeof createDesktopContentService>> | null = null;
  let preparedView: PreparedDesktopContentView | null = null;
  let runtimeGrant: DesktopContentGrant | null = null;
  let documentGrant: DesktopContentGrant | null = null;
  let documentEpoch = 0;
  let documentControl: LoopbackRendererDocument | null = null;
  let documentData: LoopbackDataSettlement | null = null;
  let documentPresentationEvents: DesktopPresentationEventEndpoint | null = null;
  let documentHostLifecycle: DesktopHostLifecycleEndpoint | null = null;
  let broker: DesktopDataConnectionBroker | null = null;
  let rendererControl: LoopbackRendererControlBinding | null = null;
  let main: Promise<MainSessionResult> | null = null;
  let sharedState: SharedStateAuthority | null = null;
  let sessionEvents: SessionEventHub | null = null;
  let hostLifecycle: HostLifecyclePublisher | null = null;
  let windowId: string | null = null;
  let termination: Promise<void> | null = null;
  let resolveClosed!: () => void;
  const closed = new Promise<void>((resolve) => { resolveClosed = resolve; });
  let startupFailure: unknown = null;
  let startupComplete = false;
  const controller = new AbortController();
  let detachExternalSignal = () => {};

  const retireDocument = (cause: unknown = new Error("Desktop document retired")) => {
    documentEpoch++;
    if (documentControl !== null || documentData !== null || documentGrant !== null) observe({ type: "document-retired" });
    const retiring = documentControl;
    documentControl = null;
    retiring?.retire(cause);
    documentData?.close(); documentData = null;
    void documentPresentationEvents?.close(); documentPresentationEvents = null;
    void documentHostLifecycle?.close(); documentHostLifecycle = null;
    if (documentGrant !== null) content?.revokeGrant(documentGrant);
    documentGrant = null;
  };

  const beginTermination = (reason: unknown, closeWindow: boolean): Promise<void> => {
    if (termination !== null) return termination;
    observe({ type: "termination-began", reason: reason instanceof Error ? reason.message : String(reason) });
    termination = (async () => {
      controller.abort(reason);
      observe({ type: "termination-main-aborted" });
      let mainFailure: unknown = null;
      if (main !== null) {
        observe({ type: "termination-await-main" });
        try { await main; } catch (cause) { mainFailure = cause; }
        observe({ type: "termination-main-finished" });
      }
      sharedState?.terminate();
      sessionEvents?.terminate();
      hostLifecycle?.close();
      retireDocument(reason);
      rendererControl?.close();
      observe({ type: "renderer-control-closed" });
      broker?.close();
      observe({ type: "data-broker-closed" });
      if (runtimeGrant !== null) content?.revokeGrant(runtimeGrant);
      runtimeGrant = null;
      try { await content?.close(); } catch {}
      if (content === null) try { await preparedView?.close(); } catch {}
      observe({ type: "content-closed" });
      if (closeWindow && hostra !== null && windowId !== null) {
        try { await hostra.closeWindow(windowId, AbortSignal.timeout(deadlines.shutdownDeadlineMs)); } catch {}
      }
      try { await hostra?.close(); } catch {}
      detachExternalSignal();
      observe({ type: "product-closed" });
      if (mainFailure !== null) throw mainFailure;
    })();
    void termination.then(resolveClosed, resolveClosed);
    return termination;
  };

  const triggerTermination = (reason: unknown, closeWindow: boolean): void => {
    if (!startupComplete) {
      controller.abort(reason);
      return;
    }
    void beginTermination(reason, closeWindow).catch(() => {});
  };

  if (options.signal !== undefined) {
    const onAbort = () => triggerTermination(options.signal!.reason, false);
    if (options.signal.aborted) onAbort();
    else {
      options.signal.addEventListener("abort", onAbort, { once: true });
      detachExternalSignal = () => options.signal!.removeEventListener("abort", onAbort);
    }
  }

  const assertStarting = () => { if (controller.signal.aborted) throw controller.signal.reason; };

  try {
    observe({ type: "startup-stage", stage: "connect-hostra" });
    hostra = await connectHostraRpc(controller.signal);
    assertStarting();
    observe({ type: "startup-stage", stage: "prepare" });
    const installationRoot = options.installationRoot;
    const prepared = await prepareHostraGame({ source: { installationRoot }, runnerPolicy: deadlines });
    let fatalListener: (() => void) | null = null;
    let fatalLatched = false;
    sharedState = createSharedStateAuthority(prepared.state, {
      onFatal() {
        fatalLatched = true;
        fatalListener?.();
      },
    });
    observe({ type: "startup-stage", stage: "shared-state" });
    const sharedStateFatal = Object.freeze({
      subscribe(listener: () => void) {
        fatalListener = listener;
        if (fatalLatched) queueMicrotask(listener);
        return () => { if (fatalListener === listener) fatalListener = null; };
      },
    });
    const sessionEventsFatal = createSessionEventFatalLatch();
    sessionEvents = createSessionEventHub({ onFatal: () => sessionEventsFatal.report() });
    hostLifecycle = createHostLifecyclePublisher(sessionEvents, { sessionEpoch: randomBytes(24).toString("hex") });
    observe({ type: "startup-stage", stage: "session-events" });
    const view = await prepareDesktopContentView(prepared);
    preparedView = view;
    assertStarting();
    const entryScript = await readFile(new URL("./browser/renderer.js", import.meta.url));
    const presentation = JSON.parse(await readFile(join(installationRoot, "presentation.json"), "utf8")) as unknown;
    broker = new DesktopDataConnectionBroker({ observeCandidate: (event) => observe({ ...event, type: `data-${event.type}` }) });
    rendererControl = new LoopbackRendererControlBinding();
    content = await createDesktopContentService({
      view,
      trustedShell: {
      entryScript,
      bootstrap: async (signal): Promise<DesktopRendererBootstrapEnvelope> => {
        retireDocument(new Error("Fresh top-level document navigation"));
        const epoch = documentEpoch;
        const assertCurrent = () => {
          controller.signal.throwIfAborted();
          signal.throwIfAborted();
          if (epoch !== documentEpoch) throw new Error("Desktop document superseded");
        };
        const control = await rendererControl!.beginDocument(signal);
        let settlement: LoopbackDataSettlement | null = null;
        let presentationEvents: DesktopPresentationEventEndpoint | null = null;
        let lifecycleEvents: DesktopHostLifecycleEndpoint | null = null;
        let grant: DesktopContentGrant | null = null;
        try {
          settlement = await createLoopbackDataSettlement();
          assertCurrent();
          broker!.attachWindowRenderer(control.rendererControlToken, settlement);
          presentationEvents = await createDesktopPresentationEventEndpoint(async (event) => {
            if (!broker!.authorizesPresentationEvent(
              control.rendererControlToken,
              event.ownerSubsystemKey,
              event.generation,
            )) return false;
            const publisher = sessionEvents!.createDelegatedPublisher(event.ownerSubsystemKey);
            await publisher.publish(
              event.channel,
              event.type,
              event.payload,
              event.broadcast ? undefined : event.ownerSubsystemKey,
            );
            return true;
          });
          lifecycleEvents = await createDesktopHostLifecycleEndpoint((state) => hostLifecycle!.publish(state));
          assertCurrent();
          grant = content!.createSessionGrant({ permissions: ["resources"], lifetime: control.lifetime });
          const access = content!.access(grant);
          documentControl = control;
          documentData = settlement;
          documentPresentationEvents = presentationEvents;
          documentHostLifecycle = lifecycleEvents;
          documentGrant = grant;
          control.lifetime.addEventListener("abort", () => {
            if (documentControl === control) retireDocument(control.lifetime.reason);
          }, { once: true });
          observe({ type: "document-bootstrap", rendererIdentity: createHash("sha256").update(control.rendererIdentity).digest("hex") });
          return Object.freeze({
            channel: DESKTOP_BOOTSTRAP_CHANNEL,
            rendererControlToken: control.rendererControlToken,
            rendererIdentity: control.rendererIdentity,
            controlEndpoint: control.controlEndpoint,
            dataSettlementEndpoint: settlement.endpoint,
            presentationEventsEndpoint: presentationEvents.endpoint,
            hostLifecycleEndpoint: lifecycleEvents.endpoint,
            content: Object.freeze({ origin: access.origin.href, installationId: access.installationId, token: access.token }),
            presentation,
          });
        } catch (cause) {
          control.retire(cause); settlement?.close(); void presentationEvents?.close(); void lifecycleEvents?.close(); if (grant !== null) content!.revokeGrant(grant);
          throw cause;
        }
      },
      },
    });
    assertStarting();
    observe({ type: "startup-stage", stage: "content" });
    if (content.shell === null) throw new Error("Desktop shell unavailable");
    runtimeGrant = content.createSessionGrant({ permissions: ["records", "groups", "resources"], lifetime: controller.signal });
    const runtimeAccess = content.access(runtimeGrant);

    const runtimeHosting = createHostraRuntimeHosting({
      launchPlan: prepared.launchPlan,
      contentAccess: { origin: runtimeAccess.origin.href, installationId: runtimeAccess.installationId, token: runtimeAccess.token },
      onRuntimeDataProvisioner: broker.onRuntimeDataProvisioner,
      sharedStateAuthority: sharedState,
      sessionEventHub: sessionEvents,
    });
    main = runMain({
      bootstrap: prepared.logicalBootstrap,
      policy: deadlines,
      signal: controller.signal,
      platform: Object.freeze({
        scheduler: Object.freeze({ schedule(delayMs: number, callback: () => void) { const timer = setTimeout(callback, delayMs); return () => clearTimeout(timer); } }),
        opaqueMaterial: Object.freeze({ generate: () => randomBytes(32).toString("base64url") }),
        runtimeHosting,
        rendererControl: rendererControl.binding,
        dataConnections: broker.sink,
        sharedStateFatal,
        sessionEventsFatal: sessionEventsFatal.source,
      }),
    });
    observe({ type: "startup-stage", stage: "main" });
    void main.then(
      (result) => {
        observe({ type: "main-settled", result: result.kind });
        if (result.kind !== "shutdown") triggerTermination(new Error(`Main settled: ${result.kind}`), true);
      },
      (cause) => { observe({ type: "main-rejected", cause: cause instanceof Error ? cause.stack ?? cause.message : String(cause) }); triggerTermination(cause, false); },
    );
    const requestedWindowId = `loomrealm-${randomBytes(16).toString("base64url")}`;
    const detachEvents = hostra.onEvent((event) => {
      if (event.type === "window.closed" && event.data.windowId === (windowId ?? requestedWindowId)) triggerTermination(new Error("Hostra Window closed"), false);
      if (event.type === "host.shuttingDown") triggerTermination(new Error("Hostra shutting down"), false);
    });
    try {
      windowId = await hostra.openWindow({ ...windowOptions, id: requestedWindowId, loadUrl: content.shell.href }, controller.signal);
    } catch (cause) {
      // The host may already have created the window before cancellation.
      if (controller.signal.aborted) windowId = requestedWindowId;
      throw cause;
    }
    observe({ type: "startup-stage", stage: "window-open", windowId });
    void hostra.closed.then((cause) => { detachEvents(); triggerTermination(cause, false); });
    assertStarting();
    startupComplete = true;
    const productMain = main;
    const productWindowId = windowId;
    return Object.freeze({
      windowId: productWindowId,
      main: productMain,
      closed,
      close: () => beginTermination(new Error("Desktop product close requested"), true),
    });
  } catch (cause) {
    startupFailure = cause;
    try { await beginTermination(cause, windowId !== null); } catch {}
    throw startupFailure;
  }
}
