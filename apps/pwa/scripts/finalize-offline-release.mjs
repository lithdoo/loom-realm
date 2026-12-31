import { pathParts, productAssetPath, productBasePath, validAppId } from "../src/product-paths.mjs";
import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { lstat, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { writePages } from "./build-packs.mjs";
import { indexPwaExecutableStreamV1 } from "@loomrealm/game-launcher-pwa";
import { planInstallation, validateStructuredContent, validateStructuredStream } from "../src/installation-plan.mjs";
import { packSize, readIndex, shellAssets, verifyIdentity, assetMime, indexPath, launchPath, parseLaunch, packPath, shellFiles, wire } from "../src/offline-format.mjs";

async function regularFile(root, path) {
  let file = root;
  for (const part of pathParts(path.split("?")[0])) {
    file = join(file, part);
    if ((await lstat(file)).isSymbolicLink()) throw Error("Linked offline asset");
  }
  if (await realpath(file) !== file || !(await lstat(file)).isFile()) throw Error("Invalid offline asset");
  return file;
}

async function describe(root, path, declared = undefined) {
  const mime = assetMime(path, true, declared);
  const file = await regularFile(root, path);
  const hash = createHash("sha256");
  let bytes = 0;
  for await (const chunk of createReadStream(file)) {
    hash.update(chunk);
    bytes += chunk.length;
  }
  return { path, mime, bytes, sha256: hash.digest("hex") };
}

export async function buildReceipt({ outputDir, appId, basePath, generation, bundleId }) {
  const root = await realpath(outputDir);
  const files = {};
  for (const path of [...shellFiles.slice(1), "service-worker.js", indexPath, launchPath, "generation.json"]) {
    files[path] = (await describe(root, path)).sha256;
  }
  return { version: 1, root, appId, basePath, generation, bundleId, files };
}

export async function finalizeOfflineRelease({ product, release, assets }) {
  const { appId, basePath, generation, bundleId, receipt } = product;
  const root = await realpath(resolve(product.outputDir));
  if (receipt?.version !== 1 || root !== receipt.root || appId !== receipt.appId || basePath !== receipt.basePath ||
      generation !== receipt.generation || bundleId !== receipt.bundleId) throw Error("PWA build receipt mismatch");
  if (!Array.isArray(assets)) throw Error("Invalid offline assets");
  const declared = new Map();
  for (const asset of assets) {
    const path = productAssetPath(typeof asset === "string" ? asset : asset?.path);
    if (declared.has(path)) throw Error("Duplicate offline asset");
    const mime = assetMime(path, false, asset?.mime);
    if (typeof asset !== "string" && asset.mime !== mime) throw Error("Invalid offline asset type");
    declared.set(path, mime);
  }
  const launch = join(root, launchPath);
  await describe(root, launchPath);
  const original = await readFile(launch, "utf8");
  const { value, L } = await parseLaunch(original, basePath);
  if (L !== receipt.files[launchPath] || value.bundleId !== bundleId) throw Error("PWA launch changed");
  const required = [];
  const index = await describe(root, indexPath);
  for (const file of [index, await describe(root, "generation.json"), await describe(root, "service-worker.js")]) {
    if (file.sha256 !== receipt.files[file.path]) throw Error("PWA artifact changed: " + file.path);
  }
  await verifyIndex(root, value);
  for (const path of [...new Set([...shellFiles, ...declared.keys()])].sort()) {
    const file = await describe(root, path, declared.get(path));
    if (shellFiles.slice(1).includes(path) && receipt.files[path] !== file.sha256) throw Error("PWA script changed");
    required.push(file);
  }
  shellAssets([required]);
  const shell = await writePages(root, required);
  const next = wire({ bundleId, index, packBytes: value.packBytes, offlineRelease: {
    version: 3, appId, basePath, generation, release, launchCoreHash: L, shell,
  } });
  await parseLaunch(next, basePath);
  if (original === next) return;
  if (value.offlineRelease && value.offlineRelease.release >= release) throw Error("Offline release must increase");
  const tmp = launch + "." + randomUUID();
  try {
    await writeFile(tmp, next, { flag: "wx" });
    await rename(tmp, launch);
  } finally {
    await rm(tmp, { force: true });
  }
}

async function checkArtifact(root, expected, kind) {
  const file = await describe(root, expected.path, expected.mime);
  if (file.sha256 !== expected.sha256 || file.bytes !== expected.bytes || file.mime !== expected.mime) {
    throw Error("PWA " + kind + " changed: " + expected.path);
  }
}

async function readPages(root, launch) {
  async function load(file) {
    await checkArtifact(root, file, "index");
    return JSON.parse(await readFile(join(root, file.path), "utf8"));
  }
  const index = await readIndex(await load(launch.index), load);
  const pages = [];
  for (const file of launch.offlineRelease?.shell ?? []) pages.push(await load(file));
  return { index, required: pages.length ? shellAssets(pages) : [] };
}

async function verifyIndex(root, value) {
  const { index } = await readPages(root, { index: value.index });
  await verifyPacks(root, value, index);
}

const runtimeFiles = [...shellFiles.slice(1), "service-worker.js"];

export async function writeGeneration(directory, { generation, appId, basePath }) {
  const root = await realpath(directory);
  const runtime = {};
  for (const path of runtimeFiles) runtime[path] = (await describe(root, path)).sha256;
  await writeFile(join(root, "generation.json"), wire({ version: 1, generation, appId, basePath, runtime }));
}

async function verifyPacks(root, launch, index) {
  const plan = planInstallation(index);
  if (plan.packBytes !== launch.packBytes) throw Error("PWA pack size mismatch");
  const decoder = new TextDecoder("utf-8", { fatal: true });
  // Keep one small Pack or one module in memory. Never buffer a large resource.
  async function* sources() {
    for (const pack of plan.byHash.values()) {
      const path = packPath(pack.hash);
      const file = await regularFile(root, path);
      const info = await lstat(file);
      if (info.size !== pack.size) throw Error("PWA pack changed");
      const data = pack.size <= packSize ? await readFile(file) : undefined;
      const digest = data ? createHash("sha256").update(data).digest("hex") : (await describe(root, path)).sha256;
      if (digest !== pack.hash) throw Error("PWA pack changed");
      for (const ref of pack.refs) {
        const body = data?.subarray(ref.offset, ref.offset + ref.size);
        const hash = ref.offset === 0 && ref.size === pack.size ? digest : createHash("sha256").update(body).digest("hex");
        if (ref.contentVersion !== "sha256:" + hash) throw Error("PWA object digest mismatch");
        if ("logicalModule" in ref) {
          yield { logicalModule: ref.logicalModule, contentVersion: ref.contentVersion, source: decoder.decode(body ?? await readFile(file)) };
        } else if (ref.kind !== "resource") {
          if (body) validateStructuredContent(ref.kind, body);
          else await validateStructuredStream(ref.kind, createReadStream(file));
        }
      }
    }
  }
  await indexPwaExecutableStreamV1(sources());
}

export async function readPwaRelease(outputDir) {
  const root = await realpath(outputDir);
  const { appId, generation, basePath, version, runtime } = JSON.parse(await readFile(await regularFile(root, "generation.json"), "utf8"));
  if (version !== 1 || typeof generation !== "string" || !/^pwa-v1-[0-9a-f]{32}$/.test(generation) ||
      !validAppId(appId) || productBasePath(basePath) !== basePath) throw Error("Invalid PWA generation");
  for (const path of runtimeFiles) {
    if ((await describe(root, path)).sha256 !== runtime?.[path]) throw Error("PWA runtime changed: " + path);
  }
  await regularFile(root, launchPath);
  const { value: launch, D: digest } = await parseLaunch(await readFile(join(root, launchPath), "utf8"), basePath);
  await verifyIdentity(generation, launch);
  const meta = launch.offlineRelease;
  if (meta && (meta.generation !== generation || meta.appId !== appId)) throw Error("PWA release identity mismatch");
  return { appId, generation, basePath, launch, digest, ...await readPages(root, launch) };
}

export async function verifyPwaRelease(outputDir) {
  const root = await realpath(outputDir);
  const result = await readPwaRelease(root);
  await verifyPacks(root, result.launch, result.index);
  for (const file of result.required) await checkArtifact(root, file, "shell asset");
  return result;
}
