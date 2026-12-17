import type { MessageCarrier } from "@loomrealm/foundation";
import type { RendererDataBinding } from "@loomrealm/platform-ports";
import {
  createRendererControlHolder,
  createRendererPresentationEventBinding,
  type PresentationEventPublication,
  type RendererPresentationEventBinding,
} from "@loomrealm/renderer";
import { RendererResourceError, type RendererResourceClient } from "@loomrealm/renderer/resource-client";
import {
  attachRendererPresentation,
  bootstrapWebPresentation,
  prepareWebPresentationV1,
  WebProjector,
  type PreparedBootstrapResource,
  type ResolvedBootstrapResource,
  type WebPresentationResourceRefV1,
} from "@loomrealm/renderer/web-presentation";
import {
  createBrowserRendererViewportSource,
} from "@loomrealm/renderer/browser-window";
import { pwaPath } from "./base-path.js";
import { createMessagePortCarrier } from "./message-port-carrier.js";

// Bootstrap scripts/styles are document capabilities, not Session
// capabilities. Keep their verified blob URLs and evaluation facts across a
// BFCache-restored fresh Session so a script cannot be evaluated twice in the
// same Window (custom-element registration is intentionally one-shot).
const bootstrapResourceCache = new Map<string, ResolvedBootstrapResource>();
const loadedBootstrapResources = new Set<string>();
let documentBootstrapFailure: unknown | null = null;

function bootstrapCacheKey(installationId: string, ref: WebPresentationResourceRefV1): string {
  return JSON.stringify([installationId, ref.databasePath, ref.namespace, ref.key]);
}

function preparedBootstrapKey(kind: "script" | "style", resource: PreparedBootstrapResource): string {
  return JSON.stringify([kind, resource.databasePath, resource.namespace, resource.key, resource.contentVersion]);
}

const CONTENT_VERSION = /^sha256:[0-9a-f]{64}$/;

function contentResourcePath(installationId: string, databasePath: string, namespace: string, key: string): string {
  const database = databasePath.split("/").map(encodeURIComponent).join("/");
  const resourceKey = key.split("/").map(encodeURIComponent).join("/");
  return `/_lr/v1/games/${encodeURIComponent(installationId)}/databases/${database}/$db/resources/${encodeURIComponent(namespace)}/${resourceKey}`;
}

function presentationStatus(status: number): RendererResourceError {
  if (status === 404) return new RendererResourceError("not-found");
  if (status === 409) return new RendererResourceError("conflict");
  if (status === 422) return new RendererResourceError("invalid");
  return new RendererResourceError("unavailable");
}

/** Same-origin Presentation resource reader. Errors are RendererResourceError so the Presentation façade keeps the Content problem mapping. */
export function createPwaRendererResourceClient(installationId: string, lifetimeSignal: AbortSignal): RendererResourceClient {
  return Object.freeze({
    async resource(databasePath: string, namespace: string, key: string, expectedContentVersion: string, localSignal?: AbortSignal) {
      if (lifetimeSignal.aborted || localSignal?.aborted) throw new RendererResourceError("cancelled");
      const fetchSignal = localSignal === undefined ? lifetimeSignal : AbortSignal.any([lifetimeSignal, localSignal]);
      try {
        const response = await fetch(pwaPath(contentResourcePath(installationId, databasePath, namespace, key)), { signal: fetchSignal });
        if (!response.ok) throw presentationStatus(response.status);
        const contentVersion = response.headers.get("x-loom-content-version");
        const mime = response.headers.get("content-type");
        if (!contentVersion || !CONTENT_VERSION.test(contentVersion) || response.headers.get("etag") !== `"${contentVersion}"` || !mime) {
          throw new RendererResourceError("invalid");
        }
        if (contentVersion !== expectedContentVersion) throw new RendererResourceError("conflict");
        return Object.freeze({ bytes: Uint8Array.from(new Uint8Array(await response.arrayBuffer())), mime, contentVersion });
      } catch (error) {
        if (error instanceof RendererResourceError) throw error;
        if (fetchSignal.aborted) throw new RendererResourceError("cancelled");
        throw new RendererResourceError("unavailable");
      }
    },
  });
}

function observeCarrierClose(carrier: MessageCarrier): void {
  void carrier.close().catch((cause) => console.error("PWA Renderer Data carrier close failed", cause));
}

interface PendingPresentationEvent {
  readonly event: PresentationEventPublication;
  resolve(): void;
  reject(cause: unknown): void;
}

class PwaPresentationEventBinding implements RendererPresentationEventBinding {
  private current: { readonly carrier: MessageCarrier; readonly binding: RendererPresentationEventBinding } | null = null;
  private readonly pending: PendingPresentationEvent[] = [];
  private closed = false;

  publish(event: PresentationEventPublication): Promise<void> {
    if (this.closed) return Promise.reject(new Error("PWA Presentation Events binding closed"));
    if (this.current !== null) return this.current.binding.publish(event);
    return new Promise((resolve, reject) => { this.pending.push({ event, resolve, reject }); });
  }

  install(port: MessagePort): void {
    if (this.closed || this.current !== null) throw new Error("PWA Presentation Events already installed");
    const carrier = createMessagePortCarrier(port);
    this.current = Object.freeze({ carrier, binding: createRendererPresentationEventBinding(carrier) });
    const pending = this.pending.splice(0);
    void (async () => {
      for (const item of pending) {
        if (this.closed) { item.reject(new Error("PWA Presentation Events binding closed")); continue; }
        try { await this.current!.binding.publish(item.event); item.resolve(); }
        catch (cause) { item.reject(cause); }
      }
    })();
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    const failure = new Error("PWA Presentation Events binding closed");
    for (const item of this.pending.splice(0)) item.reject(failure);
    if (this.current !== null) observeCarrierClose(this.current.carrier);
    this.current = null;
  }
}

interface DataTuple { readonly subsystemKey: string; readonly generation: number; readonly dataProfile: string }
interface DataSlot { current: { readonly tuple: DataTuple; readonly connectionId: string; readonly carrier: MessageCarrier; delivered: boolean } | null; waiter: { readonly tuple: DataTuple; readonly signal: AbortSignal; resolve(carrier: MessageCarrier): void; reject(cause: unknown): void } | null }

function same(left: DataTuple, right: DataTuple): boolean {
  return left.subsystemKey === right.subsystemKey && left.generation === right.generation && left.dataProfile === right.dataProfile;
}

export class PwaRendererDataBinding {
  readonly binding: RendererDataBinding;
  private readonly slots = new Map<string, DataSlot>();
  private closed = false;

  constructor() {
    this.binding = Object.freeze({ acquire: (subsystemKey: string, generation: number, dataProfile: string, signal: AbortSignal) => this.acquire({ subsystemKey, generation, dataProfile }, signal) });
  }

  private slot(key: string): DataSlot {
    let value = this.slots.get(key);
    if (value === undefined) { value = { current: null, waiter: null }; this.slots.set(key, value); }
    return value;
  }

  private acquire(tuple: DataTuple, signal: AbortSignal): Promise<MessageCarrier> {
    if (this.closed || signal.aborted) return Promise.reject(signal.reason ?? new Error("Renderer Data closed"));
    const slot = this.slot(tuple.subsystemKey);
    if (slot.current !== null && !slot.current.delivered && same(slot.current.tuple, tuple)) { slot.current.delivered = true; return Promise.resolve(slot.current.carrier); }
    if (slot.waiter !== null) return Promise.reject(new Error("Renderer Data acquire already pending"));
    return new Promise((resolve, reject) => {
      const waiter = { tuple, signal, resolve, reject };
      slot.waiter = waiter;
      signal.addEventListener("abort", () => { if (slot.waiter === waiter) { slot.waiter = null; reject(signal.reason); } }, { once: true });
    });
  }

  install(tuple: DataTuple, connectionId: string, port: MessagePort): void {
    if (this.closed) throw new Error("Renderer Data closed");
    if (typeof connectionId !== "string" || connectionId.length === 0) throw new TypeError("Invalid Renderer Data connection identity");
    const slot = this.slot(tuple.subsystemKey);
    if (slot.current !== null) throw new Error("Renderer Data must be revoked before replacement");
    const current = { tuple, connectionId, carrier: createMessagePortCarrier(port), delivered: false };
    slot.current = current;
    const waiter = slot.waiter;
    if (waiter !== null && same(waiter.tuple, tuple) && !waiter.signal.aborted) { slot.waiter = null; current.delivered = true; waiter.resolve(current.carrier); }
  }

  revoke(tuple: DataTuple, connectionId: string): void {
    if (this.closed) return;
    const slot = this.slots.get(tuple.subsystemKey);
    const current = slot?.current;
    if (current === null || current === undefined || !same(current.tuple, tuple) || current.connectionId !== connectionId) return;
    slot!.current = null;
    observeCarrierClose(current.carrier);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    for (const slot of this.slots.values()) { if (slot.current !== null) observeCarrierClose(slot.current.carrier); slot.waiter?.reject(new Error("Renderer Data closed")); }
    this.slots.clear();
  }
}

export interface PwaRendererHost {
  readonly data: PwaRendererDataBinding;
  installControl(token: string, port: MessagePort): void;
  installPresentationEvents(port: MessagePort): void;
  close(): void;
}

export async function createPwaRendererHost(installationId: string, presentation: unknown, signal: AbortSignal, onProjection?: (valid: boolean) => void): Promise<PwaRendererHost> {
  if (documentBootstrapFailure !== null) {
    throw new Error("PWA presentation bootstrap previously failed in this document", { cause: documentBootstrapFailure });
  }
  if (!customElements.get("lr-demo-panel")) {
    customElements.define("lr-demo-panel", class extends HTMLElement {
      receiveRenderData(data: Readonly<Record<string, unknown>>): void {
        this.textContent = typeof data.title === "string" ? data.title : "";
      }
    });
  }
  const data = new PwaRendererDataBinding();
  const presentationEvents = new PwaPresentationEventBinding();
  const holder = createRendererControlHolder(
    data.binding,
    createBrowserRendererViewportSource(window),
    presentationEvents,
  );
  const createdBootstrapResources = new Set<string>();
  let bootstrapBegan = false;
  const resolveBootstrapResource = async (ref: WebPresentationResourceRefV1): Promise<ResolvedBootstrapResource> => {
    const cacheKey = bootstrapCacheKey(installationId, ref);
    const cached = bootstrapResourceCache.get(cacheKey);
    if (cached !== undefined) return cached;
    const response = await fetch(pwaPath(contentResourcePath(installationId, ref.databasePath, `resource.${ref.namespace}`, ref.key)), { signal });
    if (!response.ok) throw new Error("PWA presentation bootstrap resource unavailable");
    const contentVersion = response.headers.get("x-loom-content-version");
    const mime = response.headers.get("content-type");
    if (contentVersion === null || mime === null) throw new Error("PWA presentation bootstrap metadata unavailable");
    const browserSource = URL.createObjectURL(new Blob([await response.arrayBuffer()], { type: mime }));
    const resolved = Object.freeze({ contentVersion, mime, browserSource });
    bootstrapResourceCache.set(cacheKey, resolved);
    createdBootstrapResources.add(cacheKey);
    return resolved;
  };
  try {
    const prepared = await prepareWebPresentationV1(presentation, resolveBootstrapResource);
    const styles = Object.freeze(prepared.styles.filter((resource) => !loadedBootstrapResources.has(preparedBootstrapKey("style", resource))));
    const scripts = Object.freeze(prepared.scripts.filter((resource) => !loadedBootstrapResources.has(preparedBootstrapKey("script", resource))));
    const previousHeadChildren = new Set(document.head.children);
    try {
      bootstrapBegan = true;
      await bootstrapWebPresentation(window, Object.freeze({ styles, scripts }), () => {});
    } catch (cause) {
      for (const child of [...document.head.children]) if (!previousHeadChildren.has(child)) child.remove();
      throw cause;
    }
    for (const resource of styles) loadedBootstrapResources.add(preparedBootstrapKey("style", resource));
    for (const resource of scripts) loadedBootstrapResources.add(preparedBootstrapKey("script", resource));
    // The browser has loaded/evaluated these document capabilities. Their
    // blob bytes need not stay addressable for the lifetime of later Sessions.
    for (const cacheKey of createdBootstrapResources) {
      const resource = bootstrapResourceCache.get(cacheKey);
      if (resource !== undefined) URL.revokeObjectURL(resource.browserSource);
    }
  } catch (cause) {
    if (bootstrapBegan) documentBootstrapFailure = cause;
    data.close();
    for (const cacheKey of createdBootstrapResources) {
      const resource = bootstrapResourceCache.get(cacheKey);
      if (resource !== undefined) URL.revokeObjectURL(resource.browserSource);
      bootstrapResourceCache.delete(cacheKey);
    }
    throw cause;
  }
  const resourceClient = createPwaRendererResourceClient(installationId, signal);
  let failed = false;
  let controlInstalled = false;
  let projected = false;
  let projecting = 0;
  const notify = () => onProjection?.(controlInstalled && !!holder.current() && projected && !failed && !signal.aborted);
  const projector = new WebProjector({
    document, resourceClient,
    reportFailure(cause) {
      failed = true;
      notify();
      console.error("LoomRealm presentation failed", cause);
      document.documentElement.dataset.loomrealmPresentation = "failed";
      document.documentElement.dataset.loomrealmPresentationError = cause instanceof Error ? cause.message : String(cause);
    },
  });
  const detach = attachRendererPresentation(holder, onProjection ? {
    reevaluate(source, emit) {
      projecting++;
      try { projector.reevaluate(source, emit); }
      catch (cause) { failed = true; throw cause; }
      finally {
        if (--projecting === 0) {
          projected = !!source.read()?.subsystems.some(s => s.eligible && s.domains.some(d => d.roots.length > 0));
          notify();
        }
      }
    },
    deliverRenderEvent(event) { projector.deliverRenderEvent(event); },
  } : projector);
  document.documentElement.dataset.loomrealmPresentation = "ready";
  let installed = false;
  let closed = false;
  return Object.freeze({
    data,
    installControl(token: string, port: MessagePort) {
      if (installed || signal.aborted) throw new Error("Renderer Control already installed");
      installed = true;
      const connected = holder.connect({ carrier: createMessagePortCarrier(port), rendererControlToken: token });
      void connected.then(
        (outcome) => { controlInstalled = outcome.kind === "installed"; notify(); document.documentElement.dataset.loomrealmRenderer = outcome.kind; },
        (cause) => { console.error("PWA Renderer Control failed", cause); document.documentElement.dataset.loomrealmRenderer = "failed"; },
      );
    },
    installPresentationEvents(port: MessagePort) {
      presentationEvents.install(port);
    },
    close() {
      if (closed) return;
      closed = true;
      data.close(); presentationEvents.close(); detach(); projector.teardown();
    },
  });
}
