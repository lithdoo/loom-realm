import { pathParts, productAssetPath, productBasePath, validAppId } from "./product-paths.mjs";
import { validateWebPresentationConfigV1 } from "@loomrealm/renderer/web-presentation";

// Shared by the staging finalizer and both browser readers. Hashes cover decoded HTTP bytes.
export const shellFiles = ["index.html", "window.js", "session-worker.js", "worker-runner.js"];
export const launchPath = "installation-launch.json";
export const indexPath = "installation-index.json";
export const packSize = 4 * 1024 * 1024;
export const packPath = hash => "packs/" + hash + ".bin";
export const bundlePrefix = "loomrealm-pwa-v3-";
const types = new Map(Object.entries({
  bin: "application/octet-stream", html: "text/html", js: "text/javascript", mjs: "text/javascript", css: "text/css",
  json: "application/json", webmanifest: "application/manifest+json", svg: "image/svg+xml",
  png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", webp: "image/webp", avif: "image/avif",
  ico: "image/x-icon", woff: "font/woff", woff2: "font/woff2", wasm: "application/wasm",
}));
const reserved = [...shellFiles, launchPath, indexPath, "packs", "indexes", "generation.json", "service-worker.js", "_lr"];

export function assetMime(path, internal = false, declared = undefined) {
  if (productAssetPath(path) !== path) throw TypeError("Noncanonical offline path");
  const parts = pathParts(path.split("?")[0]);
  const first = parts[0].toLowerCase();
  if (reserved.includes(first) && !internal && path !== "index.html") throw TypeError("Reserved offline path");
  if (declared !== undefined && !reserved.includes(first)) {
    if (typeof declared !== "string" || !/^[a-z0-9!#$%&'*+.^_|~-]+\/[a-z0-9!#$%&'*+.^_|~-]+$/.test(declared)) throw TypeError("Invalid offline MIME");
    return declared;
  }
  const mime = types.get(parts.at(-1).split(".").at(-1).toLowerCase());
  if (!mime) throw TypeError("Unsupported offline MIME");
  return mime;
}

export const wire = value => JSON.stringify(value) + "\n";
export const encode = text => new TextEncoder().encode(text);
export async function digest(bytes) {
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return Array.from(hash, byte => byte.toString(16).padStart(2, "0")).join("");
}

function exact(value, keys) {
  const fields = keys.split(" ");
  if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).length !== fields.length ||
      Object.keys(value).some((key, i) => key !== fields[i])) throw TypeError("Unexpected offline fields");
}
function checkFile(file, index) {
  exact(file, "path mime bytes sha256");
  if (index && file.path !== indexPath || file.mime !== assetMime(file.path, index || shellFiles.includes(file.path), file.mime) ||
      !Number.isSafeInteger(file.bytes) || file.bytes < 0 || (index || shellFiles.includes(file.path)) && file.bytes === 0 ||
      typeof file.sha256 !== "string" || !/^[a-f0-9]{64}$/.test(file.sha256)) throw TypeError("Invalid offline file");
}

export async function parseLaunch(raw, scope) {
  const value = JSON.parse(raw);
  const { bundleId, index, packBytes, offlineRelease: meta } = value;
  exact(value, meta === undefined ? "bundleId index packBytes" : "bundleId index packBytes offlineRelease");
  if (wire(value) !== raw || typeof bundleId !== "string" ||
      !/^loomrealm-pwa-v3-[a-f0-9]{64}$/.test(bundleId)) throw TypeError("Invalid PWA launch");
  checkFile(index, true);
  if (!Number.isSafeInteger(packBytes) || packBytes < 0) throw TypeError("Invalid pack bytes");
  const core = wire({ bundleId, index, packBytes });
  const L = await digest(encode(core));
  if (meta !== undefined) {
    exact(meta, "version appId basePath generation release launchCoreHash shell");
    if (meta.version !== 3 || !validAppId(meta.appId) || meta.basePath !== scope || productBasePath(scope) !== scope ||
      typeof meta.generation !== "string" || !/^pwa-v1-[a-f0-9]{32}$/.test(meta.generation) ||
        !Number.isSafeInteger(meta.release) || meta.release < 1 || meta.launchCoreHash !== L ||
        !Array.isArray(meta.shell) || !meta.shell.length) throw TypeError("Invalid offline release");
    await verifyIdentity(meta.generation, value);
    for (const page of meta.shell) checkPage(page);
  }
  return { value, L, D: meta === undefined ? L : await digest(encode(raw)) };
}

export async function verifyIdentity(generation, launch) {
  if (launch.bundleId !== bundlePrefix + await digest(encode(generation + "\0" + launch.index.sha256))) {
    throw TypeError("Invalid PWA index identity");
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
      if (wanted.has(id)) throw TypeError("Conflicting PWA presentation resource");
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
      throw TypeError("Missing or invalid PWA presentation resource");
    }
    return entry;
  });
}

export function addBytes(sum, n) {
  if (!Number.isSafeInteger(n) || n < 0 || !Number.isSafeInteger(sum + n)) throw TypeError("Invalid byte count");
  return sum + n;
}

export const pagePath = hash => "indexes/" + hash + ".json";
export function checkPage(file) {
  exact(file, "path mime bytes sha256");
  if (typeof file.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(file.sha256) || file.path !== pagePath(file.sha256) ||
      file.mime !== "application/json" || !Number.isSafeInteger(file.bytes) || file.bytes < 1) {
    throw TypeError("Invalid PWA index page");
  }
}

export function shellAssets(pages) {
  const required = [];
  let previous = "";
  for (const page of pages) {
    if (!Array.isArray(page) || !page.length) throw TypeError("Invalid shell page");
    for (const file of page) {
      checkFile(file, false);
      if (file.path <= previous) throw TypeError("Invalid offline asset order");
      previous = file.path;
      required.push(file);
    }
  }
  if (!shellFiles.every(path => required.some(file => file.path === path))) throw TypeError("Incomplete offline shell");
  return required;
}

// A page is a physical unit. An unusually large item may occupy its own page.
// Only the root and the current page have to be decoded as JSON at once.
export async function readIndex(root, readPage) {
  exact(root, "version gameEntryText launchManifestText scripts styles packs content executables");
  if (root.version !== 3) throw TypeError("Invalid PWA index version");
  const decoded = {};
  for (const field of ["gameEntryText", "launchManifestText", "scripts", "styles", "packs", "content", "executables"]) {
    const pages = root[field];
    if (!Array.isArray(pages)) throw TypeError("Invalid index directory");
    const rows = [];
    for (const page of pages) {
      checkPage(page);
      const items = await readPage(page);
      if (!Array.isArray(items) || !items.length) throw TypeError("Invalid index page");
      for (const entry of items) {
        if ((field === "gameEntryText" || field === "launchManifestText") && typeof entry !== "string") throw TypeError("Invalid manifest page");
        rows.push(entry);
      }
    }
    decoded[field] = rows;
  }
  return { version: 3, gameEntryText: decoded.gameEntryText.join(""), launchManifestText: decoded.launchManifestText.join(""),
    presentation: { formatVersion: 1, scripts: decoded.scripts, styles: decoded.styles },
    packs: decoded.packs, content: decoded.content, executables: decoded.executables };
}
