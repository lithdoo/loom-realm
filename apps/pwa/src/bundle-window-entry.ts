import { moduleDirectoryPath } from "./base-path.js";
import type { PwaInstallationBundleV1 } from "./installation-bundle.js";
import { ensurePwaBundle, reusablePwaInstallation } from "./installer.js";
import { startPwaProduct } from "./window-product.js";

interface PwaInstallationBundleFileV1 {
  readonly formatVersion: 1;
  readonly bundleId: string;
  readonly gameEntryText: string;
  readonly launchManifestText: string;
  readonly presentation: unknown;
  readonly executables: readonly {
    readonly logicalModule: string;
    readonly mime: "text/javascript" | "application/javascript";
    readonly source: string;
    readonly contentVersion: string;
  }[];
  readonly content: readonly {
    readonly databasePath: string;
    readonly kind: "record" | "group" | "resource";
    readonly namespace: string;
    readonly key: string;
    readonly mime: string;
    readonly encoding: "base64";
    readonly body: string;
  }[];
}

function decodeBlob(body: string, mime: string): Blob {
  const binary = atob(body);
  const buffer = new ArrayBuffer(binary.length);
  const bytes = new Uint8Array(buffer);
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  return new Blob([buffer], { type: mime });
}

function storageKey(bundleId: string): string {
  return "loomrealm-pwa-installation-v1:" + (moduleDirectoryPath() || "/") + ":" + bundleId;
}

async function loadBundle(): Promise<{
  readonly bundleId: string;
  readonly presentation: unknown;
  readonly bundle: PwaInstallationBundleV1;
}> {
  const response = await fetch(new URL("installation-bundle.json", import.meta.url), { cache: "no-store" });
  if (!response.ok) throw new Error("PWA installation bundle unavailable");
  const value = await response.json() as PwaInstallationBundleFileV1;
  if (value.formatVersion !== 1) throw new Error("Unsupported PWA installation bundle version");
  if (typeof value.bundleId !== "string" || value.bundleId.length === 0) throw new Error("PWA installation bundle identity unavailable");
  if (typeof value.gameEntryText !== "string" || typeof value.launchManifestText !== "string") {
    throw new Error("PWA installation bundle manifests unavailable");
  }
  if (!Array.isArray(value.executables) || !Array.isArray(value.content)) {
    throw new Error("PWA installation bundle entries unavailable");
  }
  return Object.freeze({
    bundleId: value.bundleId,
    presentation: value.presentation,
    bundle: Object.freeze({
      formatVersion: 1 as const,
      gameEntryText: value.gameEntryText,
      launchManifestText: value.launchManifestText,
      content: Object.freeze(value.content.map((entry) => {
        if (entry.encoding !== "base64" || typeof entry.databasePath !== "string") throw new Error("Unsupported PWA Content encoding");
        return Object.freeze({
          databasePath: entry.databasePath,
          kind: entry.kind,
          namespace: entry.namespace,
          key: entry.key,
          mime: entry.mime,
          body: decodeBlob(entry.body, entry.mime),
        });
      })),
      executables: Object.freeze(value.executables.map((entry) => Object.freeze({
        logicalModule: entry.logicalModule,
        mime: entry.mime,
        body: new Blob([entry.source], { type: entry.mime }),
      }))),
    }),
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

async function readLaunchIdentity(): Promise<{ readonly bundleId: string; readonly presentation: unknown } | null> {
  const response = await fetch(new URL("installation-launch.json", import.meta.url), { cache: "no-store" });
  if (!response.ok) return null;
  const value = await response.json() as unknown;
  if (!isRecord(value) || typeof value.bundleId !== "string" || !/^loomrealm-pwa-sha256-[0-9a-f]{64}$/.test(value.bundleId)) return null;
  if (!isRecord(value.presentation)) return null;
  return { bundleId: value.bundleId, presentation: value.presentation };
}

startPwaProduct(async () => {
  const identity = await readLaunchIdentity();
  if (identity !== null) {
    const installed = await reusablePwaInstallation(localStorage.getItem(storageKey(identity.bundleId)));
    if (installed !== null) {
      return Object.freeze({ installationId: installed.installationId, presentation: identity.presentation });
    }
  }
  const loaded = await loadBundle();
  const key = storageKey(loaded.bundleId);
  const installation = await ensurePwaBundle(loaded.bundle, localStorage.getItem(key));
  localStorage.setItem(key, installation.installationId);
  return Object.freeze({ installationId: installation.installationId, presentation: loaded.presentation });
});
