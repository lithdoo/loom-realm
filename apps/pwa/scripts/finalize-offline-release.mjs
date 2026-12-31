import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { lstat, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { assetMime, indexPath, launchPath, parseLaunch, packPath, shellFiles, wire } from "../src/offline-format.mjs";

async function describe(root, path) {
  const mime = assetMime(path, true);
  let file = root;
  for (const part of path.split("?")[0].split("/")) {
    file = join(file, part);
    if ((await lstat(file)).isSymbolicLink()) throw Error("Linked offline asset");
  }
  if (await realpath(file) !== file || !(await lstat(file)).isFile()) throw Error("Invalid offline asset");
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
  if (!Array.isArray(assets) || new Set(assets).size !== assets.length || assets.length > 64) throw Error("Invalid offline assets");
  for (const path of assets) assetMime(path);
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
  const { packs } = JSON.parse(await readFile(join(root, indexPath), "utf8"));
  for (const pack of packs) {
    const file = await describe(root, packPath(pack.hash));
    if (file.sha256 !== pack.hash || file.bytes !== pack.size) throw Error("PWA pack changed");
  }
  for (const path of [...new Set([...shellFiles, ...assets])].sort()) {
    const file = await describe(root, path);
    if (shellFiles.slice(1).includes(path) && receipt.files[path] !== file.sha256) throw Error("PWA script changed");
    required.push(file);
  }
  const next = wire({ bundleId, index, packBytes: value.packBytes, presentation: value.presentation, offlineRelease: {
    version: 2, appId, basePath, generation, release, launchCoreHash: L, required,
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
