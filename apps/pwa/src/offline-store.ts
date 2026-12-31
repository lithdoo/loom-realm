import { pwaPath } from "./base-path.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import { blobDigest } from "./blob-digest.js";
import { digest, shellAssets, encode, parseLaunch, presentationResources } from "./offline-format.mjs";
import {
  INSTALLATION_DATABASE, isStoredObjectDamage, getInstallationLaunch, openInstallationReader, type InstallationMetadata, retireInstallation, readInstallationBlob, type PwaInstallationRecord,
} from "./installation-store.js";

declare const __LOOMREALM_SW_GENERATION__: string;
export const scope = pwaPath("/");
export const generation = typeof __LOOMREALM_SW_GENERATION__ === "string" ? __LOOMREALM_SW_GENERATION__ : "";
export const maintenance = INSTALLATION_DATABASE + ":maintenance:" + scope;
export const usageLock = (installationId: string) => "lr-installation-v3:" + installationId;
export const lockPrefix = "lr-shell-v3:" + scope + ":";
export interface Asset { path: string; mime: string; bytes: number; sha256: string }
export interface Release {
  appId: string; generation: string; release: number; required: Asset[];
}
export interface Launch { bundleId: string; index: Asset; packBytes: number; offlineRelease?: Release }
export interface Snapshot {
  shell?: string[];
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
  clients: Record<string, Binding>;
}

const database = "loomrealm-pwa-offline-v3";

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
  if (meta) {
    if (!snapshot.shell || snapshot.shell.length !== meta.shell.length) throw Error("Missing shell descriptors");
    const pages = [];
    for (const [i, raw] of snapshot.shell.entries()) {
      const bytes = encode(raw);
      if (meta.shell[i].bytes !== bytes.length || await digest(bytes) !== meta.shell[i].sha256) throw Error("Invalid shell descriptors");
      pages.push(JSON.parse(raw));
    }
    meta.required = shellAssets(pages);
  }
  return value;
}

export async function sourceFor(snapshot: Snapshot) {
  const launch = await inspect(snapshot);
  const meta = launch.offlineRelease;
  return { scope, appId: meta?.appId ?? null, generation: snapshot.G, bundleId: launch.bundleId,
    launchCoreHash: snapshot.L,
    indexDigest: launch.index.sha256 };
}
export type InstallationSource = Awaited<ReturnType<typeof sourceFor>>;

export function indexHash(record: Omit<PwaInstallationRecord, "contentIndex">, bucketHashes: readonly string[]) {
  const hash = sha256.create();
  const add = (value: unknown) => hash.update(encode(JSON.stringify(value) + "\n"));
  const { installationId, generation, rootId, gameEntry, launchManifest, presentation } = record;
  add([installationId, generation, rootId, gameEntry, launchManifest]);
  add(presentation);
  add(bucketHashes);
  for (const entry of record.executableIndex) add(entry);
  return bytesToHex(hash.digest());
}

export function identity(record: InstallationMetadata) {
  return { installationId: record.installationId, generation: record.generation, rootId: record.rootId,
    indexHash: record.source!.indexHash };
}

// Recheck the immutable publication and the objects needed before the first frame.
// Ordinary Content remains lazy and subject to the normal SW integrity checks.
export async function verified(snapshot: Snapshot) {
  const id = snapshot.installation;
  if (!id) return null;
  const { installation, launch } = await getInstallationLaunch(id.installationId);
  if (installation?.state !== "complete" || installation.owner !== scope || !installation.source ||
      JSON.stringify(id) !== JSON.stringify(identity(installation))) return null;
  const { indexHash: hash, ...source } = installation.source;
  if (JSON.stringify(source) !== JSON.stringify(await sourceFor(snapshot))) return null;
  if (!launch) { await retireInstallation(id); return null; }
  const record = { ...installation, ...launch };
  let valid = hash === indexHash(record, installation.bucketHashes);
  const reader = await openInstallationReader();
  try {
    if (valid) {
      const config = launch.presentation as { styles: ContentRef[]; scripts: ContentRef[] };
      const keys = [...config.styles, ...config.scripts].map(ref => ({
        ...ref, namespace: "resource." + ref.namespace, kind: "resource" as const,
      }));
      const { entries } = await reader.read(id.installationId, keys);
      if (!entries || entries.some(entry => !entry)) valid = false;
      const resources = valid ? presentationResources(config, entries) : [];
      for (const ref of [record.gameEntry, record.launchManifest, ...record.executableIndex, ...resources]) {
        if (!valid || !ref) { valid = false; break; }
        const blob = await readInstallationBlob(record.rootId, ref);
        valid = blob.size === ref.size && "sha256:" + await blobDigest(blob) === ref.contentVersion;
      }
    }
  } catch (error) {
    if (!isStoredObjectDamage(error)) throw error;
    valid = false;
  } finally { reader.close(); }
  if (valid) return record;
  await retireInstallation(id);
  return null;
}

type ContentRef = { databasePath: string; namespace: string; key: string };

export async function discardIfIdle(record: InstallationMetadata, discard: () => Promise<void>) {
  if (!record.source) { await discard(); return true; }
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
