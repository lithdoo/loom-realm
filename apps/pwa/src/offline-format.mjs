import { validateWebPresentationConfigV1 } from "@loomrealm/renderer/web-presentation";
import { MAX_INSTALLATION_BYTES } from "./installation-limits.mjs";

// Shared by the staging finalizer and both browser readers. Hashes cover decoded HTTP bytes.
export const shellFiles = ["index.html", "window.js", "session-worker.js", "worker-runner.js"];
export const launchPath = "installation-launch.json";
export const indexPath = "installation-index.json";
export const indexLimit = 16 * 1024 * 1024;
export const packSize = 4 * 1024 * 1024;
export const packPath = hash => "packs/" + hash + ".bin";
export const bundlePrefix = "loomrealm-pwa-v2-";
export const launchLimit = 1024 * 1024;
const types = new Map(Object.entries({
  bin: "application/octet-stream", html: "text/html", js: "text/javascript", mjs: "text/javascript", css: "text/css",
  json: "application/json", webmanifest: "application/manifest+json", svg: "image/svg+xml",
  png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", webp: "image/webp", avif: "image/avif",
  ico: "image/x-icon", woff: "font/woff", woff2: "font/woff2", wasm: "application/wasm",
}));
const reserved = [...shellFiles, launchPath, indexPath, "packs", "generation.json", "service-worker.js", "_lr"];

export function assetMime(path, internal = false) {
  if (typeof path !== "string" || !/^[A-Za-z0-9._~/-]+(?:\?[A-Za-z0-9._~=&-]+)?$/.test(path)) throw Error("Invalid offline path");
  const parts = path.split("?")[0].split("/");
  if (parts.some(part => !part || part === "." || part.endsWith(".")) ||
      (!internal && reserved.includes(parts[0].toLowerCase()) && path !== "index.html")) throw Error("Reserved or ambiguous offline path");
  const mime = types.get(parts.at(-1).split(".").at(-1).toLowerCase());
  if (!mime) throw Error("Unsupported offline MIME");
  return mime;
}

export const wire = value => JSON.stringify(value) + "\n";
export const encode = text => new TextEncoder().encode(text);
export async function digest(bytes) {
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return Array.from(hash, byte => byte.toString(16).padStart(2, "0")).join("");
}

function exact(value, keys) {
  if (!value || typeof value !== "object" || Object.keys(value).join(" ") !== keys ||
      Object.keys(value).length !== keys.split(" ").length) throw Error("Unexpected offline fields");
}
function checkFile(file, index) {
  exact(file, "path mime bytes sha256");
  if (index && file.path !== indexPath || file.mime !== assetMime(file.path, index || shellFiles.includes(file.path)) ||
      !Number.isSafeInteger(file.bytes) || file.bytes <= 0 || file.bytes > indexLimit ||
      typeof file.sha256 !== "string" || !/^[a-f0-9]{64}$/.test(file.sha256)) throw Error("Invalid offline file");
}

export async function parseLaunch(raw, scope) {
  const value = JSON.parse(raw);
  const { bundleId, index, packBytes, presentation, offlineRelease: meta } = value;
  exact(value, meta === undefined ? "bundleId index packBytes presentation" : "bundleId index packBytes presentation offlineRelease");
  if (wire(value) !== raw || encode(raw).length > launchLimit || typeof bundleId !== "string" ||
      !/^loomrealm-pwa-v2-[a-f0-9]{64}$/.test(bundleId) || !presentation || typeof presentation !== "object" ||
      Array.isArray(presentation)) throw Error("Invalid PWA launch");
  checkFile(index, true);
  if (!Number.isSafeInteger(packBytes) || packBytes < 0 || packBytes > MAX_INSTALLATION_BYTES) throw Error("Invalid pack bytes");
  const core = wire({ bundleId, index, packBytes, presentation });
  const L = await digest(encode(core));
  if (meta !== undefined) {
    exact(meta, "version appId basePath generation release launchCoreHash required");
    if (meta.version !== 2 || typeof meta.appId !== "string" || !/^[a-z0-9]+(?:[a-z0-9-]*[a-z0-9])?$/.test(meta.appId) ||
        meta.basePath !== scope || !/^\/(?:[A-Za-z0-9_~-][A-Za-z0-9_.~-]*\/)*$/.test(scope) ||
        typeof meta.generation !== "string" || !/^pwa-v1-[a-f0-9]{32}$/.test(meta.generation) ||
        !Number.isSafeInteger(meta.release) || meta.release < 1 || meta.launchCoreHash !== L ||
        encode(JSON.stringify(meta)).length > 65536 || !Array.isArray(meta.required) ||
        meta.required.length > 64) throw Error("Invalid offline release");
    await verifyIdentity(meta.generation, value);
    let previous = "", total = 0;
    for (const file of meta.required) {
      checkFile(file, false);
      total += file.bytes;
      if (file.path <= previous || total > 16 * 1024 * 1024) throw Error("Invalid offline asset order or size");
      previous = file.path;
    }
    if (!shellFiles.every(path => meta.required.some(file => file.path === path))) throw Error("Incomplete offline shell");
  }
  return { value, L, D: meta === undefined ? L : await digest(encode(raw)) };
}

export async function verifyIdentity(generation, launch) {
  if (launch.bundleId !== bundlePrefix + await digest(encode(generation + "\0" + launch.index.sha256))) {
    throw Error("Invalid PWA index identity");
  }
}

// Share the renderer's shape and naming rules. Only index the requested
// presentation objects, not a second copy of every Content identity.
export function presentationResources(presentation, content) {
  const { scripts, styles } = validateWebPresentationConfigV1(presentation);
  const wanted = new Map();
  for (const [refs, mime] of [[scripts, "text/javascript"], [styles, "text/css"]]) {
    for (const { databasePath, namespace, key } of refs) {
      const id = [databasePath, "resource." + namespace, key].join("\0");
      if (wanted.has(id)) throw Error("Conflicting PWA presentation resource");
      wanted.set(id, { mime });
    }
  }
  for (const entry of content) {
    if (entry.kind !== "resource") continue;
    const match = wanted.get([entry.databasePath, entry.namespace, entry.key].join("\0"));
    if (match) match.entry = entry;
  }
  return Array.from(wanted.values(), ({ entry, mime }) => {
    if (!entry || entry.mime.split(";")[0].trim().toLowerCase() !== mime) {
      throw Error("Missing or invalid PWA presentation resource");
    }
    return entry;
  });
}
