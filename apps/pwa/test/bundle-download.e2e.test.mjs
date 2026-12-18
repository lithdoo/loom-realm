import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { gzipSync } from "node:zlib";
import { chromium } from "playwright";
import { bundlePath, partsIndex, partPath, partSize } from "../src/offline-format.mjs";
import { build } from "./helpers/offline-product.mjs";

async function site(t) {
  const root = await mkdtemp(join(tmpdir(), "lr-download-"));
  let context;
  const requests = [];
  const host = { requests, root };
  const server = createServer(async (req, res) => {
    const file = new URL(req.url, "http://localhost").pathname.split("/").at(-1) || "index.html";
    try {
      const transfer = file === bundlePath || file.endsWith(".bin");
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

async function blocks(page, damage = false) {
  return page.evaluate(async damage => {
    const result = req => new Promise((resolve, reject) => {
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    const db = await result(indexedDB.open("loomrealm-pwa-downloads-v1"));
    const tx = db.transaction("blocks", "readwrite");
    const store = tx.objectStore("blocks");
    const keys = await result(store.getAllKeys());
    if (damage) {
      const key = ["/game/", 0];
      const first = await result(store.get(key));
      first.bytes[0] ^= 1;
      await result(store.put(first, key));
    }
    await new Promise((resolve, reject) => { tx.oncomplete = resolve; tx.onabort = () => reject(tx.error); });
    db.close();
    return keys.map(key => key[1]);
  }, damage);
}

test("a socket cut resumes at a durable boundary, retries 503 and rejects a false range", async t => {
  const host = await site(t);
  host.product = await build(host.root, "game", 1, "range", { large: true });
  const { requests } = host;
  host.respond = (res, bytes) => {
    if (requests.length === 1) return cut(res, bytes, partSize + 65536);
    if (requests.length === 2) return res.writeHead(503).end();
    const range = "bytes " + partSize + "-" + (bytes.length - 1) + "/" + bytes.length;
    res.writeHead(206, { "Content-Range": range }).end(bytes.subarray(partSize));
  };
  const first = await host.open();
  const installed = await state(first, "confirmed");
  const offset = "bytes=" + partSize + "-";
  assert.deepEqual(requests.map(r => r.range), [undefined, offset, offset]);
  assert.ok(requests[1].time - requests[0].time >= 300 && requests[2].time - requests[1].time >= 590);
  assert.deepEqual(await blocks(first), []);

  host.product = await build(host.root, "game", 2, "bad-range", { large: true });
  host.respond = (res, bytes) => {
    if (requests.length === 4) return cut(res, bytes, partSize + 65536);
    res.writeHead(206, { "Content-Range": "bytes 0-1/2" }).end("xx");
  };
  const bad = await host.open();
  assert.match((await state(bad, "failed")).failure, /range/);
  assert.equal(requests.length, 5);
  assert.equal((await state(await host.open("?lr-local=1"), "local")).installationId, installed.installationId);
  await host.restart();
  // A server ignoring Range can return a compressed 200. Never append it.
  host.respond = (res, bytes) => res.writeHead(200, { "Content-Encoding": "gzip" }).end(gzipSync(bytes));
  await state(await host.open(), "confirmed");
  assert.deepEqual(requests.slice(3, 6).map(r => r.range), [undefined, offset, offset]);
  // Chromium can reject gzip on a request carrying Range before exposing headers.
  if (requests.length > 6) assert.deepEqual(requests.slice(6).map(r => r.range), [undefined]);
});

test("parts-only update survives exit, repairs one damaged block and hands off one v2 installation", { timeout: 90000 }, async t => {
  const host = await site(t);
  host.product = await build(host.root, "game", 1, "old");
  const original = await state(await host.open(), "confirmed");
  host.product = await build(host.root, "game", 2, "new", { large: true, bundleParts: true, newRuntime: true });
  const dir = host.product.outputDir;
  assert.ok(!(await readdir(dir)).includes(bundlePath));
  const files = JSON.parse(await readFile(join(dir, partsIndex), "utf8")).hashes.map(partPath);
  assert.equal(files.length, 3);
  const { requests } = host;
  requests.length = 0;
  let hanging;
  const started = new Promise(resolve => { hanging = resolve; });
  host.respond = (res, bytes, file) => {
    if (file === files[2]) {
      res.writeHead(200, { "Content-Length": bytes.length });
      res.write(bytes.subarray(0, 65536));
      hanging();
    } else res.writeHead(200, { "Content-Encoding": "gzip" }).end(gzipSync(bytes));
  };
  async function upgrade() {
    const page = await host.open();
    assert.equal((await state(page, "local")).installationId, original.installationId);
    await page.locator("button").click({ timeout: 10000 });
    return page;
  }
  const interrupted = await upgrade();
  await Promise.race([started, interrupted.getByText("重试更新").waitFor({ timeout: 20000 }).then(() => {
    assert.fail(JSON.stringify(requests));
  })]);
  assert.deepEqual(await blocks(interrupted, true), [-1, 0, 1]);
  await host.restart();
  // First block is damaged locally, second is intact. A corrupt HTTP
  // response must stop immediately without advancing the release pointer.
  host.respond = (res, bytes) => { bytes[0] ^= 1; res.end(bytes); };
  const resumed = await upgrade();
  const button = resumed.locator("button");
  await resumed.getByText("重试更新").waitFor({ timeout: 10000 });
  assert.deepEqual(requests.map(r => r.file), [...files, files[0]]);
  let cuts = 0;
  host.respond = (res, bytes, file) => {
    if (file === files[2] && !cuts++) return cut(res, bytes, 65536);
    res.end(bytes);
  };
  await button.click();
  await resumed.getByText(/更新已下载/).waitFor({ timeout: 15000 });
  assert.deepEqual(requests.map(r => r.file), [...files, files[0], files[0], files[2], files[2]]);
  assert.deepEqual(await blocks(resumed), []);
  const prepared = await resumed.evaluate(async () => {
    const db = await new Promise(resolve => {
      const req = indexedDB.open("loomrealm-pwa-offline-v1");
      req.onsuccess = () => resolve(req.result);
    });
    const row = await new Promise(resolve => {
      const req = db.transaction("scopes").objectStore("scopes").get("/game/");
      req.onsuccess = () => resolve(req.result);
    });
    db.close();
    return [row.good.installation.installationId, row.permitted.installation.installationId, row.installationStore];
  });
  assert.equal(prepared[0], original.installationId);
  assert.notEqual(prepared[1], prepared[0]);
  assert.equal(prepared[2], "loomrealm-pwa-installations-v2");
  await host.restart();
  const updated = await state(await host.open(), "confirmed");
  assert.equal(updated.installationId, prepared[1]);
  assert.equal(updated.serviceWorkerGeneration, host.product.generation);
  assert.equal(requests.length, 7);
});

test("cancellation, permanent failures, release isolation and checkpoint quota preserve the confirmed game", { timeout: 90000 }, async t => {
  const host = await site(t);
  host.product = await build(host.root, "game", 1, "initial");
  const initial = await host.open();
  const installed = await state(initial, "confirmed");
  assert.deepEqual(await blocks(initial), []);
  host.product = await build(host.root, "game", 2, "interrupted", { large: true });
  const { requests } = host;
  requests.length = 0;
  const started = new Promise(resolve => {
    host.respond = (res, bytes) => {
      res.writeHead(200, { "Content-Length": bytes.length }).write(bytes.subarray(0, partSize + 65536));
      resolve();
    };
  });
  const interrupted = await host.open();
  await started;
  await interrupted.waitForFunction(async () => {
    if (!(await indexedDB.databases()).some(db => db.name === "loomrealm-pwa-downloads-v1")) return false;
    return new Promise(resolve => {
      const req = indexedDB.open("loomrealm-pwa-downloads-v1");
      req.onsuccess = () => {
        const db = req.result;
        const count = db.transaction("blocks").objectStore("blocks").count(["/game/", 0]);
        count.onsuccess = () => resolve(count.result === 1);
        db.close();
      };
    });
  }, null, { timeout: 12000 });
  await interrupted.evaluate(() => window.dispatchEvent(new PageTransitionEvent("pagehide")));
  await interrupted.waitForTimeout(800);
  assert.equal(requests.length, 1);
  assert.deepEqual(await blocks(interrupted), [-1, 0]);

  host.product = await build(host.root, "game", 3, "replacement", { large: true });
  host.respond = res => res.writeHead(404).end();
  const missing = await host.open();
  assert.match((await state(missing, "failed")).failure, /404/);
  assert.deepEqual(requests.map(r => r.range), [undefined, undefined]);
  assert.deepEqual(await blocks(missing), [-1]);
  host.respond = (res, bytes) => { bytes[0] ^= 1; res.end(bytes); };
  const corrupt = await host.open();
  assert.match((await state(corrupt, "failed")).failure, /digest mismatch/);
  assert.equal(requests.length, 3);
  assert.deepEqual(await blocks(corrupt), []);
  assert.equal((await state(await host.open("?lr-local=1"), "local")).installationId, installed.installationId);

  await corrupt.context().addInitScript(() => {
    const put = IDBObjectStore.prototype.put;
    IDBObjectStore.prototype.put = function(value, ...args) {
      if (this.name === "blocks" && value.bytes) {
        window.hitQuota = true;
        throw new DOMException("test", "QuotaExceededError");
      }
      return put.call(this, value, ...args);
    };
  });
  host.respond = undefined;
  const fallback = await host.open();
  await state(fallback, "confirmed");
  assert.equal(await fallback.evaluate(() => window.hitQuota), true);
  assert.equal(requests.length, 4);
  assert.deepEqual(await blocks(fallback), []);
});

test("a complete transfer survives exit during staging without a second bundle GET", { timeout: 60000 }, async t => {
  const host = await site(t);
  host.product = await build(host.root, "game", 1, "staging", { large: true });
  const { requests } = host;
  host.respond = (res, bytes) => {
    // A clean EOF can be short even when there is no transport exception.
    if (requests.length === 1) return res.end(bytes.subarray(0, partSize + 42));
    if (requests.length === 2) return res.writeHead(416).end();
    res.end(bytes);
  };
  const page = await host.open("", () => {
    FileSystemFileHandle.prototype.createWritable = () => {
      window.pausedAtObjectWrite = true;
      return new Promise(() => {});
    };
  });
  await page.waitForFunction(() => window.pausedAtObjectWrite, null, { timeout: 18000 });
  assert.deepEqual(await blocks(page), [-1, 0, 1, 2]);
  assert.deepEqual(requests.map(r => r.range), [undefined, "bytes=" + partSize + "-", undefined]);
  await host.restart();
  host.respond = res => res.writeHead(404).end();
  const resumed = await host.open();
  await state(resumed, "confirmed");
  assert.equal(requests.length, 3);
  assert.deepEqual(await blocks(resumed), []);
});
