import { digest } from "./offline-format.mjs";
import { directory, lockPrefix, scope } from "./offline-store.js";

const owner = lockPrefix + "download";
const table = "blocks";
const retention = 7 * 86400000;
interface Header { key: string; releaseDigest: string; updated: number; }
interface Block { hash: string; bytes: Uint8Array<ArrayBuffer>; }

// One bounded scratch area per scope. Never upgrade the installation database
// or put unverified download bytes under an installation root.
async function access<T>(action: (db: IDBDatabase) => Promise<T>) {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const open = indexedDB.open("loomrealm-pwa-downloads-v1", 1);
    open.onupgradeneeded = () => open.result.createObjectStore(table);
    open.onerror = () => reject(open.error);
    open.onsuccess = () => resolve(open.result);
  });
  try { return await action(db); }
  finally { db.close(); }
}

function transaction<T>(db: IDBDatabase, mode: IDBTransactionMode, fn: (store: IDBObjectStore) => IDBRequest<T>) {
  return new Promise<T>((resolve, reject) => {
    const tx = db.transaction(table, mode);
    const request = fn(tx.objectStore(table));
    tx.oncomplete = () => resolve(request.result);
    tx.onabort = () => reject(tx.error);
  });
}

const get = <T>(db: IDBDatabase, i: number): Promise<T | undefined> =>
  transaction(db, "readonly", store => store.get([scope, i]));
const clear = (db: IDBDatabase) =>
  transaction(db, "readwrite", store => store.delete(IDBKeyRange.bound([scope], [scope, Infinity])));

export async function collectDownloads(published?: string) {
  // Never hold up a completed installation behind another version's transfer.
  const options = published ? { signal: AbortSignal.timeout(1000) } : { ifAvailable: true };
  await navigator.locks.request(owner, options, lock => lock && access(async db => {
    const header = await get<Header>(db, -1);
    if (!header || !(header.updated >= Date.now() - retention) ||
        published && published === header.releaseDigest) await clear(db);
  }));
}

export interface Checkpoints {
  read(i: number, length: number, expected?: string): Promise<Uint8Array<ArrayBuffer> | undefined>;
  save(i: number, bytes: Uint8Array<ArrayBuffer>, hash?: string): Promise<void>;
  clear(): Promise<void>;
}

export function withCheckpoints<T>(key: string, releaseDigest: string, size: number, signal: AbortSignal,
  run: (blocks: Checkpoints) => Promise<T>) {
  return navigator.locks.request(owner, { signal }, () => access(async db => {
    // A queued old document must not evict a newer release's progress.
    if ((await directory()).digest !== releaseDigest) throw Error("Superseded PWA download");
    signal.throwIfAborted();
    const header = await get<Header>(db, -1);
    const reuse = header?.key === key && header.updated >= Date.now() - retention;
    if (!reuse) await clear(db);
    const { quota, usage } = await navigator.storage.estimate();
    // Keep room for the decoded installation. Under pressure prefer an
    // in-memory download. The installer still checks its exact requirement.
    let persist = quota === undefined || quota - (usage ?? 0) >= size * 2;
    async function put(i: number, value: Header | Block) {
      signal.throwIfAborted();
      try { await transaction(db, "readwrite", store => store.put(value, [scope, i])); }
      catch (error) {
        if (!(error instanceof DOMException && error.name === "QuotaExceededError")) throw error;
        await clear(db);
        persist = false;
      }
    }
    if (persist) await put(-1, { key, releaseDigest, updated: Date.now() });
    const result = await run({
      async read(i, length, expected) {
        if (!reuse) return;
        const block = await get<Block>(db, i);
        if (block?.bytes instanceof Uint8Array && block.bytes.byteLength === length &&
            (!expected || block.hash === expected) && block.hash === await digest(block.bytes)) return block.bytes;
      },
      async save(i, bytes, hash) {
        if (!persist) return;
        // IDB clones the entire backing buffer of a subarray.
        await put(i, { bytes: bytes.slice(), hash: hash ?? await digest(bytes) });
      },
      async clear() { await clear(db); },
    });
    if (!persist && reuse) await clear(db);
    return result;
  }));
}
