import { pwaPath } from "./base-path.js";
import { bucketHash, bucketNumber, findContent, restoreContent, splitContent, validBucket, type ContentBucket, type ContentKey } from "./content-buckets.js";
import type { PwaExecutableIndexEntryV1 } from "@loomrealm/game-launcher-pwa";

export type PwaInstallationState = "staging" | "complete" | "invalid";

export interface StoredObjectRef {
  readonly pack: string;
  readonly offset: number;
  readonly contentVersion: string;
  readonly size: number;
  readonly mime: string;
}

export type StoredContentIndexEntry =
  | (StoredObjectRef & { readonly kind: "manifest" })
  | (StoredObjectRef & {
      readonly kind: "record" | "group" | "resource";
      readonly databasePath: string;
      readonly namespace: string;
      readonly key: string;
    });

export interface StoredExecutableIndexEntry extends PwaExecutableIndexEntryV1, StoredObjectRef {}

export interface InstallationMetadata {
  readonly owner: string;
  readonly packHashes?: readonly string[];
  readonly resume?: { scope: string; bundleId: string; transferId: string };
  readonly source?: import("./offline-store.js").InstallationSource & { readonly indexHash: string };
  readonly installationId: string;
  readonly generation: string;
  readonly state: PwaInstallationState;
  readonly rootId: string;
  readonly createdAt: number;
  readonly persistence: "granted" | "denied" | "unavailable";
}

interface StoredMetadata extends InstallationMetadata {
  readonly bucketSizes: Float64Array;
  readonly bucketHashes: readonly string[];
}

interface LaunchData {
  readonly presentation: unknown;
  readonly gameEntryText: string;
  readonly launchManifestText: string;
  readonly gameEntry: StoredObjectRef;
  readonly launchManifest: StoredObjectRef;
  readonly executableIndex: readonly StoredExecutableIndexEntry[];
}

export interface PwaInstallationRecord extends InstallationMetadata, LaunchData {
  readonly contentIndex: readonly StoredContentIndexEntry[];
}

export const INSTALLATION_DATABASE = "loomrealm-pwa-installations-v4";
const STORE = "installations";
const LAUNCH = "launch";
const CONTENT = "content";
const ALL = [STORE, LAUNCH, CONTENT];

function request<T>(value: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    value.addEventListener("success", () => resolve(value.result), { once: true });
    value.addEventListener("error", () => reject(value.error ?? new Error("IndexedDB request failed")), { once: true });
  });
}

async function database(): Promise<IDBDatabase> {
  const opened = indexedDB.open(INSTALLATION_DATABASE, 1);
  opened.addEventListener("upgradeneeded", () => {
    opened.result.createObjectStore(STORE, { keyPath: "installationId" }).createIndex("owner", "owner");
    opened.result.createObjectStore(LAUNCH);
    opened.result.createObjectStore(CONTENT);
  });
  const db = await request(opened);
  db.onversionchange = () => db.close();
  return db;
}

// Only await IndexedDB requests inside the action. A synchronous exception
// after some writes have been scheduled must also roll back the whole batch.
async function transact<T>(
  db: IDBDatabase, stores: string[], mode: IDBTransactionMode,
  action: (tx: IDBTransaction) => T | Promise<T>,
): Promise<T> {
  const tx = db.transaction(stores, mode);
  const done = new Promise<void>((resolve, reject) => {
    tx.addEventListener("complete", () => resolve(), { once: true });
    tx.addEventListener("abort", () => reject(tx.error ?? new Error("IndexedDB transaction aborted")), { once: true });
  });
  try {
    const result = await action(tx);
    await done;
    return result;
  } catch (cause) {
    try { tx.abort(); } catch { /* already finished */ }
    await done.catch(() => {});
    throw cause;
  }
}

async function access<T>(stores: string[], mode: IDBTransactionMode, action: (tx: IDBTransaction) => T | Promise<T>): Promise<T> {
  const db = await database();
  try { return await transact(db, stores, mode, action); }
  finally { db.close(); }
}

function metadata(tx: IDBTransaction, id: string): Promise<StoredMetadata | undefined> {
  return request<StoredMetadata | undefined>(tx.objectStore(STORE).get(id))
    .then(info => info?.owner === pwaPath("/") ? info : undefined);
}

function contentRange(id: string): IDBKeyRange {
  return IDBKeyRange.bound([id], [id, 255]);
}

export interface ContentSelection {
  readonly installation: InstallationMetadata | undefined;
  // A missing expected bucket is corruption. A missing entry in a valid bucket is a normal miss.
  readonly entries: readonly (StoredContentIndexEntry | undefined)[] | null;
}

/** Reuse only the connection. Each sealed batch sees one new snapshot. */
export async function openInstallationReader() {
  const db = await database();
  return {
    async read(id: string, keys: readonly ContentKey[]): Promise<ContentSelection> {
      const numbers = keys.map(bucketNumber);
      const { installation, buckets } = await transact(db, [STORE, CONTENT], "readonly", async tx => {
        const info = metadata(tx, id);
        const store = tx.objectStore(CONTENT);
        const reads = Array.from(new Set(numbers), async number => {
          const bucket: ContentBucket | undefined = await request(store.get([id, number]));
          return [number, bucket] as const;
        });
        const [installation, pages] = await Promise.all([info, Promise.all(reads)]);
        return { installation, buckets: new Map(pages) };
      });
      if (installation?.state !== "complete") return { installation, entries: null };
      for (const [number, bucket] of buckets) {
        if (!validBucket(installation.bucketSizes, number, bucket) || (bucket && bucketHash(bucket) !== installation.bucketHashes[number])) return { installation, entries: null };
      }
      return { installation, entries: keys.map((key, i) => findContent(buckets.get(numbers[i]!), key)) };
    },
    close: () => db.close(),
  };
}

export function getInstallationMetadata(id: string): Promise<InstallationMetadata | undefined> {
  return access([STORE], "readonly", tx => metadata(tx, id));
}

export function listInstallations(): Promise<readonly InstallationMetadata[]> {
  return access([STORE], "readonly", tx => request(tx.objectStore(STORE).index("owner").getAll(pwaPath("/"))));
}

export function latestInstallation(records: readonly InstallationMetadata[], scope: string, appId: string | null) {
  let newest: InstallationMetadata | undefined;
  for (const record of records) {
    if (record.state === "complete" && record.source?.scope === scope && record.source.appId === appId &&
        (!newest || record.createdAt > newest.createdAt)) newest = record;
  }
  return newest;
}

export function getInstallationLaunch(id: string) {
  return access([STORE, LAUNCH], "readonly", async tx => {
    const [installation, launch] = await Promise.all([
      metadata(tx, id), request<LaunchData | undefined>(tx.objectStore(LAUNCH).get(id)),
    ]);
    return { installation, launch };
  });
}

/** Reassemble the full publication only for installation reuse and offline verification. */
export async function getInstallation(id: string): Promise<PwaInstallationRecord | null> {
  const [installation, launch, buckets] = await access(ALL, "readonly", tx => Promise.all([
    metadata(tx, id),
    request<LaunchData | undefined>(tx.objectStore(LAUNCH).get(id)),
    request<ContentBucket[]>(tx.objectStore(CONTENT).getAll(contentRange(id))),
  ]));
  if (installation?.state !== "complete") return null;
  const contentIndex = restoreContent(installation.bucketSizes, buckets);
  if (!launch || !contentIndex) {
    await retireInstallation(installation);
    return null;
  }
  return { ...installation, ...launch, contentIndex };
}

export async function stageInstallation(record: InstallationMetadata): Promise<void> {
  if (record.state !== "staging") throw new TypeError("Expected staging installation");
  await navigator.locks.request("lr-pins:" + record.rootId, () =>
    access([STORE], "readwrite", tx => { tx.objectStore(STORE).add(record); }));
}

/** Metadata, launch data and every bucket become visible in one commit. */
export async function publishInstallation(record: PwaInstallationRecord, layout = splitContent(record.contentIndex)): Promise<void> {
  if (record.state !== "complete") throw new TypeError("Only complete installations can be published");
  const { presentation, gameEntryText, launchManifestText, gameEntry, launchManifest, executableIndex, contentIndex, ...info } = record;
  const { buckets, sizes, hashes } = layout;
  await access(ALL, "readwrite", async tx => {
    const current = await metadata(tx, info.installationId);
    if (current?.state !== "staging" || current.rootId !== info.rootId || current.generation !== info.generation) {
      throw new Error("Installation staging ownership changed");
    }
    tx.objectStore(LAUNCH).add({ presentation, gameEntryText, launchManifestText, gameEntry, launchManifest, executableIndex }, info.installationId);
    const store = tx.objectStore(CONTENT);
    for (const [number, bucket] of buckets) store.add(bucket, [info.installationId, number]);
    tx.objectStore(STORE).put({ ...info, bucketSizes: sizes, bucketHashes: hashes });
  });
}

/** Fence stale readers and leave a cleanup pointer until OPFS deletion succeeds. */
export function retireInstallation(
  expected: Pick<InstallationMetadata, "installationId" | "generation" | "rootId">,
  state: PwaInstallationState = "complete",
): Promise<boolean> {
  return access([STORE], "readwrite", async tx => {
    const current = await metadata(tx, expected.installationId);
    if (!current || current.generation !== expected.generation || current.rootId !== expected.rootId) return false;
    if (current.state === "invalid") return true;
    if (current.state !== state) return false;
    tx.objectStore(STORE).put({ ...current, state: "invalid" });
    return true;
  });
}

export async function discardInstallation(record: InstallationMetadata) {
  if (record.owner !== pwaPath("/")) throw Error("Installation belongs to another scope");
  if (record.state !== "invalid" && !await retireInstallation(record, record.state)) return;
  if (record.rootId.startsWith("pool-")) return releasePacks(record);
  await removeInstallationObjects(record.rootId);
  await removeInstallationRecord(record);
}

function removeInstallationRecord(expected: InstallationMetadata): Promise<void> {
  return access(ALL, "readwrite", async tx => {
    const id = expected.installationId;
    const current = await metadata(tx, id);
    if (!current) return;
    if (current.state !== "invalid" || current.rootId !== expected.rootId || current.generation !== expected.generation) {
      throw new Error("Installation cleanup ownership changed");
    }
    tx.objectStore(CONTENT).delete(contentRange(id));
    tx.objectStore(LAUNCH).delete(id);
    tx.objectStore(STORE).delete(id);
  });
}

async function storageRoot(): Promise<FileSystemDirectoryHandle> {
  const manager = navigator.storage as StorageManager & { getDirectory(): Promise<FileSystemDirectoryHandle> };
  if (typeof manager.getDirectory !== "function") throw new Error("OPFS unavailable");
  return manager.getDirectory();
}

async function installationDirectory(rootId: string, create: boolean): Promise<FileSystemDirectoryHandle> {
  const root = await storageRoot();
  const product = await root.getDirectoryHandle("loomrealm-pwa-v3", { create });
  const installs = await product.getDirectoryHandle("installations", { create });
  return installs.getDirectoryHandle(rootId, { create });
}

export function packName(hash: string): string {
  if (!/^[0-9a-f]{64}$/.test(hash)) throw new InvalidStoredObject("Invalid pack hash");
  return hash + ".bin";
}

export async function objectsDirectory(rootId: string, create = false) {
  const directory = await installationDirectory(rootId, create);
  return directory.getDirectoryHandle("packs", { create });
}

export async function readInstallationObject(rootId: string, ref: StoredObjectRef) {
  return new Uint8Array(await (await readInstallationBlob(rootId, ref)).arrayBuffer());
}

export async function readInstallationBlob(rootId: string, ref: StoredObjectRef) {
  return readObject(await objectsDirectory(rootId), ref);
}

/** For SW Content only, after checking publication. Never cache files or bytes. */
export function createContentObjectReader() {
  const directories = new Map<string, Promise<FileSystemDirectoryHandle>>();
  return async (rootId: string, ref: StoredObjectRef): Promise<Blob> => {
    const directory = directories.get(rootId) ?? objectsDirectory(rootId);
    directories.delete(rootId);
    directories.set(rootId, directory);
    if (directories.size > 8) directories.delete(directories.keys().next().value!);
    try {
      return await readObject(await directory, ref);
    } catch (cause) {
      if (directories.get(rootId) === directory) directories.delete(rootId);
      throw cause;
    }
  };
}

// Corrupt immutable data is repairable. Transient OPFS failures must still propagate.
class InvalidStoredObject extends Error {}

export function isStoredObjectDamage(error: unknown) {
  return error instanceof InvalidStoredObject || error instanceof DOMException && error.name === "NotFoundError";
}

async function readObject(objects: FileSystemDirectoryHandle, ref: StoredObjectRef) {
  const handle = await objects.getFileHandle(packName(ref.pack));
  const file = await handle.getFile();
  const end = ref.offset + ref.size;
  if (!Number.isSafeInteger(ref.offset) || ref.offset < 0 || !Number.isSafeInteger(ref.size) ||
      ref.size < 0 || !Number.isSafeInteger(end) || end > file.size) throw new InvalidStoredObject("Invalid PWA object range");
  return file.slice(ref.offset, end);
}

async function removeInstallationObjects(rootId: string): Promise<void> {
  try {
    const root = await storageRoot();
    const product = await root.getDirectoryHandle("loomrealm-pwa-v3", { create: false });
    const installs = await product.getDirectoryHandle("installations", { create: false });
    await installs.removeEntry(rootId, { recursive: true });
  } catch (cause) {
    if (!(cause instanceof DOMException) || cause.name !== "NotFoundError") throw cause;
  }
}

// The pool lock serializes pinning with releasing references. The staging row
// pins every expected digest, including objects still being transferred.
async function releasePacks(record: InstallationMetadata) {
  if (record.owner !== pwaPath("/") || !/^pool-[0-9a-f]{64}$/.test(record.rootId)) throw Error("Unexpected pack owner");
  await navigator.locks.request("lr-pins:" + record.rootId, async () => {
    const referenced = new Set<string>();
    for (const row of await listInstallations()) {
      if (row.rootId !== record.rootId || row.installationId === record.installationId) continue;
      for (const hash of row.packHashes ?? []) referenced.add(hash);
    }
    try {
      const directory = await objectsDirectory(record.rootId);
      for (const hash of record.packHashes ?? []) {
        if (referenced.has(hash)) continue;
        try { await directory.removeEntry(packName(hash)); }
        catch (error) { if (!(error instanceof DOMException && error.name === "NotFoundError")) throw error; }
      }
    } catch (error) {
      if (!(error instanceof DOMException && error.name === "NotFoundError")) throw error;
    }
    // The next release must see this row unpinned, even if both writers failed together.
    await removeInstallationRecord(record);
  });
}
