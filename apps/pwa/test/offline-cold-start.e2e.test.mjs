import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { chromium } from "playwright";
import { parseLaunch } from "../src/offline-format.mjs";
import { build } from "./helpers/offline-product.mjs";

test("production bundle pins one launch, confirms a projection and cold-starts after Chromium exits", { timeout: 120000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), "lr-cold-"));
  const profile = join(root, "profile");
  const requests = [], attempts = [];
  const products = {};
  let context, failure, rejectBundle = false;
  const server = createServer(async (req, res) => {
    const [, id, ...paths] = new URL(req.url, "http://localhost").pathname.split("/");
    const file = paths.join('/');
    requests.push(req.url);
    if (file === "installation-index.json" && rejectBundle) return res.writeHead(503).end();
    if (file === "installation-launch.json" && failure) return failure(res);
    try {
      const data = await readFile(join(products[id].outputDir, file || "index.html"));
      res.writeHead(200, { "Cache-Control": "no-cache", "Content-Type": file?.endsWith(".js") ? "text/javascript" :
        file?.endsWith(".json") ? "application/json" : file.endsWith(".bin") ? "application/octet-stream" : file?.endsWith(".png") ? "image/png" : "text/html" });
      res.end(data);
    } catch { res.writeHead(404).end(); }
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  const origin = "http://127.0.0.1:" + port;
  async function disconnect() {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
  t.after(async () => {
    await context?.close();
    server.closeAllConnections();
    server.close();
    await rm(root, { recursive: true, force: true, maxRetries: 4 });
  });
  async function start(offline = false) {
    context = await chromium.launchPersistentContext(profile, { headless: true, offline });
    context.on("request", req => attempts.push(req.url()));
  }
  const count = path => requests.filter(req => req.endsWith(path)).length;
  async function open(path, mode, shell, title) {
    const page = await context.newPage();
    const errors = [];
    page.on("console", msg => { if (["error", "warning"].includes(msg.type())) errors.push(msg.text()); });
    page.on("pageerror", error => errors.push(error.message));
    await page.goto(origin + path, { waitUntil: "domcontentloaded" });
    try {
      await page.waitForFunction(mode => {
        const data = document.documentElement.dataset;
        return data.loomrealmProduct === "failed" || document.querySelector("#screen") &&
          (mode === "plain" || data.loomrealmOffline === mode);
      }, mode, { timeout: 10000 });
      const state = await page.evaluate(() => window.__loomrealmPwa);
      if (mode === "failed") {
        assert.ok(!state?.sessionEpoch);
        return { page };
      }
      assert.equal(state?.failure, null);
      assert.equal(await page.locator("#screen").getAttribute("data-title"), title);
      if (shell) assert.equal(await page.locator("body").getAttribute("data-shell"), String(shell));
      return { page, ...state };
    } catch (error) {
      console.error(path, await page.evaluate(() => [document.documentElement.outerHTML.slice(0, 500), JSON.stringify(window.__loomrealmPwa)]), errors, requests.slice(-20));
      throw error;
    }
  }
  products.a = await build(root, "a", 1, "one");
  products.b = await build(root, "b", 0, "plain");
  await start();
  const plain = await open("/b/", "plain", 0, "plain");
  assert.equal(count("installation-launch.json"), 1);
  const first = await open("/a/", "confirmed", 1, "one");
  assert.equal(count("installation-launch.json"), 2);
  assert.equal(count("installation-index.json"), 2);
  assert.notEqual(plain.installationId, first.installationId);
  await first.page.evaluate(() => localStorage.clear());
  const second = await open("/a/index.html", "confirmed", 1, "one");
  const cross = await plain.page.evaluate(async id => (await fetch("./_lr/internal/executables/" + id + "/demo.mjs")).status, first.installationId);
  assert.equal(cross, 404);
  assert.equal(await plain.page.evaluate(async id =>
    (await fetch("./_lr/v1/games/" + id + "/manifest")).status, first.installationId), 404);
  assert.equal(second.installationId, first.installationId);
  assert.equal(count("installation-launch.json"), 3);
  assert.equal(count("installation-index.json"), 2);
  failure = res => res.writeHead(503).end();
  await open("/a/", "failed");
  assert.equal(count("installation-launch.json"), 4);
  failure = res => res.writeHead(200, { "Content-Type": "application/json" }).end("{}");
  await open("/a/", "failed");
  failure = res => res.writeHead(200, { "Content-Type": "application/json" }).flushHeaders();
  await open("/a/", "local", 1, "one");
  failure = res => res.destroy();
  assert.equal((await open("/a/", "local", 1, "one")).installationId, first.installationId);
  failure = undefined;
  const cdp = await context.newCDPSession(first.page);
  await cdp.send("Network.clearBrowserCache");
  await cdp.send("ServiceWorker.enable");
  await cdp.send("ServiceWorker.stopAllWorkers");
  await context.close();
  attempts.length = 0;
  await disconnect();
  await start(true);
  const cold = await open("/a/", "local", 1, "one");
  assert.equal(cold.installationId, first.installationId);
  assert.notEqual(cold.sessionEpoch, first.sessionEpoch);
  assert.equal(await cold.page.evaluate(async () => (await fetch("./icon.png?v=123")).text()), "fixture");
  assert.equal(await cold.page.evaluate(async () => (await fetch("./manifest.json")).text()), "{}");
  assert.equal(attempts.some(url => url.endsWith("installation-index.json")), false);
  await new Promise(resolve => server.listen(port, "127.0.0.1", resolve));
  await context.setOffline(false);
  products.a = await build(root, "a", 2, "one");
  const shell = await open("/a/", "confirmed", 2, "one");
  assert.equal(shell.installationId, first.installationId);
  assert.equal(count("installation-index.json"), 2);
  products.a = await build(root, "a", 3, "two");
  rejectBundle = true;
  await open("/a/", "failed");
  assert.equal((await open("/a/?lr-local=1", "local", 2, "one")).installationId, first.installationId);
  rejectBundle = false;
  const [updated, concurrent] = await Promise.all([
    open("/a/", "confirmed", 3, "two"), open("/a/", "confirmed", 3, "two"),
  ]);
  assert.equal(updated.installationId, concurrent.installationId);
  assert.equal(updated.serviceWorkerGeneration, first.serviceWorkerGeneration);
  assert.notEqual(updated.installationId, first.installationId);
  assert.equal(count("installation-index.json"), 7); // two installs, four attempts on 503, one shared success
  assert.equal(await cold.page.evaluate(async () => (await (await fetch("./installation-launch.json")).json()).offlineRelease.release), 1);
  const release3 = products.a;
  const launchPath = join(release3.outputDir, "installation-launch.json");
  const raw = await readFile(launchPath, "utf8");
  const conflict = JSON.parse(raw);
  conflict.index.bytes += 1;
  await writeFile(launchPath, JSON.stringify(conflict) + "\n");
  await open("/a/", "failed");
  await writeFile(launchPath, raw);
  products.a = await build(root, "a", 0, "downgrade");
  await open("/a/", "failed");
  products.a = release3;
  await updated.page.evaluate(async () => {
    for (const name of await caches.keys()) if (name.includes("/3/")) await caches.delete(name);
  });
  await disconnect();
  await context.setOffline(true);
  assert.equal((await open("/a/index.html", "local", 2, "one")).installationId, first.installationId);
  await new Promise(resolve => server.listen(port, "127.0.0.1", resolve));
  await context.setOffline(false);
  products.a = await build(root, "a", 4, "next", { newRuntime: true });
  assert.notEqual(products.a.generation, first.serviceWorkerGeneration);
  const upgrade = await open("/a/", "local", 2, "one");
  const update = upgrade.page.locator("button");
  await update.click({ timeout: 10000 });
  await upgrade.page.waitForFunction(() => document.querySelector("button")?.textContent.includes("关闭"), null, { timeout: 15000 });
  await upgrade.page.waitForFunction(async () => (await navigator.serviceWorker.getRegistration()).waiting?.state === 'installed', null, { timeout: 15000 });
  assert.equal(await upgrade.page.evaluate(() => window.__loomrealmPwa.serviceWorkerGeneration), first.serviceWorkerGeneration);
  const observer = await context.newPage();
  await observer.goto(origin + "/observer");
  for (const page of context.pages()) if (page.url().startsWith(origin + "/a/")) await page.close();
  // During activation Chromium can still report the previous active worker.
  // Observe the new generation itself before shutting down the browser.
  await observer.waitForFunction(async expected => {
    const { active, waiting } = await navigator.serviceWorker.getRegistration("/a/");
    if (waiting || active?.state !== "activated") return false;
    const { port1, port2 } = new MessageChannel();
    const reply = new Promise(resolve => {
      const timer = setTimeout(() => { port1.close(); resolve(false); }, 500);
      port1.onmessage = ({ data }) => {
        clearTimeout(timer);
        port1.close();
        resolve(data.generation === expected);
      };
    });
    active.postMessage({ type: "loomrealm.pwa.sw-hello", version: 1 }, [port2]);
    return reply;
  }, products.a.generation, { timeout: 15000, polling: 100 });
  await context.close();
  await disconnect();
  await start(true);
  const pending = await open("/a/", "failed");
  assert.equal(await pending.page.locator("a[href='?lr-trial=1']").count(), 1);
  const trial = await open("/a/?lr-trial=1", "confirmed", 4, "next");
  assert.equal(trial.serviceWorkerGeneration, products.a.generation);
  assert.equal((await open("/a/", "local", 4, "next")).installationId, trial.installationId);
  assert.equal(count("installation-index.json"), 8);
  await new Promise(resolve => server.listen(port, "127.0.0.1", resolve));
  await context.setOffline(false);
  // An incompatible installation layout requires online installation, but the
  // scope's release high-water mark must still reject a lower release.
  products.d = await build(root, "d", 1, "stale");
  const replacement = await build(root, "d", 2, "fresh");
  const { D } = await parseLaunch(await readFile(join(replacement.outputDir, "installation-launch.json"), "utf8"), "/d/");
  await trial.page.evaluate(async digest => {
    const db = await new Promise((resolve, reject) => {
      const q = indexedDB.open("loomrealm-pwa-offline-v2", 1);
      q.onsuccess = () => resolve(q.result);
      q.onerror = () => reject(q.error);
    });
    const tx = db.transaction("scopes", "readwrite");
    tx.objectStore("scopes").put({
      appId: "d", highest: 2, digest, revocation: 2, clients: {},
      good: { G: "obsolete", installation: { installationId: "obsolete" } },
    }, "/d/");
    await new Promise((resolve, reject) => { tx.oncomplete = resolve; tx.onabort = () => reject(tx.error); });
    db.close();
  }, D);
  await open("/d/", "failed");
  products.d = replacement;
  const reinstalled = await open("/d/", "confirmed", 2, "fresh");
  assert.notEqual(reinstalled.installationId, "obsolete");
  products.c = await build(root, "c", 1, "broken", { brokenView: true });
  const broken = await context.newPage();
  await broken.goto(origin + "/c/");
  await broken.waitForFunction(() => window.__loomrealmPwa?.ready &&
    document.documentElement.dataset.loomrealmPresentation === "failed");
  assert.equal(await broken.evaluate(() => document.documentElement.dataset.loomrealmOffline), "online");
  await disconnect();
  await context.setOffline(true);
  await open("/c/", "failed");
  await trial.page.evaluate(async installationId => {
    const root = await navigator.storage.getDirectory();
    const product = await root.getDirectoryHandle("loomrealm-pwa-v2");
    const installs = await product.getDirectoryHandle("installations");
    await installs.removeEntry(installationId, { recursive: true });
  }, trial.installationId);
  await open("/a/", "failed");
  assert.equal(count("generation.json"), 0);
  assert.equal(attempts.some(url => url.endsWith("generation.json")), false);
});
