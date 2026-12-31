import { randomBytes } from "node:crypto";
import { open, unlink, type FileHandle } from "node:fs/promises";
import type { ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";

// Keep a small response in one buffer. Larger responses use the same private
// file descriptor for staging and delivery, never a second open of the source.
const IN_MEMORY_BYTES = 128 * 1024;

export async function createContentStage(length: bigint) {
  if (length <= IN_MEMORY_BYTES) {
    const bytes = Buffer.alloc(Number(length));
    let offset = 0;
    return {
      async write(chunk: Uint8Array) { bytes.set(chunk, offset); offset += chunk.length; },
      async send(res: ServerResponse, signal: AbortSignal) {
        signal.throwIfAborted();
        res.end(bytes);
      },
      async close() {},
    };
  }
  const path = join(tmpdir(), "loomrealm-body-" + randomBytes(24).toString("hex"));
  const file = await open(path, "wx+", 0o600);
  // POSIX can remove the directory entry before writing any content. The
  // open descriptor remains usable and is reclaimed even after a crash.
  if (process.platform !== "win32") {
    try { await unlink(path); }
    catch (error) { await file.close(); throw error; }
  }
  return {
    write: (chunk: Uint8Array) => writeAll(file, chunk),
    async send(res: ServerResponse, signal: AbortSignal) {
      signal.throwIfAborted();
      await pipeline(file.createReadStream({ start: 0, autoClose: false }), res, { signal });
    },
    async close() {
      try { await file.close(); }
      finally { if (process.platform === "win32") await unlink(path); }
    },
  };
}

async function writeAll(file: FileHandle, chunk: Uint8Array): Promise<void> {
  for (let offset = 0; offset < chunk.length;) {
    const { bytesWritten } = await file.write(chunk, offset, chunk.length - offset);
    if (!bytesWritten) throw new Error("Failed to stage Content");
    offset += bytesWritten;
  }
}
