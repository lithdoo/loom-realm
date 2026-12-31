import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { chromium } from "playwright";
import { readPwaRelease } from "../scripts/build-bundle.mjs";
import { writeIndex } from "../scripts/build-packs.mjs";
import { pwaBundleId } from "../scripts/pwa-bundle-id.mjs";
import { packPath, wire } from "../src/offline-format.mjs";
import { build } from "./helpers/offline-product.mjs";
import { isolatedContext } from "./helpers/chromium.mjs";

function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}

async function site(t, { persistent = false } = {}) {
  const root = await mkdtemp(join(tmpdir(), "lr-download-"));
  let context;
  const requests = [];
  const host = { requests, root, files: [] };
  const server = createServer(async (req, res) => {
    const file = new URL(req.url, "http://localhost").pathname.slice("/game/".length) || "index.html";
    host.files.push(file);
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
  if (persistent) {
    host.restart = async () => {
      await context?.close();
      context = await chromium.launchPersistentContext(join(root, "profile"), { headless: true });
    };
    await host.restart();
  } else {
    context = await isolatedContext();
  }
  host.open = async (query = "", init) => {
    const page = await context.newPage();
    if (init) await page.addInitScript(init);
    page.on("requestfailed", req => t.diagnostic(req.url().split("/").at(-1) + " " + req.failure().errorText));
    page.on("console", m => { if (m.type() === "warning") t.diagnostic(m.text()); });
    await page.goto(origin + "/game/" + query);
    return page;
  };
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
  return (await readPwaRelease(host.product.outputDir)).index;
}

test("packs retry truncation and 503 from zero, serve ranges and share unchanged packs on update", async t => {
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
  const updated = await state(await host.open("?lr-update=1"), "confirmed");
  assert.notEqual(updated.installationId, old.installationId);
  const changed = (await index(host)).packs.filter(p => !first.packs.some(old => old.hash === p.hash));
  assert.equal(changed.length, 1);
  assert.deepEqual(host.requests.map(r => r.file), changed.map(p => packPath(p.hash)));
  assert.equal(await page.evaluate(async url => (await fetch(url)).status, url), 200);
});

test("interrupted staging survives restart, skips good packs and repairs same-size damage", { timeout: 30000 }, async t => {
  const host = await site(t, { persistent: true });
  host.product = await build(host.root, "game", 1, "resume", { large: true, serialized: true });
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
    const installs = await (await root.getDirectoryHandle("loomrealm-pwa-v3")).getDirectoryHandle("installations");
    const directory = (await installs.values().next()).value;
    const file = await (await directory.getDirectoryHandle("packs")).getFileHandle(name);
    const writer = await file.createWritable({ keepExistingData: true });
    const original = new Uint8Array(await (await file.getFile()).slice(0, 1).arrayBuffer());
    await writer.write(Uint8Array.of(original[0] ^ 1));
    await writer.close();
    window.dispatchEvent(new PageTransitionEvent("pagehide"));
  }, packs[0].hash + ".bin");
  await host.restart();
  host.requests.length = 0;
  host.respond = undefined;
  const resumed = await host.open("", () => { navigator.storage.estimate = async () => ({ usage: 1, quota: 2 }); });
  await state(resumed, "confirmed");
  assert.equal(await resumed.evaluate(() => window.loomrealmPwa.getState().progress.reusableBytes), packs[1].size);
  assert.deepEqual(await resumed.evaluate(() => window.loomrealmPwa.listDownloads()), []);
  assert.deepEqual(host.requests.map(r => r.file), [packPath(packs[0].hash), ...packs.slice(2).map(p => packPath(p.hash))]);
});

test("bad pack and insufficient quota never replace the confirmed installation", async t => {
  const host = await site(t);
  host.product = await build(host.root, "game", 1, "old");
  const old = await state(await host.open(), "confirmed");
  host.product = await build(host.root, "game", 2, "broken", { large: true });
  host.requests.length = 0;
  host.respond = (res, bytes) => { bytes[0] ^= 1; res.end(bytes); };
  assert.match((await state(await host.open("?lr-update=1"), "failed")).failure, /digest mismatch/);
  assert.equal(host.requests.length, 1);
  host.respond = undefined;
  const page = await host.open("?lr-update=1", () => {
    FileSystemWritableFileStream.prototype.write = async () => { throw new DOMException("quota exhausted", "QuotaExceededError"); };
  });
  assert.match((await state(page, "failed")).failure, /quota/i);
  assert.equal(host.requests.length, 2);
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
  const path = join(outputDir, "installation-launch.json");
  const launch = JSON.parse(await readFile(path));
  launch.index = await writeIndex(outputDir, data);
  launch.bundleId = pwaBundleId(generation, launch.index.sha256);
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

test("plain delivery reuses the verified installation without localStorage", async t => {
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
  const host = await site(t, { persistent: true });
  host.product = await build(host.root, "game", 1, "repair");
  const page = await host.open();
  const old = await state(page, "confirmed");
  const { executables } = await index(host);
  await page.evaluate(async name => {
    let dir = await navigator.storage.getDirectory();
    for (const key of ["loomrealm-pwa-v3", "installations"]) dir = await dir.getDirectoryHandle(key);
    dir = await (await dir.values().next()).value.getDirectoryHandle("packs");
    const writer = await (await dir.getFileHandle(name)).createWritable();
    await writer.close();
  }, executables[0].pack + ".bin");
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
  const update = await host.open("?lr-update=1");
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

test("cancelling a tab queued for the same bundle leaves the active writer's checkpoint intact",
  { timeout: 25000 }, async t => {
    const host = await site(t);
    host.product = await build(host.root, "game", 1, "old");
    const writer = await host.open();
    await state(writer, "confirmed");
    const waiter = await host.open();
    await state(waiter, "local");
    host.product = await build(host.root, "game", 2, "shared", { large: true });
    const { bundleId, statistics } = host.product;
    for (const tab of [writer, waiter]) await tab.evaluate(() => window.loomrealmPwa.checkForUpdate());
    host.requests.length = 0;
    const stalled = deferred();
    host.respond = (res, bytes) => {
      if (host.requests.length === 2) stalled.resolve(() => res.end(bytes));
      else res.end(bytes);
    };
    const start = page => page.evaluate(() => {
      window.finished = window.loomrealmPwa.downloadUpdate().then(() => "success", cause => cause.name);
    });
    await start(writer);
    const release = await stalled.promise;
    try {
      await start(waiter);
      await waiter.waitForFunction(async id => {
        const { held, pending } = await navigator.locks.query();
        return pending.some(lock => lock.name.endsWith(id) && held.some(owner =>
          owner.name === lock.name && owner.clientId !== lock.clientId));
      }, bundleId, { timeout: 5000 });
      assert.equal(await waiter.evaluate(() => window.loomrealmPwa.cancel()), true);
      assert.equal(await waiter.evaluate(() => window.finished), "AbortError");
      assert.equal(await waiter.evaluate(() => window.loomrealmPwa.getState().failure.code), "cancelled");
      assert.equal(await waiter.evaluate(id => window.loomrealmPwa.discardDownload(id), bundleId), false);
      assert.deepEqual(await writer.evaluate(() => window.loomrealmPwa.listDownloads()), [bundleId]);
      assert.equal(host.requests.length, 2);
    } finally {
      release();
    }
    assert.equal(await writer.evaluate(() => window.finished), "success");
    assert.equal(await writer.evaluate(() => window.loomrealmPwa.getState().update.status), "downloaded");
    assert.equal(host.requests.length, statistics.packCount);
    assert.deepEqual(await writer.evaluate(() => window.loomrealmPwa.listDownloads()), []);
  });

test("plain updates keep live installations and retire unreferenced packs after the last client exits", async t => {
  const host = await site(t);
  async function open() {
    const page = await host.open();
    await page.waitForSelector("#screen", { state: "attached", timeout: 10000 });
    return { page, id: await page.evaluate(() => window.__loomrealmPwa.installationId) };
  }
  host.product = await build(host.root, "game", 0, "first");
  const first = await open();
  const firstPacks = (await index(host)).packs;
  host.product = await build(host.root, "game", 0, "next");
  const previous = (await index(host)).packs;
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
  const obsolete = firstPacks.find(p => !previous.some(q => q.hash === p.hash));
  await current.page.waitForFunction(async name => {
    const root = await navigator.storage.getDirectory();
    const installs = await (await root.getDirectoryHandle("loomrealm-pwa-v3")).getDirectoryHandle("installations");
    const packs = await (await installs.values().next()).value.getDirectoryHandle("packs");
    try { await packs.getFileHandle(name); return false; }
    catch (error) { return error.name === "NotFoundError"; }
  }, obsolete.hash + ".bin", { timeout: 6000 });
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
  const oldWindow = await host.open("?lr-update=1");
  const release = await stalled.promise;
  host.product = replacement;
  const latest = await host.open("?lr-update=1");
  release();
  assert.match((await state(oldWindow, "failed")).failure, /Superseded/);
  await state(latest, "confirmed");
  assert.equal(host.requests.filter(r => packs.some(p => packPath(p.hash) === r.file)).length, 1);
});

async function verifySharedPacks(t, sharedObjects) {
  const host = await site(t);
  host.product = await build(host.root, "game", 1, "scale", { sharedObjects });
  const payloadBytes = sharedObjects * 4 * 1024 ** 2;
  assert.ok(host.product.statistics.logicalBytes > payloadBytes);
  assert.ok(host.product.statistics.packBytes < 5 * 1024 ** 2);
  const page = await host.open();
  const { installationId } = await state(page, "confirmed");
  const progress = await page.evaluate(() => window.loomrealmPwa.getState().progress);
  assert.ok(progress.logicalBytes > payloadBytes);
  assert.equal(await page.locator("#screen").evaluate(node => node.dataset.large.length), 1200000);
  assert.equal(progress.verifiedBytes, host.product.statistics.packBytes);
  assert.equal(host.requests.length, host.product.statistics.packCount);
  const path = "/game/_lr/v1/games/" + installationId + "/databases/Demo/$db/resources/resource.Shared/" + (sharedObjects - 1) + ".bin";
  assert.deepEqual(await page.evaluate(async path => {
    const response = await fetch(path);
    const bytes = new Uint8Array(await response.arrayBuffer());
    return [response.status, bytes.length, bytes.at(-1)];
  }, path), [200, 4 * 1024 ** 2, 7]);
}

test("shared objects reuse a verified pack and boot a long module with 41 scripts", t => verifySharedPacks(t, 2));

test("[stability] more than 1 GiB of logical content shares verified packs and boots a long module with 41 scripts",
  t => verifySharedPacks(t, 257));

test("a different plain launch leaves a partial transfer available for explicit removal", { timeout: 30000 }, async t => {
  const host = await site(t, { persistent: true });
  host.product = await build(host.root, "game", 0, "first", { large: true });
  const partial = host.product.bundleId;
  const paused = deferred();
  host.respond = (res, bytes) => {
    if (host.requests.length === 2) return paused.resolve();
    res.end(bytes);
  };
  const page = await host.open();
  await paused.promise;
  await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent("pagehide")));
  await host.restart();
  host.respond = undefined;
  host.product = await build(host.root, "game", 0, "second");
  const current = await host.open();
  await current.waitForSelector("#screen", { state: "attached" });
  assert.deepEqual(await current.evaluate(() => window.loomrealmPwa.listDownloads()), [partial]);
  await current.evaluate(id => window.loomrealmPwa.discardDownload(id), partial);
  assert.deepEqual(await current.evaluate(() => window.loomrealmPwa.listDownloads()), []);
  await current.reload();
  await current.waitForSelector("#screen", { state: "attached" });
});

test("update consent is bound to the offered release and a failed trial can be retried explicitly", async t => {
  const host = await site(t);
  host.product = await build(host.root, "game", 1, "stable");
  const a = await host.open();
  await state(a, "confirmed");
  host.product = await build(host.root, "game", 2, "old-offer");
  host.files.length = 0;
  const b = await host.open();
  await state(b, "local");
  assert.ok(!host.files.includes("installation-launch.json"), "local navigation does not contact the update server");
  await a.evaluate(() => window.loomrealmPwa.checkForUpdate());
  host.product = await build(host.root, "game", 3, "current-offer");
  await b.evaluate(() => window.loomrealmPwa.checkForUpdate());
  host.files.length = 0;
  assert.equal(await a.evaluate(async () => {
    const api = window.loomrealmPwa;
    try { await api.downloadUpdate(); } catch { return api.getState().failure.code; }
  }), "superseded");
  assert.ok(!host.files.includes("index.html"), "an obsolete click cannot stage a different release");
  await b.evaluate(() => window.loomrealmPwa.downloadUpdate());
  await b.evaluate(async () => {
    const key = (await caches.keys()).find(name => name.includes("/3/"));
    await caches.delete(key);
    await window.loomrealmPwa.checkForUpdate();
  });
  assert.equal(await b.evaluate(() => window.loomrealmPwa.getState().update.status), "available");
  await b.evaluate(() => window.loomrealmPwa.downloadUpdate());
  // Let the real activation navigation begin, then interrupt its Worker bootstrap.
  await b.addInitScript(() => {
    window.addEventListener("loomrealm-pwa-ready", () => { window.Worker = class { constructor() { throw Error("trial interrupted"); } }; });
  });
  await b.evaluate(() => window.loomrealmPwa.activateUpdate());
  await state(b, "failed");
  await state(await host.open(), "local");
  const retry = await host.open("?lr-trial=1");
  await state(retry, "confirmed");
  assert.equal(await retry.locator("#screen").getAttribute("data-title"), "current-offer");
});

test("the same payload can move from interrupted plain delivery to a sealed product", { timeout: 30000 }, async t => {
  const host = await site(t, { persistent: true });
  host.product = await build(host.root, "game", 0, "same", { large: true, serialized: true });
  const bundle = host.product.bundleId;
  const paused = deferred();
  host.respond = (res, bytes) => {
    if (host.requests.length === 2) return paused.resolve();
    res.end(bytes);
  };
  const page = await host.open();
  await paused.promise;
  await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent("pagehide")));
  await host.restart();
  host.respond = undefined;
  host.product = await build(host.root, "game", 1, "same", { large: true });
  assert.equal(host.product.bundleId, bundle);
  const installed = await host.open();
  await state(installed, "confirmed");
  assert.deepEqual(await installed.evaluate(() => window.loomrealmPwa.listDownloads()), []);
});
