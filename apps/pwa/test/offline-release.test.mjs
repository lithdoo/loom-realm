import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { buildPwaBundle, finalizeOfflineRelease, validatePwaBundlePayload } from "../scripts/build-bundle.mjs";
import { bundlePath as whole, parseLaunch, parseParts, partPath, partsIndex } from "../src/offline-format.mjs";

test("a serialized generic build can be sealed after writing the product shell", async t => {
  const temp = await mkdtemp(join(tmpdir(), "lr-seal-"));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const outputDir = join(temp, "build"), bundlePath = join(temp, "in.json");
  const payload = { formatVersion: 1, gameEntryText: "{}", launchManifestText: "{}", presentation: {},
    executables: [{ logicalModule: "a", mime: "text/javascript", source: "export {};", contentVersion: "v" }], content: [] };
  assert.throws(() => validatePwaBundlePayload({ ...payload, bundleId: "override" }), /Reserved/);
  await writeFile(bundlePath, JSON.stringify(payload));
  const basePath = "/pwa/example/";
  const product = JSON.parse(JSON.stringify(await buildPwaBundle({ appId: "example", outputDir, bundlePath, basePath })));
  const launch = join(outputDir, "installation-launch.json");
  const read = () => readFile(launch, "utf8");
  const before = await read();
  const seal = (assets, release = 1) => finalizeOfflineRelease({ product, assets, release });
  for (const path of ["/a.js", "../a.js", "%2e%2e/a.js", "a.js#b", "window.js?v=1", "service-worker.js",
    "installation-bundle.json", "generation.json", "_lr/a.js", "https://example.com/a.js"]) {
    await assert.rejects(seal([path]));
  }
  await assert.rejects(seal(["index.html", "index.html"]));
  await assert.rejects(seal([], 0));
  assert.equal(await read(), before);
  const files = await readdir(outputDir);
  await seal([]);
  const sealed = await read();
  assert.deepEqual(await readdir(outputDir), files);
  assert.equal((await parseLaunch(sealed, basePath)).L, (await parseLaunch(before, basePath)).L);
  await assert.rejects(parseLaunch(sealed, "/wrong/"));
  await assert.rejects(parseLaunch(sealed.replace('"release":1', '"release":1,"release":1'), basePath));
  await writeFile(join(outputDir, "index.html"), "product");
  await writeFile(join(outputDir, "icon.png"), "icon");
  const assets = ["index.html", "icon.png?v=12"];
  await assert.rejects(seal(assets), /increase/);
  await seal(assets, 2);
  const final = await read();
  await seal(assets.reverse(), 2);
  assert.equal(await read(), final);
  assert.equal(JSON.parse(final).offlineRelease.required[0].path, "icon.png?v=12");
  await writeFile(join(outputDir, "window.js"), "stale");
  await assert.rejects(seal(assets, 3), /script changed/);
  assert.equal(await read(), final);
});

test("parts-only sealing preserves bundle identity, fits one copy and checks re-sealing", async t => {
  const temp = await mkdtemp(join(tmpdir(), "lr-parts-"));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const outputDir = join(temp, "build"), bundlePath = join(temp, "in.json");
  await writeFile(bundlePath, JSON.stringify({
    formatVersion: 1, gameEntryText: "{}", launchManifestText: "{}", presentation: {},
    executables: [{ logicalModule: "a", mime: "text/javascript", source: "export {};", contentVersion: "v" }],
    content: [], padding: "界".repeat(1500000),
  }));
  const product = await buildPwaBundle({ appId: "parts", outputDir, bundlePath, basePath: "/parts/" });
  const original = await readFile(join(outputDir, whole));
  const seal = (assets = [], release = 1) => finalizeOfflineRelease({ product, assets, release, bundleParts: true });
  await assert.rejects(seal([partsIndex]), /Reserved/);
  await seal();
  assert.ok(!(await readdir(outputDir)).includes(whole));
  const raw = await readFile(join(outputDir, "installation-launch.json"), "utf8");
  const { value } = await parseLaunch(raw, "/parts/");
  assert.equal(value.bundleId, product.bundleId);
  const index = await readFile(join(outputDir, partsIndex), "utf8");
  const hashes = parseParts(index, value.offlineRelease.bundle);
  assert.equal(hashes.length, 2);
  const parts = await Promise.all(hashes.map(hash => readFile(join(outputDir, partPath(hash)))));
  assert.ok(Buffer.concat(parts).equals(original));
  assert.throws(() => parseParts(index.replace(hashes[0], "../other"), value.offlineRelease.bundle));
  await seal();
  // A higher sequence writes a new launch file after the original bundle is gone.
  await seal([], 2);
  const updated = await readFile(join(outputDir, "installation-launch.json"), "utf8");
  assert.equal((await parseLaunch(updated, "/parts/")).value.offlineRelease.release, 2);
  assert.ok(!(await readdir(outputDir)).includes(whole));
  await assert.rejects(seal([], 1), /increase/);
  parts[0][0] ^= 1;
  await writeFile(join(outputDir, partPath(hashes[0])), parts[0]);
  await assert.rejects(seal(), /part changed/);
});
