import { digest, encode } from "./offline-format.mjs";
import { inspect, scope, type Asset, type Snapshot } from "./offline-store.js";

export class TransportFailure extends Error {}

export function checkResponse(response: Response, mime: string, storing = false) {
  const type = response.headers.get("Content-Type")?.split(";")[0].trim().toLowerCase();
  if (response.status !== 200 || response.redirected || !response.body ||
      (type !== mime && !(mime === "text/javascript" && type === "application/javascript"))) {
    throw Error("PWA delivery rejected HTTP " + response.status);
  }
  if (storing && (/\b(private|no-store)\b/i.test(response.headers.get("Cache-Control") ?? "") ||
      (response.headers.get("Vary") ?? "").split(",").some(v => v && v.trim().toLowerCase() !== "accept-encoding"))) {
    throw Error("Non-public PWA asset");
  }
}

export async function download(path: string, mime: string, limit: number, signal: AbortSignal, progress?: () => void) {
  const url = new URL(scope + path, location.origin);
  const response = await fetch(url, { signal, cache: "no-store", redirect: "manual", credentials: "omit" })
    .catch(() => { throw new TransportFailure("PWA transport failed"); });
  checkResponse(response, mime, !progress);
  const reader = response.body!.getReader();
  // Sealed bundles have an exact wire size. Avoid retaining a second bundle
  // worth of chunks while assembling the response for Web Crypto.
  const target = progress && limit < 768 * 1024 * 1024 ? new Uint8Array(limit) : null;
  const chunks: Uint8Array<ArrayBuffer>[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read().catch(() => {
      if (size && !signal.aborted) throw Error("Truncated PWA response");
      throw new TransportFailure("PWA body unavailable");
    });
    if (done) break;
    size += value.length;
    if (size > limit) {
      void reader.cancel().catch(() => {});
      throw Error("PWA response exceeds limit");
    }
    progress?.();
    if (target) target.set(value, size - value.length);
    else chunks.push(value as Uint8Array<ArrayBuffer>);
  }
  if (target && size !== limit) throw Error("Incomplete PWA bundle");
  return { bytes: target?.buffer ?? await new Blob(chunks).arrayBuffer(), headers: response.headers };
}

async function checked(file: Asset, bytes: ArrayBuffer, headers: Headers) {
  if (file.bytes !== bytes.byteLength || file.sha256 !== await digest(bytes)) throw Error("PWA shell integrity failure");
  const copy = new Headers(headers);
  for (const key of ["Content-Encoding", "Content-Length", "Transfer-Encoding", "Vary"]) copy.delete(key);
  return new Response(bytes, { headers: copy });
}

export async function cachePrefix() {
  return "lr-shell-v1/" + await digest(encode(scope)) + "/";
}

export async function shellAsset(snapshot: Snapshot, file: Asset) {
  const name = snapshot.cache;
  if (!name?.startsWith(await cachePrefix() + snapshot.G + "/" + snapshot.R + "/" + snapshot.D + "/")) {
    throw Error("Wrong PWA cache scope");
  }
  const response = await caches.match(scope + file.path, { cacheName: name });
  if (!response) throw Error("Missing offline asset");
  checkResponse(response, file.mime, true);
  return checked(file, await response.arrayBuffer(), response.headers);
}

export async function verifyShell(snapshot: Snapshot) {
  const launch = await inspect(snapshot);
  for (const file of launch.offlineRelease!.required) await shellAsset(snapshot, file);
}

export async function stage(snapshot: Snapshot, signal: AbortSignal) {
  const launch = await inspect(snapshot);
  const name = await cachePrefix() + snapshot.G + "/" + snapshot.R + "/" + snapshot.D + "/" + crypto.randomUUID();
  const cache = await caches.open(name);
  try {
    for (const file of launch.offlineRelease!.required) {
      const { bytes, headers } = await download(file.path, file.mime, file.bytes, signal);
      await cache.put(scope + file.path, await checked(file, bytes, headers));
    }
    const sealed = { ...snapshot, cache: name };
    await verifyShell(sealed);
    return sealed;
  } catch (cause) {
    await caches.delete(name);
    throw cause;
  }
}
