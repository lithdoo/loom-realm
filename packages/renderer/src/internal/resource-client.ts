import { canonicalDatabasePath, contentLogicalSegment } from "@loomrealm/fsdb/names";

const VERSION = /^sha256:[0-9a-f]{64}$/;
// Eviction budget for retained bytes and string keys, never an admission limit.
const CACHE_BYTES = 8 * 1024 * 1024;

export type RendererResourceErrorCode = "not-found" | "conflict" | "invalid" | "unavailable" | "cancelled";

export class RendererResourceError extends Error {
  constructor(readonly code: RendererResourceErrorCode) {
    super(code);
    this.name = "RendererResourceError";
  }
}

export interface RendererContentAccess {
  readonly origin: string | URL;
  readonly installationId: string;
  readonly token: string;
}

export interface RendererResource {
  readonly bytes: Uint8Array;
  readonly mime: string;
  readonly contentVersion: string;
}

export interface RendererResourceClient {
  resource(databasePath: string, namespace: string, key: string, expectedContentVersion: string, signal?: AbortSignal): Promise<RendererResource>;
}

function segment(value: unknown): asserts value is string {
  if (typeof value !== "string") throw new TypeError("Invalid resource segment");
  try { contentLogicalSegment(value); }
  catch { throw new TypeError("Invalid resource segment"); }
}

function signal(value: unknown): value is AbortSignal {
  return value !== null && typeof value === "object" && typeof (value as AbortSignal).aborted === "boolean" && typeof (value as AbortSignal).addEventListener === "function" && typeof (value as AbortSignal).removeEventListener === "function";
}

function mapStatus(status: number): RendererResourceError {
  if (status === 404) return new RendererResourceError("not-found");
  if (status === 409) return new RendererResourceError("conflict");
  if (status === 422) return new RendererResourceError("invalid");
  return new RendererResourceError("unavailable");
}

export function createRendererResourceClient(access: RendererContentAccess, lifetimeSignal: AbortSignal): RendererResourceClient {
  if (access === null || typeof access !== "object" || !signal(lifetimeSignal) || typeof access.installationId !== "string" || access.installationId.length === 0 || typeof access.token !== "string" || access.token.length === 0) throw new TypeError("Invalid Renderer Content access");
  let origin: URL;
  try { origin = new URL(access.origin); } catch { throw new TypeError("Invalid Renderer Content origin"); }
  if ((origin.protocol !== "http:" && origin.protocol !== "https:") || origin.username || origin.password || origin.pathname !== "/" || origin.search || origin.hash) throw new TypeError("Invalid Renderer Content origin");
  const { installationId, token } = access;
  const base = new URL(`_lr/v1/games/${encodeURIComponent(installationId)}/`, origin);
  const NativeURL = URL;
  const trustedFetch = globalThis.fetch.bind(globalThis);
  const cache = new Map<string, { readonly resource: RendererResource; readonly cost: number }>();
  let retained = 0;
  lifetimeSignal.addEventListener("abort", () => { cache.clear(); retained = 0; }, { once: true });
  function forget(key: string): void {
    const entry = cache.get(key);
    if (entry) {
      retained -= entry.cost;
      cache.delete(key);
    }
  }

  return Object.freeze({
    resource(databasePath: string, namespace: string, key: string, expectedContentVersion: string, localSignal?: AbortSignal): Promise<RendererResource> {
      let canonicalPath: string;
      try { canonicalPath = canonicalDatabasePath(databasePath); }
      catch { throw new TypeError("Invalid database path"); }
      segment(namespace);
      if (typeof key !== "string") throw new TypeError("Invalid resource key");
      const parts = key.split("/");
      for (const part of parts) segment(part);
      if (typeof expectedContentVersion !== "string" || !VERSION.test(expectedContentVersion)) throw new TypeError("Invalid expected Content version");
      if (localSignal !== undefined && !signal(localSignal)) throw new TypeError("Invalid resource AbortSignal");
      if (localSignal?.aborted || lifetimeSignal.aborted) return Promise.reject(new RendererResourceError("cancelled"));
      const cacheKey = `${installationId}\0${canonicalPath}\0${namespace}\0${key}\0${expectedContentVersion}`;
      const cached = cache.get(cacheKey);
      if (cached) {
        cache.delete(cacheKey);
        cache.set(cacheKey, cached);
        return Promise.resolve(Object.freeze({ ...cached.resource, bytes: cached.resource.bytes.slice() }));
      }
      return (async () => {
        const controller = new AbortController();
        const cancel = () => controller.abort();
        lifetimeSignal.addEventListener("abort", cancel, { once: true });
        localSignal?.addEventListener("abort", cancel, { once: true });
        try {
          const path = `databases/${canonicalPath.split("/").map(encodeURIComponent).join("/")}/$db/resources/${encodeURIComponent(namespace)}/${parts.map(encodeURIComponent).join("/")}`;
          const response = await trustedFetch(new NativeURL(path, base), {
            headers: { Authorization: `Bearer ${token}` }, signal: controller.signal, redirect: "error",
          });
          if (!response.ok) { controller.abort(); throw mapStatus(response.status); }
          const actual = response.headers.get("x-loom-content-version");
          const mime = response.headers.get("content-type");
          if (!actual || !VERSION.test(actual) || response.headers.get("etag") !== `"${actual}"` || !mime) {
            controller.abort();
            throw new RendererResourceError("invalid");
          }
          if (actual !== expectedContentVersion) { controller.abort(); throw new RendererResourceError("conflict"); }
          const bytes = new Uint8Array(await response.arrayBuffer());
          if (controller.signal.aborted) throw new RendererResourceError("cancelled");
          const cost = bytes.byteLength + 2 * (cacheKey.length + mime.length + actual.length);
          if (cost <= CACHE_BYTES) {
            forget(cacheKey);
            while (retained + cost > CACHE_BYTES) forget(cache.keys().next().value!);
            cache.set(cacheKey, { resource: { bytes: bytes.slice(), mime, contentVersion: actual }, cost });
            retained += cost;
          }
          return Object.freeze({ bytes, mime, contentVersion: actual });
        } catch (error) {
          if (error instanceof RendererResourceError) throw error;
          if (controller.signal.aborted) throw new RendererResourceError("cancelled");
          throw new RendererResourceError("unavailable");
        } finally {
          lifetimeSignal.removeEventListener("abort", cancel);
          localSignal?.removeEventListener("abort", cancel);
        }
      })();
    },
  });
}
