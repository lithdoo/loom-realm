import { blobDigest } from "./blob-digest.js";
import { objectsDirectory, packName, type StoredObjectRef } from "./installation-store.js";
import { digest, packSize } from "./offline-format.mjs";

export interface Pack { hash: string; size: number }
export type WritePack = (pack: Pack, writer: FileSystemWritableFileStream, progress?: (read: number, written: number) => void) => Promise<void>;

async function findFile(directory: FileSystemDirectoryHandle, pack: Pack) {
  try {
    const handle = await directory.getFileHandle(packName(pack.hash));
    const file = await handle.getFile();
    if (file.size === pack.size) return file;
  } catch (error) {
    if (!(error instanceof DOMException && error.name === "NotFoundError")) throw error;
  }
}

async function verifiedFile(directory: FileSystemDirectoryHandle, pack: Pack, signal: AbortSignal) {
  const file = await findFile(directory, pack);
  if (!file) return;
  if (file.size > packSize) {
    if (await blobDigest(file, signal) === pack.hash) return { file };
  } else {
    const bytes = new Uint8Array(await file.arrayBuffer());
    if (await digest(bytes) === pack.hash) return { file, bytes };
  }
}

export async function openPackStore(rootId: string, signal: AbortSignal) {
  const directory = await objectsDirectory(rootId, true);
  return {
    async missingBytes(packs: Iterable<Pack>) {
      let total = 0;
      for (const pack of packs) {
        signal.throwIfAborted();
        if (!await findFile(directory, pack)) total += pack.size;
      }
      return total;
    },
    async ensure(pack: Pack, download: WritePack) {
      return navigator.locks.request("lr-pack:" + rootId + ":" + pack.hash, { signal }, async () => {
        signal.throwIfAborted();
        const stored = await verifiedFile(directory, pack, signal);
        if (stored) return { ...stored, origin: "resumed" as const };
        const handle = await directory.getFileHandle(packName(pack.hash), { create: true });
        const writer = await handle.createWritable();
        try {
          await download(pack, writer);
          signal.throwIfAborted();
          await writer.close();
        } catch (error) {
          await writer.abort().catch(() => {});
          throw error;
        }
        const verified = await verifiedFile(directory, pack, signal);
        if (!verified) throw TypeError("PWA pack digest mismatch");
        return { ...verified, origin: "downloaded" as const };
      });
    },
  };
}

export async function verifyRange(pack: { file: File; bytes?: Uint8Array }, ref: StoredObjectRef) {
  // Large files are singletons whose pack hash was checked above.
  if (!pack.bytes) {
    if (ref.offset !== 0 || ref.size !== pack.file.size || ref.contentVersion !== "sha256:" + ref.pack) {
      throw TypeError("Invalid standalone PWA object");
    }
    return;
  }
  const bytes = pack.bytes.subarray(ref.offset, ref.offset + ref.size);
  if ("sha256:" + await digest(bytes) !== ref.contentVersion) throw TypeError("PWA object digest mismatch");
  return bytes;
}
