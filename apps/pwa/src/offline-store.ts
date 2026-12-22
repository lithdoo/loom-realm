import { pwaPath } from "./base-path.js";
import { digest, encode, parseLaunch, presentationResources } from "./offline-format.mjs";
import {
  INSTALLATION_DATABASE, isStoredObjectDamage, getInstallation, type InstallationMetadata, retireInstallation, readInstallationObject, type PwaInstallationRecord,
} from "./installation-store.js";

declare const __LOOMREALM_SW_GENERATION__: string;
export const scope = pwaPath("/");
export const generation = typeof __LOOMREALM_SW_GENERATION__ === "string" ? __LOOMREALM_SW_GENERATION__ : "";
export const maintenance = "loomrealm-pwa-installations-v3:maintenance";
export const usageLock = (installationId: string) => "lr-installation-v2:" + installationId;
export const lockPrefix = "lr-shell-v2:" + scope + ":";
export interface Asset { path: string; mime: string; bytes: number; sha256: string }
export interface Release {
  appId: string; generation: string; release: number; required: Asset[];
}
export interface Launch { bundleId: string; index: Asset; packBytes: number; presentation: unknown; offlineRelease?: Release }
export interface Snapshot {
  raw: string; D: string; L: string; G: string; R?: number; cache?: string;
  installation?: { installationId: string; generation: string; rootId: string; indexHash: string };
}
export interface Binding extends Snapshot {
  mode: "plain" | "online" | "local" | "trial";
  attempt: string; revocation: number; created: number;
}
export interface Directory {
  installationStore: string;
  appId?: string; highest: number; digest?: string; revocation: number;
  good?: Snapshot; previous?: Snapshot; pending?: Snapshot; permitted?: Snapshot;
  trialUsed?: string;
  clients: Record<string, Binding>;
}

const database = "loomrealm-pwa-offline-v2";

// One atomic row per scope. Keep external I/O outside IDB transactions.
async function access<T>(read: (state: Directory) => T, write: boolean): Promise<T> {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const open = indexedDB.open(database, 1);
    open.onupgradeneeded = () => open.result.createObjectStore("scopes");
    open.onsuccess = () => resolve(open.result);
    open.onerror = () => reject(open.error);
  });
  try {
    return await new Promise<T>((resolve, reject) => {
      const tx = db.transaction("scopes", write ? "readwrite" : "readonly");
      const store = tx.objectStore("scopes");
      const get = store.get(scope);
      let result: T;
      get.onsuccess = () => {
        try {
          // Bindings reference a physical installation layout. Keep release fences
          // across a layout reset, but never authorize an obsolete snapshot.
          const stored: Directory | undefined = get.result;
          const state: Directory = stored?.installationStore === INSTALLATION_DATABASE ? stored : {
            installationStore: INSTALLATION_DATABASE, clients: {}, revocation: (stored?.revocation ?? -1) + 1,
            appId: stored?.appId, highest: stored?.highest ?? 0, digest: stored?.digest,
          };
          result = read(state);
          if (write) store.put(state, scope);
        } catch (error) { tx.abort(); reject(error); }
      };
      tx.oncomplete = () => resolve(result);
      tx.onabort = () => reject(tx.error);
    });
  } finally { db.close(); }
}

export const directory = () => access(state => state, false);
export const change = <T>(fn: (state: Directory) => T) => access(fn, true);
export function bound(state: Directory, id: string): Binding {
  const binding = state.clients[id];
  if (!binding || binding.revocation !== state.revocation || binding.G !== generation) throw Error("Expired PWA binding");
  return binding;
}

export async function inspect(snapshot: Snapshot): Promise<Launch> {
  const { value, D, L } = await parseLaunch(snapshot.raw, scope);
  const meta = value.offlineRelease;
  if (D !== snapshot.D || L !== snapshot.L || meta?.release !== snapshot.R ||
      (meta?.generation ?? generation) !== snapshot.G) throw Error("Inconsistent offline snapshot");
  return value;
}

export async function sourceFor(snapshot: Snapshot) {
  const launch = await inspect(snapshot);
  const meta = launch.offlineRelease;
  return { scope, appId: meta?.appId ?? null, generation: snapshot.G, bundleId: launch.bundleId,
    launchCoreHash: snapshot.L, presentationHash: await digest(encode(JSON.stringify(launch.presentation))),
    indexDigest: launch.index.sha256 };
}
export type InstallationSource = Awaited<ReturnType<typeof sourceFor>>;

export function indexHash(record: PwaInstallationRecord): Promise<string> {
  const { installationId, generation, rootId, gameEntryText, launchManifestText, gameEntry, launchManifest, contentIndex, executableIndex } = record;
  return digest(encode(JSON.stringify([installationId, generation, rootId, gameEntryText, launchManifestText,
    gameEntry, launchManifest, contentIndex, executableIndex])));
}

export function identity(record: InstallationMetadata) {
  return { installationId: record.installationId, generation: record.generation, rootId: record.rootId,
    indexHash: record.sourceV2!.indexHash };
}

// Recheck the immutable publication and the objects needed before the first frame.
// Ordinary Content remains lazy and subject to the normal SW integrity checks.
export async function verified(snapshot: Snapshot): Promise<PwaInstallationRecord | null> {
  const id = snapshot.installation;
  if (!id) return null;
  const record = await getInstallation(id.installationId);
  if (record?.state !== "complete" || !record.sourceV2 || JSON.stringify(id) !== JSON.stringify(identity(record))) return null;
  const { indexHash: hash, ...source } = record.sourceV2;
  if (JSON.stringify(source) !== JSON.stringify(await sourceFor(snapshot))) return null;
  let valid = hash === await indexHash(record) && record.contentIndex.every(e => e.kind === "manifest" || !!e.databasePath);
  const resources = valid ? presentationResources((await inspect(snapshot)).presentation, record.contentIndex) : [];
  for (const ref of [record.gameEntry, record.launchManifest, ...record.executableIndex, ...resources]) {
    if (!valid || !ref) { valid = false; break; }
    try {
      const bytes = await readInstallationObject(record.rootId, ref);
      valid = bytes.length === ref.size && "sha256:" + await digest(bytes) === ref.contentVersion;
    } catch (error) {
      if (!isStoredObjectDamage(error)) throw error;
      valid = false;
    }
  }
  if (valid) return record;
  await retireInstallation(id);
  return null;
}

export async function discardIfIdle(record: InstallationMetadata, discard: () => Promise<void>) {
  if (!record.sourceV2) { await discard(); return true; }
  return navigator.locks.request(usageLock(record.installationId), { ifAvailable: true }, async lock => {
    if (!lock) return false;
    await discard();
    return true;
  });
}

export async function revoke(installationId: string) {
  await change(state => {
    state.revocation++;
    // Keep unrelated running documents usable, but fence pending commits.
    for (const doc of Object.values(state.clients)) {
      if (doc.installation && doc.installation.installationId !== installationId) doc.revocation = state.revocation;
    }
    for (const key of ["good", "previous", "pending", "permitted"] as const) {
      if (state[key]?.installation?.installationId === installationId) delete state[key];
    }
  });
}
