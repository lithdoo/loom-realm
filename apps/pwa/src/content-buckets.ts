import type { StoredContentIndexEntry } from "./installation-store.js";
import { MAX_CONTENT_ENTRIES } from "./installation-limits.mjs";

export interface ContentKey {
  readonly kind: StoredContentIndexEntry["kind"];
  readonly databasePath?: string;
  readonly namespace?: string;
  readonly key?: string;
}

// The upper byte of FNV-1a over the UTF-16 code units selects a bucket only.
// Always compare the complete logical identity, including the database.
export function bucketNumber(key: ContentKey): number {
  const text = JSON.stringify([key.kind, key.databasePath, key.namespace, key.key]);
  let hash = 2166136261;
  for (let i = 0; i < text.length; i++) hash = Math.imul(hash ^ text.charCodeAt(i), 16777619);
  return hash >>> 24;
}

export interface ContentBucket {
  readonly number: number;
  readonly items: { position: number; entry: StoredContentIndexEntry }[];
}

export function splitContent(entries: readonly StoredContentIndexEntry[]) {
  const buckets = new Map<number, ContentBucket>();
  const sizes = new Uint16Array(256);
  entries.forEach((entry, position) => {
    const number = bucketNumber(entry);
    let bucket = buckets.get(number);
    if (!bucket) {
      bucket = { number, items: [] };
      buckets.set(number, bucket);
    }
    bucket.items.push({ position, entry });
    sizes[number] = bucket.items.length;
  });
  return { buckets, sizes };
}

export function validBucket(sizes: Uint16Array, number: number, bucket?: ContentBucket): boolean {
  if (!(sizes instanceof Uint16Array) || sizes.length !== 256) return false;
  const count = sizes[number];
  if (count === 0) return bucket === undefined;
  return bucket?.number === number && Array.isArray(bucket.items) && bucket.items.length === count &&
    bucket.items.every(item => item?.entry && Number.isInteger(item.position) && item.position >= 0);
}

export function findContent(bucket: ContentBucket | undefined, key: ContentKey): StoredContentIndexEntry | undefined {
  return bucket?.items.find(({ entry }) => entry.kind === key.kind && (entry.kind === "manifest" ||
    (entry.databasePath === key.databasePath && entry.namespace === key.namespace && entry.key === key.key)))?.entry;
}

// Offline indexHash covers publication order, not IndexedDB key order.
export function restoreContent(sizes: Uint16Array, buckets: ContentBucket[]): StoredContentIndexEntry[] | null {
  if (!(sizes instanceof Uint16Array) || sizes.length !== 256) return null;
  const length = sizes.reduce((sum, size) => sum + size, 0);
  if (length < 1 || length > MAX_CONTENT_ENTRIES + 1) return null;
  const entries = new Array<StoredContentIndexEntry>(length);
  let previous = -1;
  let count = 0;
  for (const bucket of buckets) {
    if (!bucket || bucket.number <= previous || !validBucket(sizes, bucket.number, bucket)) return null;
    previous = bucket.number;
    for (const { position, entry } of bucket.items) {
      if (position >= length || entries[position] ||
          bucketNumber(entry) !== bucket.number || (position === 0) !== (entry.kind === "manifest")) return null;
      entries[position] = entry;
      count++;
    }
  }
  return count === length ? entries : null;
}
