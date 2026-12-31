import { productBasePath, validAppId } from "../src/product-paths.mjs";
import { presentationResources } from "../src/offline-format.mjs";
import { validateManifests, validatedMime } from "../src/installation-plan.mjs";
import { buildPacks } from "./build-packs.mjs";
import { validatePwaLogicalModule } from "@loomrealm/game-launcher-pwa";
import { buildReceipt, verifyPwaRelease, writeGeneration } from "./finalize-offline-release.mjs";
import { JsonStreamReader } from "@loomrealm/wire";
import { createReadStream } from "node:fs";
import { lstat, mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { canonicalDatabasePath, contentLogicalSegment } from "@loomrealm/fsdb/names";
import { deriveProductGeneration, emitProductArtifacts } from "./build-identity.mjs";
import { pwaBundleId } from "./pwa-bundle-id.mjs";
import { validateProductShell } from "./product-shell.mjs";

const root = fileURLToPath(new URL("..", import.meta.url));
const sourceRoot = join(root, "src");
const entries = Object.freeze([
  { input: join(sourceRoot, "bundle-window-entry.ts"), output: "window.js" },
  { input: join(sourceRoot, "session-worker-entry.ts"), output: "session-worker.js" },
  { input: join(sourceRoot, "worker-runner-entry.ts"), output: "worker-runner.js" },
  { input: join(sourceRoot, "bundle-service-worker-entry.ts"), output: "service-worker.js" },
]);

function requireString(value, label) {
  if (typeof value !== "string" || value.length === 0) throw new TypeError(label + " must be a non-empty string");
  return value;
}

function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function validBase64(value) {
  if (value.length === 0) return true;
  if (value.length % 4 !== 0) return false;
  return Buffer.from(value, "base64").toString("base64") === value;
}

function createValidator(value) {
  if (!isObject(value) || value.formatVersion !== 1) throw new TypeError("PWA bundle formatVersion must be 1");
  if (Object.hasOwn(value, "bundleId")) throw new TypeError("Reserved bundleId");
  requireString(value.gameEntryText, "gameEntryText");
  requireString(value.launchManifestText, "launchManifestText");
  try {
    if (!isObject(JSON.parse(value.gameEntryText))) throw new Error();
  } catch {
    throw new TypeError("gameEntryText must contain a JSON object");
  }
  try {
    if (!isObject(JSON.parse(value.launchManifestText))) throw new Error();
  } catch {
    throw new TypeError("launchManifestText must contain a JSON object");
  }
  for (const name of ["executables", "content"]) {
    const src = value[name];
    if (!src || typeof src === "string" || !(src[Symbol.iterator] || src[Symbol.asyncIterator])) throw new TypeError(name + " must be iterable");
  }
  const { manifest } = validateManifests(value.gameEntryText, value.launchManifestText);
  const modules = new Set();
  const identities = new Set();
  function external(entry) {
    const count = [entry.file, entry.stream, entry.body, entry.source].filter(v => v !== undefined).length;
    if (count !== 1) throw new TypeError("Specify one PWA content source");
    if (entry.file !== undefined) requireString(entry.file, "file");
    if (entry.stream !== undefined && typeof entry.stream !== "function" &&
        (!entry.stream || typeof entry.stream === "string" || !(entry.stream[Symbol.iterator] || entry.stream[Symbol.asyncIterator]))) {
      throw new TypeError("Expected a byte stream");
    }
    return entry.file !== undefined || entry.stream !== undefined;
  }
  function executable(entry, index) {
    if (!isObject(entry)) throw new TypeError("Invalid executable at index " + index);
    validatePwaLogicalModule(entry.logicalModule);
    if (modules.has(entry.logicalModule)) throw new TypeError("Duplicate executable module: " + entry.logicalModule);
    modules.add(entry.logicalModule);
    if (entry.mime !== "text/javascript" && entry.mime !== "application/javascript") {
      throw new TypeError("Unsupported executable MIME type at index " + index);
    }
    if (!external(entry)) requireString(entry.source, "executables[" + index + "].source");
  }
  function content(entry, index) {
    if (!isObject(entry)) throw new TypeError("Invalid Content entry at index " + index);
    if (!["record", "group", "resource"].includes(entry.kind)) {
      throw new TypeError("Invalid Content kind at index " + index);
    }
    requireString(entry.databasePath, "content[" + index + "].databasePath");
    requireString(entry.namespace, "content[" + index + "].namespace");
    requireString(entry.key, "content[" + index + "].key");
    let databasePath;
    try { databasePath = canonicalDatabasePath(entry.databasePath); }
    catch { throw new TypeError("Invalid databasePath at index " + index); }
    let namespace;
    let key;
    try {
      namespace = contentLogicalSegment(entry.namespace);
      key = entry.key.split("/").map((part) => contentLogicalSegment(part)).join("/");
    } catch {
      throw new TypeError("Invalid Content name at index " + index);
    }
    if (entry.kind !== "resource" && key.includes("/")) throw new TypeError("Invalid Content key at index " + index);
    requireString(entry.mime, "content[" + index + "].mime");
    const { essence } = validatedMime(entry.mime);
    if (entry.kind === "record" && essence !== "application/json" || entry.kind === "group" && essence !== "application/x-ndjson") {
      throw new TypeError("Invalid PWA structured MIME");
    }
    if (!external(entry) && !(entry.body instanceof Uint8Array) && (entry.encoding !== "base64" || typeof entry.body !== "string" || !validBase64(entry.body))) {
      throw new TypeError("Content body must be canonical base64 at index " + index);
    }
    const identity = [databasePath, entry.kind, namespace, key].join("\0");
    if (identities.has(identity)) throw new TypeError("Duplicate PWA Content identity at index " + index);
    identities.add(identity);
  }
  function finish() {
    if (!modules.size || manifest.subsystems.some(binding => !modules.has(binding.module))) throw new TypeError("Missing PWA executable");
  }
  return { content, executable, finish };
}

export function validatePwaBundlePayload(value) {
  const validator = createValidator(value);
  if (!Array.isArray(value.content) || !Array.isArray(value.executables) || !value.executables.length) throw Error("Expected content and executable arrays");
  value.content.forEach(validator.content);
  value.executables.forEach(validator.executable);
  validator.finish();
  presentationResources(value.presentation, value.content);
  return value;
}

function indexHtml(basePath) {
  return '<!doctype html>\n<html>\n<head><meta charset="utf-8"><base href="' + basePath.replaceAll("&", "&amp;") +
    '"><meta name="viewport" content="width=device-width,initial-scale=1"></head>\n<body><script type="module" src="./window.js"></script></body>\n</html>\n';
}

async function publish(directory, target, appId) {
  const existing = await lstat(target).catch(error => { if (error.code !== "ENOENT") throw error; });
  if (!existing) return rename(directory, target);
  if (!existing.isDirectory() || existing.isSymbolicLink()) throw Error("Invalid PWA output directory");
  if ((await readdir(target)).length) {
    const path = join(target, "generation.json");
    const info = await lstat(path).catch(() => null);
    const previous = info?.isFile() && !info.isSymbolicLink() ? JSON.parse(await readFile(path, "utf8")) : null;
    if (previous?.appId !== appId || !/^pwa-v1-[a-f0-9]{32}$/.test(previous.generation)) {
      throw Error("Refusing to replace an unrelated output directory");
    }
  }
  const previous = directory + ".previous";
  await rename(target, previous);
  try { await rename(directory, target); }
  catch (cause) { await rename(previous, target); throw cause; }
  await rm(previous, { recursive: true, force: true });
}

async function readDescriptor(path) {
  const parser = new JsonStreamReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  for await (const chunk of createReadStream(path)) parser.push(decoder.decode(chunk, { stream: true }));
  parser.push(decoder.decode());
  const payload = parser.finish();
  for (const rows of [payload?.content, payload?.executables]) {
    if (Array.isArray(rows)) for (const entry of rows) {
      if (typeof entry?.file === "string") entry.file = resolve(dirname(path), entry.file);
    }
  }
  return payload;
}

export async function compileProductRuntime(entries, root, definitions) {
  const generation = await deriveProductGeneration(entries, root, definitions);
  return { generation, emit: output => emitProductArtifacts(entries, output, root, generation, definitions) };
}

// File inputs are trusted build descriptors. Products can supply iterables
// directly, including one-shot async iterators and byte streams.
export async function buildBundle(options, compileRuntime) {
  const { appId, payload: direct, bundlePath } = options;
  if (!validAppId(appId)) throw Error("Invalid PWA product identity");
  const basePath = productBasePath(options.basePath);
  if (!!direct === !!bundlePath) throw Error("Provide one PWA input");
  const payload = direct ?? await readDescriptor(bundlePath);
  const validator = createValidator(payload);
  const definitions = { __LOOMREALM_BUNDLE__: "true", __LOOMREALM_PRODUCT_SHELL__: JSON.stringify(validateProductShell(options.shell)) };
  const { generation, emit } = await compileRuntime(entries, root, definitions);
  const outputDir = resolve(options.outputDir);
  const toCwd = relative(outputDir, process.cwd());
  if (!basename(outputDir) || !toCwd || (!isAbsolute(toCwd) && toCwd !== ".." && !toCwd.startsWith(".." + sep))) throw Error("Unsafe PWA output directory");
  await mkdir(dirname(outputDir), { recursive: true });
  const staging = await mkdtemp(join(dirname(outputDir), "." + basename(outputDir) + "-"));
  try {
    const { index, packBytes, statistics } = await buildPacks(staging, payload, validator);
    await emit(staging);
    const bundleId = pwaBundleId(generation, index.sha256);
    await writeFile(join(staging, "installation-launch.json"), JSON.stringify({ bundleId, index, packBytes }) + "\n");
    await writeFile(join(staging, "index.html"), indexHtml(basePath));
    await writeGeneration(staging, { generation, appId, basePath });
    const product = { appId, basePath, bundleId, generation, outputDir, statistics };
    const receipt = await buildReceipt({ ...product, outputDir: staging });
    await verifyPwaRelease(staging);
    await publish(staging, outputDir, appId);
    return Object.freeze({ ...product, receipt: { ...receipt, root: await realpath(outputDir) } });
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}
