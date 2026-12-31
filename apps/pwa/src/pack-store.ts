import { bytesToHex } from "@noble/hashes/utils.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { objectsDirectory, packName, type StoredObjectRef } from "./installation-store.js";
import { digest, packSize } from "./offline-format.mjs";

export interface Pack { hash: string; size: number }
export type WritePack = (pack: Pack, writer: FileSystemWritableFileStream) => Promise<void>;

async function findFile(directory: FileSystemDirectoryHandle, pack: Pack) {
  try {
    const handle = await directory.getFileHandle(packName(pack.hash));
    const file = await handle.getFile();
    if (file.size === pack.size) return file;
  } catch (error) {
    if (!(error instanceof DOMException && error.name === "NotFoundError")) throw error;
  }
}

// Oversized packs hold a single object. Never materialize the whole file for hashing.
async function hashFile(file: Blob, signal: AbortSignal) {
  const hash = sha256.create();
  for (let pos = 0; pos < file.size; pos += 256 * 1024) {
    signal.throwIfAborted();
    const chunk = await file.slice(pos, pos + 256 * 1024).arrayBuffer();
    hash.update(new Uint8Array(chunk));
  }
  return bytesToHex(hash.digest());
}

async function verifiedFile(directory: FileSystemDirectoryHandle, pack: Pack, signal: AbortSignal) {
  const file = await findFile(directory, pack);
  if (!file) return;
  if (file.size > packSize) {
    if (await hashFile(file, signal) === pack.hash) return { file };
  } else {
    const bytes = new Uint8Array(await file.arrayBuffer());
    if (await digest(bytes) === pack.hash) return { file, bytes };
  }
}

export async function openPackStore(rootId: string, previous: string | undefined, signal: AbortSignal) {
  const directory = await objectsDirectory(rootId, true);
  const old = previous ? await objectsDirectory(previous).catch((error: unknown) => {
    if (!(error instanceof DOMException && error.name === "NotFoundError")) throw error;
    return undefined;
  }) : undefined;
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
      signal.throwIfAborted();
      const stored = await verifiedFile(directory, pack, signal);
      if (stored) return { ...stored, origin: "resumed" as const };
      const reusable = old && await verifiedFile(old, pack, signal);
      const handle = await directory.getFileHandle(packName(pack.hash), { create: true });
      const writer = await handle.createWritable();
      try {
        if (reusable) await writer.write(reusable.file);
        else await download(pack, writer);
        signal.throwIfAborted();
        await writer.close();
      } catch (error) {
        await writer.abort().catch(() => {});
        throw error;
      }
      const verified = await verifiedFile(directory, pack, signal);
      if (!verified) throw Error("PWA pack digest mismatch");
      return { ...verified, origin: reusable ? "copied" as const : "downloaded" as const };
    },
  };
}

export async function verifyRange(pack: { file: File; bytes?: Uint8Array }, ref: StoredObjectRef) {
  // Large files are singletons whose pack hash was checked above.
  if (!pack.bytes) {
    if (ref.offset !== 0 || ref.size !== pack.file.size || ref.contentVersion !== "sha256:" + ref.pack) {
      throw Error("Invalid standalone PWA object");
    }
    return;
  }
  const bytes = pack.bytes.subarray(ref.offset, ref.offset + ref.size);
  if ("sha256:" + await digest(bytes) !== ref.contentVersion) throw Error("PWA object digest mismatch");
  return bytes;
}
