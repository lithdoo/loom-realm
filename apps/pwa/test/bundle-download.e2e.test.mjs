import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { chromium } from "playwright";
import { createHash } from "node:crypto";
import { pwaBundleId } from "../scripts/pwa-bundle-id.mjs";
import { indexPath, packPath, wire } from "../src/offline-format.mjs";
import { build } from "./helpers/offline-product.mjs";

function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}

async function site(t) {
  const root = await mkdtemp(join(tmpdir(), "lr-download-"));
  let context;
  const requests = [];
  const host = { requests, root };
  const server = createServer(async (req, res) => {
    const file = new URL(req.url, "http://localhost").pathname.slice("/game/".length) || "index.html";
    try {
      const transfer = file.endsWith(".bin");
      if (transfer) requests.push({ file, range: req.headers.range, time: Date.now() });
      const bytes = await readFile(join(host.product.outputDir, file));
      res.setHeader("Content-Type", file.endsWith(".bin") ? "application/octet-stream" :
        file.endsWith(".json") ? "application/json" : file.endsWith(".js") ? "text/javascript" :
        file.endsWith(".png") ? "image/png" : "text/html");
      res.setHeader("Cache-Control", "no-cache");
      if (transfer && host.respond) return host.respond(res, bytes, file);
      res.end(bytes);
    } catch (cause) {
      if (cause.code !== "ENOENT") throw cause;
      res.writeHead(404).end();
    }
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const origin = "http://127.0.0.1:" + server.address().port;
  t.after(async () => {
    await context?.close();
    server.closeAllConnections();
    server.close();
    await rm(root, { recursive: true, force: true, maxRetries: 5 });
  });
  host.restart = async () => {
    await context?.close();
    context = await chromium.launchPersistentContext(join(root, "profile"), { headless: true });
  };
  host.open = async (query = "", init) => {
    const page = await context.newPage();
    if (init) await page.addInitScript(init);
    page.on("requestfailed", req => t.diagnostic(req.url().split("/").at(-1) + " " + req.failure().errorText));
    page.on("console", m => { if (m.type() === "warning") t.diagnostic(m.text()); });
    await page.goto(origin + "/game/" + query);
    return page;
  };
  await host.restart();
  return host;
}

async function state(page, expected) {
  await page.waitForFunction(expected => {
    const data = document.documentElement.dataset;
    return data.loomrealmProduct === "failed" || data.loomrealmOffline === expected && document.querySelector("#screen");
  }, expected, { timeout: 15000 });
  const data = await page.evaluate(() => ({ ...document.documentElement.dataset, ...window.__loomrealmPwa }));
  assert.equal(data.loomrealmProduct === "failed" ? "failed" : data.loomrealmOffline, expected, data.failure);
  return data;
}

function cut(res, bytes, length) {
  res.writeHead(200, { "Content-Length": bytes.length });
  res.write(bytes.subarray(0, length), () => setTimeout(() => res.destroy(), 100));
}


async function index(host) {
  return JSON.parse(await readFile(join(host.product.outputDir, indexPath)));
}

test("packs retry truncation and 503 from zero, serve ranges and copy unchanged packs on update", async t => {
  const host = await site(t);
  host.product = await build(host.root, "game", 1, "old", { large: true });
  const first = await index(host);
  host.respond = (res, bytes) => {
    if (host.requests.length === 1) return cut(res, bytes, 100000);
    if (host.requests.length === 2) return res.writeHead(503).end();
    res.end(bytes);
  };
  const page = await host.open();
  const old = await state(page, "confirmed");
  assert.equal(host.requests.length, first.packs.length + 2);
  assert.ok(host.requests.every(r => !r.range));
  const url = "/game/_lr/v1/games/" + old.installationId + "/databases/Demo/$db/resources/resource.Presentation/2.bin";
  assert.deepEqual(await page.evaluate(async url => {
    const response = await fetch(url);
    const bytes = new Uint8Array(await response.arrayBuffer());
    return [response.status, bytes.length, bytes[0], bytes.at(-1)];
  }, url), [200, 1048576, 3, 3]);
  host.product = await build(host.root, "game", 2, "next", { large: true });
  host.requests.length = 0;
  host.respond = undefined;
  const updated = await state(await host.open(), "confirmed");
  assert.notEqual(updated.installationId, old.installationId);
  const changed = (await index(host)).packs.filter(p => !first.packs.some(old => old.hash === p.hash));
  assert.equal(changed.length, 1);
  assert.deepEqual(host.requests.map(r => r.file), changed.map(p => packPath(p.hash)));
  assert.equal(await page.evaluate(async url => (await fetch(url)).status, url), 200);
});

test("interrupted staging survives restart, skips good packs and repairs same-size damage", { timeout: 30000 }, async t => {
  const host = await site(t);
  host.product = await build(host.root, "game", 1, "resume", { large: true });
  const { packs } = await index(host);
  const paused = deferred();
  host.respond = (res, bytes) => {
    if (host.requests.length === 3) return paused.resolve();
    res.end(bytes);
  };
  const page = await host.open();
  await paused.promise;
  await page.evaluate(async name => {
    const root = await navigator.storage.getDirectory();
    const installs = await (await root.getDirectoryHandle("loomrealm-pwa-v2")).getDirectoryHandle("installations");
    const directory = (await installs.values().next()).value;
    const file = await (await directory.getDirectoryHandle("packs")).getFileHandle(name);
    const writer = await file.createWritable({ keepExistingData: true });
    await writer.write(new Uint8Array([99]));
    await writer.close();
    window.dispatchEvent(new PageTransitionEvent("pagehide"));
  }, packs[0].hash + ".bin");
  await host.restart();
  const low = await host.open("", () => {
    navigator.storage.estimate = async () => ({ usage: 1, quota: 2 });
  });
  assert.match((await state(low, "failed")).failure, /quota/i);
  host.requests.length = 0;
  host.respond = undefined;
  await state(await host.open(), "confirmed");
  assert.deepEqual(host.requests.map(r => r.file), [packPath(packs[0].hash), ...packs.slice(2).map(p => packPath(p.hash))]);
});

test("bad pack and insufficient quota never replace the confirmed installation", async t => {
  const host = await site(t);
  host.product = await build(host.root, "game", 1, "old");
  const old = await state(await host.open(), "confirmed");
  host.product = await build(host.root, "game", 2, "broken", { large: true });
  host.requests.length = 0;
  host.respond = (res, bytes) => { bytes[0] ^= 1; res.end(bytes); };
  assert.match((await state(await host.open(), "failed")).failure, /digest mismatch/);
  assert.equal(host.requests.length, 1);
  host.respond = undefined;
  const page = await host.open("", () => {
    navigator.storage.estimate = async () => ({ usage: 1, quota: 2 });
  });
  assert.match((await state(page, "failed")).failure, /quota/i);
  assert.equal(host.requests.length, 1);
  assert.equal((await state(await host.open("?lr-local=1"), "local")).installationId, old.installationId);
});

test("standalone large resources stream to OPFS without whole-object reads", async t => {
  const host = await site(t);
  host.product = await build(host.root, "game", 1, "oversized", { oversized: true });
  const { content, packs } = await index(host);
  const ref = content.find(entry => entry.key === "large.bin");
  assert.equal(ref.offset, 0);
  assert.equal(packs.find(p => p.hash === ref.pack).size, ref.size);
  const page = await host.open("", () => {
    const read = Blob.prototype.arrayBuffer;
    Blob.prototype.arrayBuffer = function() {
      if (this.size > 4 * 1024 * 1024) throw Error("Unbounded read");
      return read.call(this);
    };
  });
  await state(page, "confirmed");
  assert.equal(host.requests.length, packs.length);
});

async function replaceIndex(host, change) {
  const { outputDir, generation } = host.product;
  const data = await index(host);
  change(data);
  const bytes = Buffer.from(wire(data));
  const path = join(outputDir, "installation-launch.json");
  const launch = JSON.parse(await readFile(path));
  launch.presentation = data.presentation;
  launch.index.sha256 = createHash("sha256").update(bytes).digest("hex");
  launch.index.bytes = bytes.length;
  launch.bundleId = pwaBundleId(generation, launch.index.sha256);
  await writeFile(join(outputDir, indexPath), bytes);
  await writeFile(path, wire(launch));
}

test("correctly hashed indexes with invalid ranges or missing presentation resources fail before Pack GET", async t => {
  const host = await site(t);
  host.product = await build(host.root, "game", 0, "invalid");
  await replaceIndex(host, data => { data.content[0].offset = 1; });
  assert.match((await state(await host.open(), "failed")).failure, /range/);
  await replaceIndex(host, data => {
    data.content[0].offset = 0;
    data.presentation.scripts[0].key = "missing.js";
  });
  assert.match((await state(await host.open(), "failed")).failure, /presentation resource/);
  assert.equal(host.requests.length, 0);
});

test("plain V2 delivery reuses the verified installation without localStorage", async t => {
  const host = await site(t);
  host.product = await build(host.root, "game", 0, "plain");
  const page = await host.open();
  await page.waitForSelector("#screen", { state: "attached", timeout: 10000 });
  const id = await page.evaluate(() => { localStorage.clear(); return window.__loomrealmPwa.installationId; });
  host.requests.length = 0;
  const second = await host.open();
  await second.waitForSelector("#screen", { state: "attached", timeout: 10000 });
  assert.equal(await second.evaluate(() => window.__loomrealmPwa.installationId), id);
  assert.equal(host.requests.length, 0);
});

// Break a published startup Pack. A short file is permanent corruption,
// while an operational OPFS error must not invalidate a healthy installation.
test("a truncated startup pack is repaired on the next online launch", async t => {
  const host = await site(t);
  host.product = await build(host.root, "game", 1, "repair");
  const page = await host.open();
  const old = await state(page, "confirmed");
  const { executables } = await index(host);
  await page.evaluate(async ([id, name]) => {
    let dir = await navigator.storage.getDirectory();
    for (const key of ["loomrealm-pwa-v2", "installations", id, "packs"]) dir = await dir.getDirectoryHandle(key);
    const writer = await (await dir.getFileHandle(name)).createWritable();
    await writer.close();
  }, [old.installationId, executables[0].pack + ".bin"]);
  await host.restart();
  const repaired = await state(await host.open(), "confirmed");
  assert.notEqual(repaired.installationId, old.installationId);
});

test("a running update cannot block local launch behind installation GC", { timeout: 25000 }, async t => {
  const host = await site(t);
  host.product = await build(host.root, "game", 1, "old");
  const old = await state(await host.open(), "confirmed");
  host.product = await build(host.root, "game", 2, "next", { large: true });
  const stalled = deferred();
  host.respond = (res, bytes) => {
    host.respond = undefined;
    stalled.resolve(() => res.end(bytes));
  };
  const update = await host.open();
  const release = await stalled.promise;
  try {
    const local = await host.open("?lr-local=1");
    await local.waitForSelector("#screen", { state: "attached", timeout: 4000 });
    assert.equal((await state(local, "local")).installationId, old.installationId);
  } finally {
    release();
  }
  await state(update, "confirmed");
});

test("plain updates keep live installations and retire the old root after the last client exits", async t => {
  const host = await site(t);
  async function open() {
    const page = await host.open();
    await page.waitForSelector("#screen", { state: "attached", timeout: 10000 });
    return { page, id: await page.evaluate(() => window.__loomrealmPwa.installationId) };
  }
  host.product = await build(host.root, "game", 0, "first");
  const first = await open();
  host.product = await build(host.root, "game", 0, "next");
  const next = await open();
  assert.notEqual(first.id, next.id);
  const manifest = "/game/_lr/v1/games/" + first.id + "/manifest";
  assert.equal(await first.page.evaluate(async url => (await fetch(url)).status, manifest), 200);
  await first.page.close();
  // Advance past the document binding grace period without real-time sleeps.
  await next.page.context().serviceWorkers()[0].evaluate(() => {
    const now = Date.now;
    Date.now = () => now() + 120000;
  });
  const current = await open();
  assert.equal(current.id, next.id);
  await current.page.waitForFunction(async id => {
    const root = await navigator.storage.getDirectory();
    const installs = await (await root.getDirectoryHandle("loomrealm-pwa-v2")).getDirectoryHandle("installations");
    try { await installs.getDirectoryHandle(id); return false; }
    catch (error) { return error.name === "NotFoundError"; }
  }, first.id, { timeout: 6000 });
  assert.equal(await current.page.evaluate(async url => (await fetch(url)).status, manifest), 404);
});

test("an update superseded during a pack stops before its next request", { timeout: 25000 }, async t => {
  const host = await site(t);
  host.product = await build(host.root, "game", 1, "old");
  await state(await host.open(), "confirmed");
  host.product = await build(host.root, "game", 2, "superseded", { large: true });
  const { packs } = await index(host);
  const replacement = await build(host.root, "game", 3, "latest");
  const stalled = deferred();
  host.respond = (res, bytes) => {
    host.respond = undefined;
    stalled.resolve(() => res.end(bytes));
  };
  host.requests.length = 0;
  const oldWindow = await host.open();
  const release = await stalled.promise;
  host.product = replacement;
  const latest = await host.open();
  release();
  assert.match((await state(oldWindow, "failed")).failure, /Superseded/);
  await state(latest, "confirmed");
  assert.equal(host.requests.filter(r => packs.some(p => packPath(p.hash) === r.file)).length, 1);
});
