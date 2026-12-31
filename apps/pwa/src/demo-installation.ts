import { digest } from "./offline-format.mjs";
import { installIndex, reusableFixture, type InstallationIndex } from "./installer.js";
import { MAX_CONTENT_ENTRIES, MAX_EXECUTABLE_MODULES, MAX_OBJECT_BYTES } from "./installation-limits.mjs";

export interface FixtureContent {
  readonly databasePath: string;
  readonly kind: "record" | "group" | "resource";
  readonly namespace: string;
  readonly key: string;
  readonly mime: string;
  readonly body: Blob;
}

export interface FixtureModule {
  readonly logicalModule: string;
  readonly mime: "text/javascript" | "application/javascript";
  readonly body: Blob;
}

export interface FixtureInput {
  readonly formatVersion: 1;
  readonly gameEntryText: string;
  readonly launchManifestText: string;
  readonly content: readonly FixtureContent[];
  readonly executables: readonly FixtureModule[];
}

declare const __LOOMREALM_GAME_COMMON_CONTROLS_SOURCE__: string;

export const DEMO_EXECUTABLE = `
export default (scope) => ({
  async frame(frame) {
    let resolveSessionEvent;
    const sessionEventReceived = new Promise((resolve) => { resolveSessionEvent = resolve; });
    const sessionEventSubscription = await scope.events.subscribe(["demo/session"], resolveSessionEvent);
    await scope.events.publish("demo/session", "frame-started", { source: frame.params.source });
    const sessionEvent = await sessionEventReceived;
    sessionEventSubscription.close();
    const sessionEventClosed = await sessionEventSubscription.closed;
    const content = await scope.content.record("Demo", "struct.demo", "config");
    const key = { namespace: "demo", key: "visits" };
    const snapshot = await scope.state.read([key]);
    const current = snapshot.records[0];
    const visits = typeof current.value === "number" ? current.value + 1 : 1;
    await scope.state.commit({
      conditions: [{ key, version: current.version }],
      writes: [{ type: "put", key, value: visits }]
    });
    const domain = scope.createRenderDomain({
      zIndex: 0,
      roots: [{
        key: "demo-root",
        tag: "lr-demo-panel",
        attrs: {
          id: "loomrealm-demo",
          "data-content": content.value.message,
          "data-visits": String(visits),
          "data-viewport": "pending",
          "aria-label": "LoomRealm PWA demo"
        },
        data: { title: "LoomRealm PWA" },
        children: []
      }, {
        key: "demo-keyboard-input",
        tag: "game-keyboard-input",
        attrs: {},
        data: {},
        children: []
      }]
    });
    const stopViewport = scope.viewport.subscribe((viewport) => {
      if (viewport) domain.update({ nodes: [{ key: "demo-root", attrs: { set: { "data-viewport": viewport.width + "x" + viewport.height } } }] });
    });
    let resolveOutcome;
    const outcome = new Promise((resolve) => { resolveOutcome = resolve; });
    let keyboardSubscription;
    const finish = (value) => {
      stopViewport();
      keyboardSubscription?.close();
      resolveOutcome(value);
    };
    keyboardSubscription = await scope.events.subscribe(["keyboard.event"], (message) => {
      const event = message.payload?.data;
      if (event?.action === "down" && event?.code === "Enter") finish({
        type: "completed",
        value: {
          result: "demo-complete",
          visits,
          content: content.value.message,
          sessionEvent: {
            channel: sessionEvent.channel,
            type: sessionEvent.type,
            payload: sessionEvent.payload,
            source: sessionEvent.source,
            closed: sessionEventClosed
          }
        }
      });
    });
    frame.signal.addEventListener("abort", () => finish({ type: "cancelled" }), { once: true });
    return await outcome;
  }
});
`.trim();

export const DEMO_PRESENTATION = Object.freeze({
  formatVersion: 1,
  scripts: Object.freeze([{ databasePath: "Demo", namespace: "Presentation", key: "controls/device-input.browser.js" }]),
  styles: Object.freeze([]),
});

export function createDemoInstallationBundle(): FixtureInput {
  return Object.freeze({
    formatVersion: 1,
    gameEntryText: JSON.stringify({
      formatVersion: 1,
      state: { records: [{ namespace: "demo", key: "visits", value: 0 }] },
      initial: { subsystem: "demo", input: { source: "pwa" } },
      subsystems: [{ key: "demo" }],
    }),
    launchManifestText: JSON.stringify({
      formatVersion: 1,
      subsystems: [{ key: "demo", module: "subsystems/demo.mjs" }],
    }),
    content: Object.freeze([
      Object.freeze({ databasePath: "Demo", kind: "record", namespace: "struct.demo", key: "config", mime: "application/json; charset=utf-8", body: new Blob([JSON.stringify({ message: "ready" })], { type: "application/json; charset=utf-8" }) }),
      Object.freeze({ databasePath: "Demo", kind: "group", namespace: "group.demo", key: "items", mime: "application/x-ndjson; charset=utf-8", body: new Blob(['{"id":1}\n{"id":2}\n'], { type: "application/x-ndjson; charset=utf-8" }) }),
      Object.freeze({ databasePath: "Demo", kind: "resource", namespace: "resource.demo", key: "hello.txt", mime: "text/plain; charset=utf-8", body: new Blob(["LoomRealm PWA"], { type: "text/plain; charset=utf-8" }) }),
      Object.freeze({ databasePath: "Demo", kind: "resource", namespace: "resource.demo", key: "nested/hello.txt", mime: "text/plain; charset=utf-8", body: new Blob(["Nested LoomRealm PWA"], { type: "text/plain; charset=utf-8" }) }),
      Object.freeze({ databasePath: "Demo", kind: "resource", namespace: "resource.Presentation", key: "controls/device-input.browser.js", mime: "text/javascript; charset=utf-8", body: new Blob([__LOOMREALM_GAME_COMMON_CONTROLS_SOURCE__], { type: "text/javascript; charset=utf-8" }) }),
    ]),
    executables: Object.freeze([
      Object.freeze({ logicalModule: "subsystems/demo.mjs", mime: "text/javascript", body: new Blob([DEMO_EXECUTABLE], { type: "text/javascript" }) }),
    ]),
  });
}

// Demo and qualification fixtures supply local blobs instead of fetching files.
// A fixture object is one pack. Validation and publication use the production installer.
export async function installFixture(input: FixtureInput, signal = new AbortController().signal) {
  if (input.formatVersion !== 1 || !Array.isArray(input.content) || !Array.isArray(input.executables) ||
      input.content.length > MAX_CONTENT_ENTRIES || input.executables.length > MAX_EXECUTABLE_MODULES) throw Error("Invalid fixture");
  const files = new Map<string, Blob>();
  async function reference<T extends { body: Blob }>(entry: T) {
    const { body, ...fields } = entry;
    if (!(body instanceof Blob) || body.size > MAX_OBJECT_BYTES) throw Error("Invalid fixture body");
    const pack = await digest(await body.arrayBuffer());
    files.set(pack, body);
    return { ...fields, pack, offset: 0, size: body.size, contentVersion: "sha256:" + pack };
  }
  const content: InstallationIndex["content"] = [], executables: InstallationIndex["executables"] = [];
  for (const entry of input.content) content.push(await reference(entry as FixtureContent));
  for (const entry of input.executables) executables.push(await reference(entry as FixtureModule));
  return installIndex({
    version: 2, gameEntryText: input.gameEntryText, launchManifestText: input.launchManifestText, presentation: { formatVersion: 1, scripts: [], styles: [] },
    content, executables, packs: Array.from(files, ([hash, file]) => ({ hash, size: file.size })),
  }, { signal, write: (pack, writer) => writer.write(files.get(pack.hash)!) });
}

export async function demoInstallation() {
  const key = "loomrealm-demo-installation-v2";
  const installation = await reusableFixture(localStorage.getItem(key)) ?? await installFixture(createDemoInstallationBundle());
  localStorage.setItem(key, installation.installationId);
  return { installationId: installation.installationId, presentation: DEMO_PRESENTATION };
}
