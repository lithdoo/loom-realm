import { bucketNumber, findContent, restoreContent, splitContent, validBucket, type ContentBucket, type ContentKey } from "./content-buckets.js";
import type { PwaExecutableIndexEntryV1 } from "@loomrealm/game-launcher-pwa";

export type PwaInstallationState = "staging" | "complete" | "invalid";

export interface StoredObjectRef {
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
  readonly sourceV1?: import("./offline-store.js").InstallationSource & { readonly indexHash: string };
  readonly installationId: string;
  readonly generation: string;
  readonly state: PwaInstallationState;
  readonly rootId: string;
  readonly createdAt: number;
  readonly persistence: "granted" | "denied" | "unavailable";
}

interface StoredMetadata extends InstallationMetadata {
  readonly bucketSizes: Uint16Array;
}

interface LaunchData {
  readonly gameEntryText: string;
  readonly launchManifestText: string;
  readonly gameEntry: StoredObjectRef;
  readonly launchManifest: StoredObjectRef;
  readonly executableIndex: readonly StoredExecutableIndexEntry[];
}

export interface PwaInstallationRecord extends InstallationMetadata, LaunchData {
  readonly contentIndex: readonly StoredContentIndexEntry[];
}

export const INSTALLATION_DATABASE = "loomrealm-pwa-installations-v2";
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
    opened.result.createObjectStore(STORE, { keyPath: "installationId" });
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
  return request(tx.objectStore(STORE).get(id));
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
        if (!validBucket(installation.bucketSizes, number, bucket)) return { installation, entries: null };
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
  return access([STORE], "readonly", tx => request(tx.objectStore(STORE).getAll()));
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
    await markInstallationInvalid(id, installation.generation, installation.rootId);
    return null;
  }
  return { ...installation, ...launch, contentIndex };
}

export async function stageInstallation(record: InstallationMetadata): Promise<void> {
  if (record.state !== "staging") throw new TypeError("Expected staging installation");
  await access([STORE], "readwrite", tx => { tx.objectStore(STORE).add(record); });
}

/** Metadata, launch data and every bucket become visible in one commit. */
export async function publishInstallation(record: PwaInstallationRecord): Promise<void> {
  if (record.state !== "complete") throw new TypeError("Only complete installations can be published");
  const { gameEntryText, launchManifestText, gameEntry, launchManifest, executableIndex, contentIndex, ...info } = record;
  const { buckets, sizes } = splitContent(contentIndex);
  await access(ALL, "readwrite", async tx => {
    const current = await metadata(tx, info.installationId);
    if (current?.state !== "staging" || current.rootId !== info.rootId || current.generation !== info.generation) {
      throw new Error("Installation staging ownership changed");
    }
    tx.objectStore(LAUNCH).add({ gameEntryText, launchManifestText, gameEntry, launchManifest, executableIndex }, info.installationId);
    const store = tx.objectStore(CONTENT);
    for (const [number, bucket] of buckets) store.add(bucket, [info.installationId, number]);
    tx.objectStore(STORE).put({ ...info, bucketSizes: sizes });
  });
}

export function markInstallationInvalid(id: string, generation: string, rootId: string): Promise<boolean> {
  return access([STORE], "readwrite", async tx => {
    const current = await metadata(tx, id);
    if (current?.state !== "complete" || current.generation !== generation || current.rootId !== rootId) return false;
    tx.objectStore(STORE).put({ ...current, state: "invalid" });
    return true;
  });
}

/** Retain the root as a durable cleanup pointer until OPFS deletion succeeds. */
export function retireInstallation(id: string): Promise<InstallationMetadata | null> {
  return access([STORE], "readwrite", async tx => {
    const current = await metadata(tx, id);
    if (current?.state !== "complete") return current ?? null;
    const retired = { ...current, state: "invalid" as const };
    tx.objectStore(STORE).put(retired);
    return retired;
  });
}

export function removeInstallationRecord(expected: InstallationMetadata): Promise<void> {
  return access(ALL, "readwrite", async tx => {
    const id = expected.installationId;
    const current = await metadata(tx, id);
    if (!current) return;
    if (current.state === "complete" || current.rootId !== expected.rootId || current.generation !== expected.generation) {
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
  const product = await root.getDirectoryHandle("loomrealm-pwa", { create });
  const installs = await product.getDirectoryHandle("installations", { create });
  return installs.getDirectoryHandle(rootId, { create });
}

function objectName(contentVersion: string): string {
  if (!/^sha256:[0-9a-f]{64}$/.test(contentVersion)) throw new TypeError("Invalid object identity");
  return contentVersion.replace(":", "-");
}

export async function writeInstallationObject(rootId: string, contentVersion: string, bytes: Uint8Array): Promise<void> {
  const directory = await installationDirectory(rootId, true);
  const objects = await directory.getDirectoryHandle("objects", { create: true });
  await writeObject(objects, contentVersion, bytes);
}

async function writeObject(objects: FileSystemDirectoryHandle, contentVersion: string, bytes: Uint8Array): Promise<void> {
  const file = await objects.getFileHandle(objectName(contentVersion), { create: true });
  const writer = await file.createWritable();
  try { await writer.write(bytes.slice().buffer as ArrayBuffer); await writer.close(); }
  catch (cause) {
    try { await writer.abort(); }
    catch (abortCause) { throw new AggregateError([cause, abortCause], "Installation object write and abort failed"); }
    throw cause;
  }
}

async function objectsDirectory(rootId: string): Promise<FileSystemDirectoryHandle> {
  const directory = await installationDirectory(rootId, false);
  return directory.getDirectoryHandle("objects", { create: false });
}

export async function readInstallationObject(rootId: string, contentVersion: string): Promise<Uint8Array> {
  return readObject(await objectsDirectory(rootId), contentVersion);
}

/** For SW Content only, after checking publication. Never cache files or bytes. */
export function createContentObjectReader() {
  const directories = new Map<string, Promise<FileSystemDirectoryHandle>>();
  return async (rootId: string, contentVersion: string): Promise<Uint8Array<ArrayBuffer>> => {
    const directory = directories.get(rootId) ?? objectsDirectory(rootId);
    directories.delete(rootId);
    directories.set(rootId, directory);
    if (directories.size > 8) directories.delete(directories.keys().next().value!);
    try {
      return await readObject(await directory, contentVersion);
    } catch (cause) {
      if (directories.get(rootId) === directory) directories.delete(rootId);
      throw cause;
    }
  };
}

async function readObject(objects: FileSystemDirectoryHandle, contentVersion: string): Promise<Uint8Array<ArrayBuffer>> {
  const file = await objects.getFileHandle(objectName(contentVersion), { create: false });
  return new Uint8Array(await (await file.getFile()).arrayBuffer());
}

/** Scoped to one installer while its maintenance lock prevents concurrent GC. */
export async function openInstallationObjects(rootId: string): Promise<{
  write(contentVersion: string, bytes: Uint8Array): Promise<void>;
  read(contentVersion: string): Promise<Uint8Array>;
}> {
  const directory = await installationDirectory(rootId, true);
  const objects = await directory.getDirectoryHandle("objects", { create: true });
  return Object.freeze({
    write: (version: string, bytes: Uint8Array) => writeObject(objects, version, bytes),
    read: (version: string) => readObject(objects, version),
  });
}

export async function removeInstallationObjects(rootId: string): Promise<void> {
  try {
    const root = await storageRoot();
    const product = await root.getDirectoryHandle("loomrealm-pwa", { create: false });
    const installs = await product.getDirectoryHandle("installations", { create: false });
    await installs.removeEntry(rootId, { recursive: true });
  } catch (cause) {
    if (!(cause instanceof DOMException) || cause.name !== "NotFoundError") throw cause;
  }
}
