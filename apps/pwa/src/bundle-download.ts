import { bundlePath, digest, parseParts, partsIndex, partPath, partSize } from "./offline-format.mjs";
import { checkResponse, shellAsset, TransportFailure } from "./offline-shell.js";
import { scope, type Launch, type Snapshot } from "./offline-store.js";
import { withCheckpoints, type Checkpoints } from "./bundle-checkpoints.js";

const retryable = new Set([408, 429, 500, 502, 503, 504]);
class RangeUnavailable extends TransportFailure {}

function delay(ms: number, signal: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    signal.throwIfAborted();
    const cancel = () => { clearTimeout(timer); reject(signal.reason); };
    const timer = setTimeout(() => { signal.removeEventListener("abort", cancel); resolve(); }, ms);
    signal.addEventListener("abort", cancel, { once: true });
  });
}

// The launch probe and shell staging have different fallback policies. Only
// bundle transfers retry. A part gets at most four attempts, with a second
// budget shared by all parts to bound pathological connections.
function downloader(signal: AbortSignal) {
  let remaining = 12;
  return async function transfer<T>(run: (signal: AbortSignal, progress: () => void) => Promise<T>) {
    for (let attempt = 0; ; attempt++) {
      signal.throwIfAborted();
      const idle = new AbortController();
      const current = AbortSignal.any([signal, idle.signal]);
      let timer: ReturnType<typeof setTimeout>;
      const progress = () => {
        clearTimeout(timer);
        timer = setTimeout(() => idle.abort(), 30000);
      };
      progress();
      try {
        const result = await run(current, progress);
        current.throwIfAborted();
        return result;
      } catch (cause) {
        signal.throwIfAborted();
        if (!idle.signal.aborted && !(cause instanceof TransportFailure)) throw cause;
        if (attempt >= 3 || remaining === 0) throw new TransportFailure("PWA bundle retries exhausted", { cause });
        remaining--;
      } finally {
        clearTimeout(timer!);
        idle.abort();
      }
      await delay(300 * 2 ** attempt + Math.random() * 150, signal);
    }
  };
}

async function receive(path: string, signal: AbortSignal, progress: () => void,
  target?: Uint8Array<ArrayBuffer>, offset = 0, checkpoint?: (end: number) => Promise<void>): Promise<ArrayBuffer> {
  const response = await fetch(new URL(scope + path, location.origin), {
    signal, cache: "no-store", redirect: "manual", credentials: "omit",
    headers: offset ? { Range: "bytes=" + offset + "-" } : {},
  }).catch(cause => {
    // Some browsers reject coded responses to Range before exposing headers.
    if (offset) throw new RangeUnavailable("PWA range unavailable", { cause });
    throw new TransportFailure("PWA transport failed", { cause });
  });
  if (retryable.has(response.status)) throw new TransportFailure("PWA HTTP " + response.status);
  const partial = response.status === 206;
  // Fetch exposes decoded bytes. Never apply a coded representation's
  // Content-Range to a decoded offset. A full 200 always starts at zero.
  if (offset && (response.status === 416 || partial && !/^identity$/i.test(response.headers.get("Content-Encoding") ?? "identity"))) {
    void response.body?.cancel().catch(() => {});
    return receive(path, signal, progress, target, 0, checkpoint);
  }
  if (partial && (!offset || !target ||
      response.headers.get("Content-Range") !== "bytes " + offset + "-" + (target.length - 1) + "/" + target.length)) {
    throw Error("Invalid PWA bundle range");
  }
  checkResponse(response, path === bundlePath ? "application/json" : "application/octet-stream", false, partial ? 206 : 200);
  let size = partial ? offset : 0;
  const chunks: Uint8Array<ArrayBuffer>[] = [];
  const reader = response.body!.getReader();
  progress();
  for (;;) {
    const { done, value } = await reader.read().catch(cause => { throw new TransportFailure("Truncated PWA response", { cause }); });
    if (done) break;
    progress();
    const start = size;
    size += value.byteLength;
    if (size > (target?.length ?? 768 * 1024 * 1024)) throw Error("PWA bundle exceeds limit");
    if (!target) chunks.push(value as Uint8Array<ArrayBuffer>);
    else {
      target.set(value, start);
      if (checkpoint) {
        for (let end = start - start % partSize + partSize; end <= size && end < target.length; end += partSize) {
          await checkpoint(end);
        }
      }
    }
  }
  if (target && size !== target.length) throw new TransportFailure("Incomplete PWA bundle");
  return target?.buffer ?? new Blob(chunks).arrayBuffer();
}

async function assemble(snapshot: Snapshot, launch: Launch, blocks: Checkpoints, signal: AbortSignal) {
  const release = launch.offlineRelease!;
  const file = release.bundle;
  const index = release.required.find(asset => asset.path === partsIndex);
  const hashes: string[] | undefined = index && parseParts(await (await shellAsset(snapshot, index)).text(), file);
  const bytes = new Uint8Array(file.bytes);
  const transfer = downloader(signal);
  let prefix = 0;
  for (let i = 0; i * partSize < bytes.length; i++) {
    signal.throwIfAborted();
    const part = bytes.subarray(i * partSize, (i + 1) * partSize);
    const saved = await blocks.read(i, part.length, hashes?.[i]);
    if (saved) part.set(saved);
    else if (!hashes) break;
    else {
      await transfer((current, progress) => receive(partPath(hashes[i]), current, progress, part));
      if (await digest(part) !== hashes[i]) throw Error("PWA part digest mismatch");
      await blocks.save(i, part, hashes[i]);
    }
    prefix += part.length;
  }
  if (prefix < bytes.length) {
    await transfer(async (current, progress) => {
      try {
        await receive(bundlePath, current, progress, bytes, prefix, async end => {
          await blocks.save(end / partSize - 1, bytes.subarray(end - partSize, end));
          prefix = end;
        });
      } catch (cause) {
        if (cause instanceof RangeUnavailable) prefix = 0;
        throw cause;
      }
    });
  }
  if (file.sha256 !== await digest(bytes)) {
    await blocks.clear();
    throw Error("Bundle digest mismatch");
  }
  if (prefix < bytes.length) await blocks.save(prefix / partSize, bytes.subarray(prefix));
  signal.throwIfAborted();
  return bytes.buffer;
}

export async function downloadBundle(snapshot: Snapshot, launch: Launch, lifecycle: AbortSignal) {
  const signal = AbortSignal.any([lifecycle, AbortSignal.timeout(900000)]);
  const release = launch.offlineRelease;
  if (!release) return downloader(signal)((current, progress) => receive(bundlePath, current, progress));
  const key = JSON.stringify([scope, release.appId, snapshot.G, snapshot.R, snapshot.D, launch.bundleId,
    release.bundle.sha256, release.bundle.bytes]);
  return withCheckpoints(key, snapshot.D, release.bundle.bytes, signal,
    blocks => assemble(snapshot, launch, blocks, signal));
}
