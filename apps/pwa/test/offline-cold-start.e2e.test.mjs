import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { chromium } from "playwright";
import { isolatedContext } from "./helpers/chromium.mjs";
import { parseLaunch } from "../src/offline-format.mjs";
import { build } from "./helpers/offline-product.mjs";
import { validateProductShell } from "../scripts/product-shell.mjs";

test("PWA shell routes are scoped and keep protocol paths private", () => {
  assert.deepEqual(validateProductShell({ routes: ["map/world", "home/"] }).routes, ["map/world", "home/"]);
  for (const route of ["../other", "/other", "%2e%2e/other", "_lr/a", "packs/pack.bin", "indexes/x",
    "session-worker.js", "installation-launch.json", "a?lr-trial=1", "a%2fb", "https://example.org/"]) {
    assert.throws(() => validateProductShell({ routes: [route] }));
  }
  assert.throws(() => validateProductShell({ recovery: { retry: 12 } }));
});

async function coldSite(t, { persistent = false } = {}) {
  const root = await mkdtemp(join(tmpdir(), "lr-cold-"));
  const profile = join(root, "profile");
  const requests = [], attempts = [];
  const products = {};
  let context;
  const faults = {};
  const server = createServer(async (req, res) => {
    const [, id, ...paths] = new URL(req.url, "http://localhost").pathname.split("/");
    const file = paths.join('/');
    requests.push(req.url);
    if (file === "installation-index.json" && faults.rejectBundle) return res.writeHead(503).end();
    if (file === "installation-launch.json" && faults.failure) return faults.failure(res);
    if (id === "observer") return res.writeHead(200, { "Content-Type": "text/html" }).end("<!doctype html>");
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
    context = persistent ? await chromium.launchPersistentContext(profile, { headless: true, offline }) : await isolatedContext({ offline });
    context.on("request", req => attempts.push(req.url()));
    return context;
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
  async function reconnect() {
    await new Promise(resolve => server.listen(port, "127.0.0.1", resolve));
    await context.setOffline(false);
  }
  function verifyPrivateMetadata() {
    assert.equal(count("generation.json"), 0);
    assert.equal(attempts.some(url => url.endsWith("generation.json")), false);
  }
  return { root, products, origin, attempts, count, faults, start, open, disconnect, reconnect, verifyPrivateMetadata };
}

test("production bundle pins one launch, confirms a projection and cold-starts after Chromium exits", { timeout: 120000 }, async t => {
  const { root, products, origin, attempts, count, faults, start, open, disconnect, reconnect, verifyPrivateMetadata } =
    await coldSite(t, { persistent: true });
  const options = { shell: { routes: ["world/play"], recovery: { failed: "Test <offline> & repair" } } };
  products.a = await build(root, "a", 1, "one", options);
  products.b = await build(root, "b", 0, "plain");
  let context = await start();
  const plain = await open("/b/", "plain", 0, "plain");
  assert.equal(count("installation-launch.json"), 1);
  const first = await open("/a/", "confirmed", 1, "one");
  assert.equal(count("installation-launch.json"), 2);
  assert.equal(count("installation-index.json"), 2);
  assert.notEqual(plain.installationId, first.installationId);
  await first.page.evaluate(() => localStorage.clear());
  const second = await open("/a/index.html?lang=zh", "local", 1, "one");
  assert.equal(await second.page.evaluate(() => location.search), "?lang=zh");
  assert.equal(await second.page.evaluate(() => !!customElements.get("lr-demo-panel")), false);
  const cross = await plain.page.evaluate(async id => (await fetch("./_lr/internal/executables/" + id + "/demo.mjs")).status, first.installationId);
  assert.equal(cross, 404);
  assert.equal(await plain.page.evaluate(async id =>
    (await fetch("./_lr/v1/games/" + id + "/manifest")).status, first.installationId), 404);
  assert.equal(second.installationId, first.installationId);
  assert.equal(count("installation-launch.json"), 2); // Local start requires no update check.
  assert.equal(count("installation-index.json"), 2);
  faults.failure = res => res.writeHead(503).end();
  const unavailable = await open("/a/?lr-update=1", "failed");
  assert.equal(await unavailable.page.locator("p").textContent(), "Test <offline> & repair");
  assert.equal(await unavailable.page.locator("script, offline").count(), 0);
  assert.equal(count("installation-launch.json"), 3);
  faults.failure = res => res.writeHead(200, { "Content-Type": "application/json" }).end("{}");
  await open("/a/?lr-update=1", "failed");
  faults.failure = res => res.writeHead(200, { "Content-Type": "application/json" }).flushHeaders();
  await open("/a/?lr-update=1", "local", 1, "one");
  faults.failure = res => res.destroy();
  assert.equal((await open("/a/?lr-update=1", "local", 1, "one")).installationId, first.installationId);
  faults.failure = undefined;
  const cdp = await context.newCDPSession(first.page);
  await cdp.send("Network.clearBrowserCache");
  await cdp.send("ServiceWorker.enable");
  await cdp.send("ServiceWorker.stopAllWorkers");
  await context.close();
  attempts.length = 0;
  await disconnect();
  context = await start(true);
  const cold = await open("/a/world/play?lang=en", "local", 1, "one");
  assert.equal(await cold.page.evaluate(() => location.pathname + location.search), "/a/world/play?lang=en");
  assert.equal(cold.installationId, first.installationId);
  assert.notEqual(cold.sessionEpoch, first.sessionEpoch);
  assert.equal(await cold.page.evaluate(async () => (await fetch("./icon.png?v=123")).text()), "fixture");
  assert.equal(await cold.page.evaluate(async () => (await fetch("./manifest.json")).text()), "{}");
  assert.equal(attempts.some(url => url.endsWith("installation-index.json")), false);
  await reconnect();
  products.a = await build(root, "a", 2, "one", options);
  const deferred = await open("/a/", "local", 1, "one");
  assert.equal(await deferred.page.locator("button").count(), 0);
  const cancelled = await deferred.page.evaluate(async () => {
    const api = window.loomrealmPwa;
    await api.checkForUpdate();
    let cancellation;
    const stop = api.subscribe(snapshot => {
      if (snapshot.activity === "downloading" && !cancellation && api.pause()) cancellation = api.cancel();
    });
    try { await api.downloadUpdate(); }
    catch (cause) { return [cause.name, await cancellation, api.getState().failure?.code]; }
    finally { stop(); }
  });
  assert.deepEqual(cancelled, ["AbortError", true, "cancelled"]);
  const offer = await deferred.page.evaluate(async () => {
    const api = window.loomrealmPwa;
    const states = [];
    let paused = false;
    const unsubscribe = api.subscribe(snapshot => {
      states.push(snapshot.activity);
      if (!paused && snapshot.activity === "downloading") paused = api.pause();
      if (snapshot.activity === "paused") api.resume();
    });
    await api.checkForUpdate();
    await api.downloadUpdate();
    unsubscribe();
    return { offer: api.getState().update, states, frozen: Object.isFrozen(api.getState()) };
  });
  assert.equal(offer.offer.release, 2);
  assert.equal(offer.offer.status, "downloaded");
  assert.equal(offer.offer.changesRuntime, false);
  assert.equal(offer.frozen, true);
  assert.ok(offer.states.includes("checking") && offer.states.includes("downloading") && offer.states.includes("paused"));
  await deferred.page.evaluate(() => window.loomrealmPwa.activateUpdate());
  await deferred.page.waitForFunction(() => document.documentElement.dataset.loomrealmOffline === "confirmed");
  const shell = await open("/a/", "local", 2, "one");
  assert.equal(shell.installationId, first.installationId);
  assert.equal(count("installation-index.json"), 2);
  products.a = await build(root, "a", 3, "two", options);
  faults.rejectBundle = true;
  const failedUpdate = await open("/a/?lr-update=1", "failed");
  assert.equal(await failedUpdate.page.evaluate(() => window.loomrealmPwa.getState().failure.operation), "installing");
  assert.equal((await open("/a/?lr-local=1", "local", 2, "one")).installationId, first.installationId);
  faults.rejectBundle = false;
  const [updated, concurrent] = await Promise.all([
    open("/a/?lr-update=1", "confirmed", 3, "two"), open("/a/?lr-update=1", "confirmed", 3, "two"),
  ]);
  assert.equal(updated.installationId, concurrent.installationId);
  assert.equal(updated.serviceWorkerGeneration, first.serviceWorkerGeneration);
  assert.notEqual(updated.installationId, first.installationId);
  assert.equal(count("installation-index.json"), 7); // two installs, four attempts on 503, one shared success
  assert.equal(await cold.page.evaluate(async () => (await (await fetch("./installation-launch.json")).json()).offlineRelease.release), 1);
  const rollback = await open("/a/?lr-previous=1&lang=fr", "local", 2, "one");
  assert.equal(await rollback.page.evaluate(() => location.search), "?lang=fr");
  const release3 = products.a;
  const launchPath = join(release3.outputDir, "installation-launch.json");
  const raw = await readFile(launchPath, "utf8");
  const conflict = JSON.parse(raw);
  conflict.index.bytes += 1;
  await writeFile(launchPath, JSON.stringify(conflict) + "\n");
  await open("/a/?lr-update=1", "failed");
  await writeFile(launchPath, raw);
  products.a = await build(root, "a", 0, "downgrade");
  await open("/a/?lr-update=1", "failed");
  products.a = release3;
  await updated.page.evaluate(async () => {
    for (const name of await caches.keys()) if (name.includes("/3/")) await caches.delete(name);
  });
  await disconnect();
  await context.setOffline(true);
  assert.equal((await open("/a/index.html", "local", 2, "one")).installationId, first.installationId);
  await reconnect();
  products.a = await build(root, "a", 4, "next", { newRuntime: true });
  assert.notEqual(products.a.generation, first.serviceWorkerGeneration);
  const upgrade = await open("/a/", "local", 2, "one");
  await upgrade.page.evaluate(async () => {
    const api = window.loomrealmPwa;
    await api.checkForUpdate();
    await api.downloadUpdate();
    await api.activateUpdate();
  });
  assert.equal(await upgrade.page.evaluate(() => window.loomrealmPwa.getState().update.status), "waiting-for-close");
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
  context = await start(true);
  const pending = await open("/a/", "failed");
  assert.equal(await pending.page.locator("a[href$='?lr-trial=1']").count(), 1);
  const trial = await open("/a/?lr-trial=1", "confirmed", 4, "next");
  assert.equal(trial.serviceWorkerGeneration, products.a.generation);
  assert.equal((await open("/a/", "local", 4, "next")).installationId, trial.installationId);
  assert.equal(count("installation-index.json"), 8);
  await trial.page.evaluate(async installationId => {
    // Remove physical objects to model browser eviction.
    const root = await navigator.storage.getDirectory();
    const product = await root.getDirectoryHandle("loomrealm-pwa-v3");
    const installs = await product.getDirectoryHandle("installations");
    const db = await new Promise((resolve, reject) => {
      const q = indexedDB.open("loomrealm-pwa-installations-v4", 1);
      q.onsuccess = () => resolve(q.result);
      q.onerror = () => reject(q.error);
    });
    const record = await new Promise((resolve, reject) => {
      const q = db.transaction("installations").objectStore("installations").get(installationId);
      q.onsuccess = () => resolve(q.result);
      q.onerror = () => reject(q.error);
    });
    db.close();
    await installs.removeEntry(record.rootId, { recursive: true });
  }, trial.installationId);
  await open("/a/?lr-update=1", "failed");
  verifyPrivateMetadata();
});

test("obsolete installation metadata preserves the release fence across reinstallation", async t => {
  const { root, products, origin, start, open, verifyPrivateMetadata } = await coldSite(t);
  const context = await start();
  // An incompatible installation layout requires online installation, but the
  // scope's release high-water mark must still reject a lower release.
  products.d = await build(root, "d", 1, "stale");
  const replacement = await build(root, "d", 2, "fresh");
  const { D } = await parseLaunch(await readFile(join(replacement.outputDir, "installation-launch.json"), "utf8"), "/d/");
  const observer = await context.newPage();
  await observer.goto(origin + "/observer");
  await observer.evaluate(async digest => {
    const db = await new Promise((resolve, reject) => {
      const q = indexedDB.open("loomrealm-pwa-offline-v3", 1);
      q.onupgradeneeded = () => q.result.createObjectStore("scopes");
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
  verifyPrivateMetadata();
});

test("a failed presentation cannot be confirmed or launched offline", async t => {
  const { root, products, origin, start, open, disconnect, verifyPrivateMetadata } = await coldSite(t);
  const context = await start();
  products.c = await build(root, "c", 1, "broken", { brokenView: true });
  const broken = await context.newPage();
  await broken.goto(origin + "/c/");
  await broken.waitForFunction(() => window.__loomrealmPwa?.ready &&
    document.documentElement.dataset.loomrealmPresentation === "failed");
  assert.equal(await broken.evaluate(() => document.documentElement.dataset.loomrealmOffline), "online");
  assert.equal(await broken.evaluate(() => window.loomrealmPwa.getState().failure.code), "presentation");
  await disconnect();
  await context.setOffline(true);
  await open("/c/", "failed");
  verifyPrivateMetadata();
});
