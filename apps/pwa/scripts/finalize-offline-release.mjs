import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { lstat, open, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { assetMime, bundlePath, launchPath, parseLaunch, parseParts, partsIndex, partPath, partSize, shellFiles, wire } from "../src/offline-format.mjs";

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
  for (const path of [...shellFiles.slice(1), "service-worker.js", bundlePath, launchPath, "generation.json"]) {
    files[path] = (await describe(root, path)).sha256;
  }
  return { version: 1, root, appId, basePath, generation, bundleId, files };
}

// Authenticate the small index through the existing shell manifest.
async function writeParts(root, bundle) {
  const hashes = [];
  const input = await open(join(root, bundlePath), "r");
  const full = createHash("sha256");
  try {
    const buffer = Buffer.allocUnsafe(partSize);
    for (let offset = 0; offset < bundle.bytes;) {
      const part = buffer.subarray(0, Math.min(partSize, bundle.bytes - offset));
      let read = 0;
      while (read < part.length) {
        const { bytesRead } = await input.read(part, read, part.length - read);
        if (!bytesRead) throw Error("Truncated bundle while splitting");
        read += bytesRead;
      }
      full.update(part);
      const hash = createHash("sha256").update(part).digest("hex");
      hashes.push(hash);
      const file = join(root, partPath(hash));
      try { await writeFile(file, part, { flag: "wx" }); }
      catch (cause) {
        if (cause.code !== "EEXIST" || !(await lstat(file)).isFile() || !(await readFile(file)).equals(part)) throw cause;
      }
      offset += read;
    }
  } finally { await input.close(); }
  if (full.digest("hex") !== bundle.sha256) throw Error("Bundle changed while splitting");
  const index = wire({ version: 1, bundleHash: bundle.sha256, hashes });
  const file = join(root, partsIndex);
  try { await writeFile(file, index, { flag: "wx" }); }
  catch (cause) {
    if (cause.code !== "EEXIST" || !(await lstat(file)).isFile() || await readFile(file, "utf8") !== index) throw cause;
  }
}

// Re-sealing a parts-only directory must still check the original build
// receipt, including the order and exact length of the reconstructed bytes.
async function verifyParts(root, bundle) {
  const index = await describe(root, partsIndex);
  if (index.bytes > 16384) throw Error("Oversized PWA parts index");
  const hashes = parseParts(await readFile(join(root, partsIndex), "utf8"), bundle);
  const full = createHash("sha256");
  for (const [i, hash] of hashes.entries()) {
    const file = join(root, partPath(hash));
    const stat = await lstat(file);
    if (!stat.isFile() || stat.size !== Math.min(partSize, bundle.bytes - i * partSize)) throw Error("Invalid PWA part");
    const part = await readFile(file);
    if (createHash("sha256").update(part).digest("hex") !== hash) throw Error("PWA part changed");
    full.update(part);
  }
  if (full.digest("hex") !== bundle.sha256) throw Error("PWA bundle changed");
  return bundle;
}

export async function finalizeOfflineRelease({ product, release, assets, bundleParts = false }) {
  const { appId, basePath, generation, bundleId, receipt } = product;
  const root = await realpath(resolve(product.outputDir));
  if (receipt?.version !== 1 || root !== receipt.root || appId !== receipt.appId || basePath !== receipt.basePath ||
      generation !== receipt.generation || bundleId !== receipt.bundleId) throw Error("PWA build receipt mismatch");
  if (!Array.isArray(assets) || new Set(assets).size !== assets.length || assets.length > 64) throw Error("Invalid offline assets");
  for (const path of assets) assetMime(path);
  if (typeof bundleParts !== "boolean" || assets.some(path => path.split("?")[0].toLowerCase() === partsIndex)) {
    throw Error("Reserved PWA parts index");
  }
  const launch = join(root, launchPath);
  await describe(root, launchPath);
  const original = await readFile(launch, "utf8");
  const { value, L } = await parseLaunch(original, basePath);
  if (L !== receipt.files[launchPath] || value.bundleId !== bundleId) throw Error("PWA launch changed");
  const required = [];
  const split = value.offlineRelease?.required.some(file => file.path === partsIndex);
  const whole = join(root, bundlePath);
  const exists = await lstat(whole).then(() => true, error => {
    if (error.code !== "ENOENT") throw error;
    return false;
  });
  if (split && !bundleParts) throw Error("Rebuild before reverting to single-file delivery");
  const bundle = !exists && split ? await verifyParts(root, value.offlineRelease.bundle) : await describe(root, bundlePath);
  for (const file of [bundle, await describe(root, "generation.json"), await describe(root, "service-worker.js")]) {
    if (file.sha256 !== receipt.files[file.path]) throw Error("PWA artifact changed: " + file.path);
  }
  if (bundleParts && exists) await writeParts(root, bundle);
  for (const path of [...new Set([...shellFiles, ...assets, ...(bundleParts ? [partsIndex] : [])])].sort()) {
    const file = await describe(root, path);
    if (shellFiles.slice(1).includes(path) && receipt.files[path] !== file.sha256) throw Error("PWA script changed");
    required.push(file);
  }
  const next = wire({ bundleId, presentation: value.presentation, offlineRelease: {
    version: 1, appId, basePath, generation, release, launchCoreHash: L, required, bundle,
  } });
  await parseLaunch(next, basePath);
  if (original === next) {
    if (bundleParts && exists) await rm(whole);
    return;
  }
  if (value.offlineRelease && value.offlineRelease.release >= release) throw Error("Offline release must increase");
  const tmp = launch + "." + randomUUID();
  try {
    await writeFile(tmp, next, { flag: "wx" });
    await rename(tmp, launch);
    if (bundleParts && exists) await rm(whole);
  } finally {
    await rm(tmp, { force: true });
  }
}
