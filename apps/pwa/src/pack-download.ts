import { checkResponse, TransportFailure } from "./offline-shell.js";
import { scope } from "./offline-store.js";
import { digest, packPath, readIndex } from "./offline-format.mjs";
import type { Pack } from "./pack-store.js";

const retryable = new Set([408, 429, 500, 502, 503, 504]);

function delay(ms: number, signal: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    signal.throwIfAborted();
    const cancel = () => { clearTimeout(timer); reject(signal.reason); };
    const timer = setTimeout(() => { signal.removeEventListener("abort", cancel); resolve(); }, ms);
    signal.addEventListener("abort", cancel, { once: true });
  });
}

// The launch probe and shell staging have different fallback policies. Only
// index and pack transfers retry independently if stalled.
function downloader(signal: AbortSignal, checkCurrent: () => Promise<void>) {
  return async function transfer<T>(run: (signal: AbortSignal, progress: (active?: boolean) => void) => Promise<T>) {
    for (let attempt = 0; ; attempt++) {
      signal.throwIfAborted();
      await checkCurrent();
      signal.throwIfAborted();
      const idle = new AbortController();
      const current = AbortSignal.any([signal, idle.signal]);
      let timer: ReturnType<typeof setTimeout>;
      const progress = (active = true) => {
        clearTimeout(timer);
        if (active) timer = setTimeout(() => idle.abort(), 30000);
      };
      progress();
      try {
        const result = await run(current, progress);
        current.throwIfAborted();
        return result;
      } catch (cause) {
        signal.throwIfAborted();
        if (!idle.signal.aborted && !(cause instanceof TransportFailure)) throw cause;
        if (attempt >= 3) throw new TransportFailure("PWA download retries exhausted", { cause });
      } finally {
        clearTimeout(timer!);
        idle.abort();
      }
      await delay(300 * 2 ** attempt + Math.random() * 150, signal);
    }
  };
}

export function packDownloader(lifecycle: AbortSignal, checkCurrent: () => Promise<void>) {
  const transfer = downloader(lifecycle, checkCurrent);
  function receive(path: string, mime: string, size: number, write: (bytes: Uint8Array, offset: number) => Promise<void>) {
    return transfer(async (signal, progress) => {
      const response = await fetch(scope + path, {
        signal, cache: "no-store", redirect: "manual", credentials: "omit",
      }).catch(cause => { throw new TransportFailure("PWA transport failed", { cause }); });
      if (retryable.has(response.status)) throw new TransportFailure("PWA HTTP " + response.status);
      checkResponse(response, mime);
      const reader = response.body!.getReader();
      let received = 0;
      progress();
      try {
        for (;;) {
          const { done, value } = await reader.read().catch(cause => {
            throw new TransportFailure("Truncated PWA response", { cause });
          });
          if (done) break;
          received += value.byteLength;
          if (received > size) throw TypeError("Oversized PWA response");
          // Exclude OPFS backpressure from the network idle timer.
          progress(false);
          await write(value, received - value.byteLength);
          progress();
        }
        if (received !== size) throw new TransportFailure("Incomplete PWA response");
      } finally {
        await reader.cancel().catch(() => {});
      }
    });
  }
  type Page = { path: string; mime: string; bytes: number; sha256: string };
  async function load(file: Page) {
    // Never allocate based on a byte count read from an unverified document.
    const chunks: Uint8Array<ArrayBuffer>[] = [];
    await receive(file.path, file.mime, file.bytes, async (chunk, offset) => {
      if (offset === 0) chunks.length = 0;
      chunks.push(chunk as Uint8Array<ArrayBuffer>);
    });
    const bytes = await new Blob(chunks).arrayBuffer();
    if (await digest(bytes) !== file.sha256) throw TypeError("PWA index digest mismatch");
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  }
  return {
    async index(file: Page): Promise<import("./installer.js").InstallationIndex> {
      return await readIndex(await load(file), load) as import("./installer.js").InstallationIndex;
    },
    pack(pack: Pack, writer: FileSystemWritableFileStream, progress?: (read: number, written: number) => void) {
      return receive(packPath(pack.hash), "application/octet-stream", pack.size, async (chunk, offset) => {
        progress?.(chunk.byteLength, 0);
        await writer.write({ type: "write", position: offset, data: chunk as Uint8Array<ArrayBuffer> });
        progress?.(0, chunk.byteLength);
      });
    },
  };
}
