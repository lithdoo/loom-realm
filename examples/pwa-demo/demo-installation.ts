import { collectInstallationGarbage } from "../../apps/pwa/src/offline-gc.js";
import type { PwaProductLaunchSelection } from "../../apps/pwa/src/window-product.js";
import { digest } from "../../apps/pwa/src/offline-format.mjs";
import { installIndex, reusableFixture, type InstallationIndex } from "../../apps/pwa/src/installer.js";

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

import { DEMO_EXECUTABLE } from "./executable.mjs";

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
  if (input.formatVersion !== 1 || !Array.isArray(input.content) || !Array.isArray(input.executables)) throw Error("Invalid fixture");
  const files = new Map<string, Blob>();
  async function reference<T extends { body: Blob }>(entry: T) {
    const { body, ...fields } = entry;
    if (!(body instanceof Blob)) throw Error("Invalid fixture body");
    const pack = await digest(await body.arrayBuffer());
    files.set(pack, body);
    return { ...fields, pack, offset: 0, size: body.size, contentVersion: "sha256:" + pack };
  }
  const content: InstallationIndex["content"] = [], executables: InstallationIndex["executables"] = [];
  for (const entry of input.content) content.push(await reference(entry as FixtureContent));
  for (const entry of input.executables) executables.push(await reference(entry as FixtureModule));
  return installIndex({
    version: 3, gameEntryText: input.gameEntryText, launchManifestText: input.launchManifestText, presentation: { formatVersion: 1, scripts: [], styles: [] },
    content, executables, packs: Array.from(files, ([hash, file]) => ({ hash, size: file.size })),
  }, { signal, write: (pack, writer) => writer.write(files.get(pack.hash)!) });
}

export async function demoInstallation(_generation: string, signal: AbortSignal, selection: PwaProductLaunchSelection | null) {
  await collectInstallationGarbage();
  signal.throwIfAborted();
  if (selection) return selection;
  const key = "loomrealm-demo-installation-v2";
  const installation = await reusableFixture(localStorage.getItem(key)) ?? await installFixture(createDemoInstallationBundle());
  localStorage.setItem(key, installation.installationId);
  return { installationId: installation.installationId, presentation: DEMO_PRESENTATION };
}
