import { digest, encode, launchPath } from "./offline-format.mjs";
import { blobDigest } from "./blob-digest.js";
import { directory, inspect, scope, type Asset, type Snapshot } from "./offline-store.js";

export class TransportFailure extends Error {}
export class ShellDamage extends Error {}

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

async function download(path: string, mime: string, signal: AbortSignal, expected?: number) {
  const idle = new AbortController();
  let timer: ReturnType<typeof setTimeout>;
  function progress() {
    clearTimeout(timer);
    timer = setTimeout(() => idle.abort(), path === launchPath ? 3000 : 30000);
  }
  progress();
  try {
    const response = await fetch(scope + path, { signal: AbortSignal.any([signal, idle.signal]), cache: "no-store",
      redirect: "manual", credentials: "omit" }).catch(cause => { throw new TransportFailure("PWA transport failed", { cause }); });
    checkResponse(response, mime, true);
    let size = 0;
    const stream = response.body!.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        size += chunk.length;
        if (expected !== undefined && size > expected) throw Error("Oversized PWA response");
        progress();
        controller.enqueue(chunk);
      },
    }));
    const body = await new Response(stream).blob().catch(cause => {
      if (size && !idle.signal.aborted) throw Error("Truncated PWA response", { cause });
      throw new TransportFailure("PWA body unavailable", { cause });
    });
    if (expected !== undefined && body.size !== expected) throw Error("PWA shell length mismatch");
    return { body, headers: response.headers };
  } finally { clearTimeout(timer!); }
}

const decode = async (blob: Blob) => new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(await blob.arrayBuffer());

export async function downloadLaunch(signal: AbortSignal) {
  return decode((await download(launchPath, "application/json", signal)).body);
}

export async function attachShell(snapshot: Snapshot, signal: AbortSignal) {
  const state = await directory();
  const known = [state.good, state.previous, state.pending, state.permitted].find(item => item?.D === snapshot.D);
  if (known?.shell) {
    snapshot.shell = known.shell;
    try { await inspect(snapshot); return; } catch { /* repair damaged descriptors from the origin */ }
  }
  const pages: Asset[] = JSON.parse(snapshot.raw).offlineRelease.shell;
  snapshot.shell = [];
  for (const page of pages) {
    const { body } = await download(page.path, page.mime, signal, page.bytes);
    snapshot.shell.push(await decode(body));
  }
  await inspect(snapshot);
}

async function checked(file: Asset, body: Blob, headers: Headers, signal?: AbortSignal) {
  if (file.bytes !== body.size || file.sha256 !== await blobDigest(body, signal)) throw new ShellDamage("PWA shell integrity failure");
  const copy = new Headers(headers);
  for (const key of ["Content-Encoding", "Content-Length", "Transfer-Encoding", "Vary"]) copy.delete(key);
  return new Response(body, { headers: copy });
}

export async function cachePrefix() {
  return "lr-shell-v3/" + await digest(encode(scope)) + "/";
}

export async function shellAsset(snapshot: Snapshot, file: Asset, signal?: AbortSignal) {
  const name = snapshot.cache;
  if (!name?.startsWith(await cachePrefix() + snapshot.G + "/" + snapshot.R + "/" + snapshot.D + "/")) {
    throw new ShellDamage("Wrong PWA cache scope");
  }
  const response = await caches.match(scope + file.path, { cacheName: name });
  if (!response) throw new ShellDamage("Missing offline asset");
  try { checkResponse(response, file.mime, true); }
  catch (cause) { throw new ShellDamage("Invalid cached headers", { cause }); }
  return checked(file, await response.blob(), response.headers, signal);
}

export async function verifyShell(snapshot: Snapshot, signal?: AbortSignal) {
  const launch = await inspect(snapshot);
  for (const file of launch.offlineRelease!.required) {
    signal?.throwIfAborted();
    await shellAsset(snapshot, file, signal);
  }
}

export async function stage(snapshot: Snapshot, signal: AbortSignal) {
  const launch = await inspect(snapshot);
  const name = await cachePrefix() + snapshot.G + "/" + snapshot.R + "/" + snapshot.D + "/" + crypto.randomUUID();
  const cache = await caches.open(name);
  try {
    for (const file of launch.offlineRelease!.required) {
      const { body, headers } = await download(file.path, file.mime, signal, file.bytes);
      await cache.put(scope + file.path, await checked(file, body, headers, signal));
      signal.throwIfAborted();
    }
    const sealed = { ...snapshot, cache: name };
    await verifyShell(sealed, signal);
    return sealed;
  } catch (cause) {
    await caches.delete(name);
    throw cause;
  }
}
