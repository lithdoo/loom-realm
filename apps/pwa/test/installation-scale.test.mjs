import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildPwaBundle, finalizeOfflineRelease, readPwaRelease, validatePwaBundlePayload, verifyPwaRelease,
} from "@loomrealm/pwa/build";
import { parseLaunch, wire } from "../src/offline-format.mjs";

const fixture = () => ({
  formatVersion: 1, gameEntryText: JSON.stringify({ formatVersion: 1, initial: { subsystem: "demo", input: {} }, subsystems: [{ key: "demo" }] }),
    launchManifestText: JSON.stringify({ formatVersion: 1, subsystems: [{ key: "demo", module: "0.mjs" }] }),
  presentation: { formatVersion: 1, scripts: [], styles: [] },
  executables: [{ logicalModule: "0.mjs", mime: "text/javascript", source: "export default 1;" }],
  content: [],
});
const resource = { databasePath: "Demo", kind: "resource", namespace: "resource.demo", key: "sample", mime: "application/octet-stream" };
async function setup(t) {
  const dir = await mkdtemp(join(tmpdir(), "lr-install-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return { appId: "fixture", outputDir: join(dir, "build"), basePath: "/demo/" };
}

test("launch accepts product sizes above 1 GiB while rejecting imprecise and negative sizes", async () => {
  const hash = "0".repeat(64);
  const index = { path: "installation-index.json", mime: "application/json", bytes: 17 * 1024 ** 2, sha256: hash };
  const parse = packBytes => parseLaunch(wire({ bundleId: "loomrealm-pwa-v3-" + hash, index, packBytes }), "/demo/");
  await parse(1024 ** 3 + 1);
  for (const size of [-1, 1.1, Number.MAX_SAFE_INTEGER + 1]) await assert.rejects(parse(size));
});

test("[stability] more than 16,384 objects and 1,024 modules round-trip through verified index pages", async t => {
  const options = await setup(t);
  const payload = fixture();
  payload.content = Array.from({ length: 16385 }, (_, i) => ({ ...resource, key: "k" + i, body: Uint8Array.of(i) }));
  payload.executables = Array.from({ length: 1025 }, (_, i) => ({ ...payload.executables[0], logicalModule: i + ".mjs" }));
  validatePwaBundlePayload(payload);
  const { statistics } = await buildPwaBundle({ ...options, payload });
  assert.equal(statistics.contentCount, 16385);
  assert.equal(statistics.executableCount, 1025);
  const { index } = await verifyPwaRelease(options.outputDir);
  assert.equal(index.content.at(-1).key, "k16384");
  assert.equal(index.executables.at(-1).logicalModule, "1024.mjs");
  const root = JSON.parse(await readFile(join(options.outputDir, "installation-index.json")));
  assert.ok(root.content.length > 1);
  await writeFile(join(options.outputDir, root.content.at(-1).path), "[]");
  await assert.rejects(readPwaRelease(options.outputDir), /index changed/);
});

async function verifyStreamAndAssets(t, parts) {
  const options = await setup(t);
  const file = join(options.outputDir, "..", "input");
  await writeFile(file, "file");
  async function* stream() {
    const part = new Uint8Array(1024 * 1024);
    for (let i = 0; i < parts; ++i) { part[0] = i; yield part; }
  }
  async function* entries() {
    yield { ...resource, stream: stream() };
    yield { ...resource, key: "file", file };
  }
  const product = await buildPwaBundle({ ...options, payload: { ...fixture(), content: entries() } });
  assert.equal(product.statistics.largestObjectBytes, parts * 1024 * 1024);
  const assets = Array.from({ length: 65 }, (_, i) => i + ".png");
  for (const path of assets) await writeFile(join(options.outputDir, path), "icon");
  await writeFile(join(options.outputDir, "info.custom"), "");
  const fileAsset = { path: "info.custom", mime: "text/plain" };
  await assert.rejects(finalizeOfflineRelease({ product, assets: [fileAsset, fileAsset], release: 1 }), /Duplicate/);
  await assert.rejects(finalizeOfflineRelease({ product, assets: [{ ...fileAsset, mime: "invalid" }], release: 1 }), /MIME/);
  await finalizeOfflineRelease({ product, assets: [...assets, fileAsset], release: 1 });
  const { required, index } = await verifyPwaRelease(options.outputDir);
  assert.equal(required.length, 70);
  assert.equal(required.find(file => file.path === "info.custom").mime, "text/plain");
  assert.equal(index.content[0].size, product.statistics.largestObjectBytes);
  assert.equal(index.content[1].size, 4);
}

test("one-shot streams, files and custom shell assets round-trip", t => verifyStreamAndAssets(t, 2));
test("[stability] one-shot streams, file-backed content and many shell assets need no capacity settings", t => verifyStreamAndAssets(t, 65));

test("failed input never replaces the previously published installation", async t => {
  const options = await setup(t);
  const first = await buildPwaBundle({ ...options, payload: fixture() });
  await assert.rejects(buildPwaBundle({ ...options, appId: "other", payload: fixture() }), /unrelated/);
  await buildPwaBundle({ ...options, payload: fixture() });
  async function* broken() {
    yield { ...resource, body: Buffer.from("ok") };
    throw Error("injected input failure");
  }
  await assert.rejects(buildPwaBundle({ ...options, payload: { ...fixture(), content: broken() } }), /input failure/);
  assert.equal((await verifyPwaRelease(options.outputDir)).launch.bundleId, first.bundleId);
});

test("build and verification reject unusable payloads without replacing a valid release", async t => {
  const options = await setup(t);
  const payload = fixture();
  const item = payload.executables[0];
  assert.throws(() => validatePwaBundlePayload({ ...payload, gameEntryText: "{}" }));
  assert.throws(() => validatePwaBundlePayload({ ...payload, executables: [{ ...item, logicalModule: "absent.mjs" }] }), /Missing/);
  assert.throws(() => validatePwaBundlePayload({ ...payload, content: [{ ...resource, mime: "a/b;bad", body: Buffer.of(1) }] }), /MIME/);
  const original = await buildPwaBundle({ ...options, payload });
  const malformed = [
    { executables: [{ ...item, source: 'import "./absent.mjs";' }] },
    { content: [{ ...resource, kind: "record", mime: "application/json", body: Buffer.from("{") }] },
    { content: [{ ...resource, kind: "group", mime: "application/x-ndjson", body: Buffer.from("{}\ninvalid\n") }] },
  ];
  for (const invalid of malformed) {
    await assert.rejects(buildPwaBundle({ ...options, payload: { ...payload, ...invalid } }));
    assert.equal((await verifyPwaRelease(options.outputDir)).launch.bundleId, original.bundleId);
  }
  await writeFile(join(options.outputDir, "service-worker.js"), "tampered");
  await assert.rejects(verifyPwaRelease(options.outputDir), /runtime changed/);
});

test("product identity is independent of filesystem and URL-safe product paths support Unicode", async t => {
  const options = await setup(t);
  const appId = "工作室/Project #42";
  const basePath = "/产品/试用 版/";
  const product = await buildPwaBundle({ ...options, appId, basePath, payload: fixture() });
  assert.equal(product.basePath, encodeURI(basePath));
  await writeFile(join(options.outputDir, "图 标.png"), "image");
  await finalizeOfflineRelease({ product, assets: ["图 标.png?v=蓝"], release: 1 });
  const result = await verifyPwaRelease(options.outputDir);
  assert.equal(result.appId, appId);
  assert.ok(result.required.some(file => file.path === encodeURI("图 标.png?v=蓝")));
  for (const value of ["/%2e%2e/", "/%2F/", "//bad/", "/a%5cb/"]) {
    await assert.rejects(buildPwaBundle({ ...options, appId, basePath: value, payload: fixture() }));
  }
});
