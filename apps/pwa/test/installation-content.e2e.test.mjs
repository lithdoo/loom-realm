import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { validatePwaBundlePayload } from "../scripts/build-bundle.mjs";
import { packFsdbRoot } from "../../../test/fsdb-multi-database/pack-source.mjs";
import { writeContentParityFixture } from "../../../test/fsdb-multi-database/parity-fixture.mjs";
import { openProduct, waitForDemo } from "./helpers/browser.mjs";

test("installation publishes atomically and Content/Executable routes preserve v1 HTTP semantics offline", async () => {
  const product = await openProduct();
  try {
    const { page, context } = product;
    await waitForDemo(page);
    const first = await page.evaluate(async () => {
      const installationId = window.__loomrealmPwa.installationId;
      const url = `/_lr/v1/games/${encodeURIComponent(installationId)}/databases/Demo/$db/records/struct.demo/config`;
      const get = await fetch(url);
      const body = await get.text();
      const etag = get.headers.get("etag");
      const head = await fetch(url, { method: "HEAD" });
      const notModified = await fetch(url, { headers: { "If-None-Match": etag } });
      const executable = await fetch(`/_lr/internal/executables/${encodeURIComponent(installationId)}/subsystems/demo.mjs`);
      return {
        get: get.status, body, mime: get.headers.get("content-type"), version: get.headers.get("x-loom-content-version"), etag,
        head: head.status, headBody: await head.text(), headVersion: head.headers.get("x-loom-content-version"),
        notModified: notModified.status, notModifiedBody: await notModified.text(),
        executable: executable.status, executableMime: executable.headers.get("content-type"), executableText: await executable.text(),
      };
    });
    assert.equal(first.get, 200);
    assert.deepEqual(JSON.parse(first.body), { message: "ready" });
    assert.equal(first.mime, "application/json; charset=utf-8");
    assert.match(first.version, /^sha256:[0-9a-f]{64}$/);
    assert.equal(first.etag, `"${first.version}"`);
    assert.equal(first.head, 200);
    assert.equal(first.headBody, "");
    assert.equal(first.headVersion, first.version);
    assert.equal(first.notModified, 304);
    assert.equal(first.notModifiedBody, "");
    assert.equal(first.executable, 200);
    assert.match(first.executableMime, /^text\/javascript/);
    assert.match(first.executableText, /export default/);

    const cdp = await context.newCDPSession(page);
    await cdp.send("ServiceWorker.enable");
    await cdp.send("ServiceWorker.stopAllWorkers");
    const afterRestart = await page.evaluate(async () => {
      const installationId = window.__loomrealmPwa.installationId;
      const response = await fetch(`/_lr/v1/games/${encodeURIComponent(installationId)}/databases/Demo/$db/records/struct.demo/config`);
      return { status: response.status, body: await response.text() };
    });
    assert.deepEqual(afterRestart, { status: 200, body: '{"message":"ready"}' });

    await context.setOffline(true);
    const offline = await page.evaluate(async () => {
      const response = await fetch(`/_lr/v1/games/${encodeURIComponent(window.__loomrealmPwa.installationId)}/databases/Demo/$db/resources/resource.demo/hello.txt`);
      return { status: response.status, body: await response.text() };
    });
    assert.deepEqual(offline, { status: 200, body: "LoomRealm PWA" });
    await context.setOffline(false);
  } finally { await product.close(); }
});

test("Content API v1 distinguishes malformed and missing identities and preserves GET, HEAD, 304, MIME, and 405 semantics", async () => {
  const product = await openProduct();
  try {
    const matrix = await product.page.evaluate(async () => {
      const installationId = window.__loomrealmPwa.installationId;
      const base = `/_lr/v1/games/${encodeURIComponent(installationId)}`;
      const routes = {
        manifest: `${base}/manifest`,
        record: `${base}/databases/Demo/$db/records/struct.demo/config`,
        group: `${base}/databases/Demo/$db/groups/group.demo/items`,
        resource: `${base}/databases/Demo/$db/resources/resource.demo/nested/hello.txt`,
      };
      const success = {};
      for (const [kind, url] of Object.entries(routes)) {
        const get = await fetch(url);
        const body = await get.text();
        const headers = Object.fromEntries(["content-type", "content-length", "etag", "x-loom-content-version", "cache-control"].map((name) => [name, get.headers.get(name)]));
        const head = await fetch(url, { method: "HEAD" });
        const weak = await fetch(url, { headers: { "If-None-Match": `W/\"unrelated\", W/${headers.etag}` } });
        const quotedComma = await fetch(url, { headers: { "If-None-Match": `\"unrelated,tag\", ${headers.etag}` } });
        const wildcard = await fetch(url, { headers: { "If-None-Match": "*" } });
        success[kind] = {
          status: get.status,
          body,
          headers,
          head: { status: head.status, body: await head.text(), headers: Object.fromEntries(Object.keys(headers).map((name) => [name, head.headers.get(name)])) },
          weak: weak.status,
          quotedComma: quotedComma.status,
          wildcard: wildcard.status,
        };
      }
      const post = await fetch(routes.record, { method: "POST" });
      const malformed = [];
      for (const url of [
        `${base}/databases/Demo/$db/records/struct.demo`,
        `${base}/databases/Demo/$db/records/struct.demo/a%2Fb`,
        `${base}/databases/Demo/$db/resources/resource.demo`,
        `${base}/databases/Demo/$db/records/struct.demo/%ZZ`,
        `${base}/manifest?version=1`,
        `${base}/unknown/path`,
      ]) {
        const response = await fetch(url);
        malformed.push({ status: response.status, type: response.headers.get("content-type"), code: (await response.json()).code });
      }
      const missing = await fetch(`${base}/databases/Demo/$db/records/struct.demo/missing`);
      const missingInstallation = await fetch(`/_lr/v1/games/${crypto.randomUUID()}/manifest`);
      const badConditional = await fetch(routes.record, { headers: { "If-None-Match": "not-an-entity-tag" } });
      return {
        success,
        post: { status: post.status, allow: post.headers.get("allow"), type: post.headers.get("content-type"), code: (await post.json()).code },
        malformed,
        missing: { status: missing.status, code: (await missing.json()).code },
        missingInstallation: { status: missingInstallation.status, code: (await missingInstallation.json()).code },
        badConditional: { status: badConditional.status, code: (await badConditional.json()).code },
      };
    });
    for (const value of Object.values(matrix.success)) {
      assert.equal(value.status, 200);
      assert.match(value.headers.etag, /^"sha256:[0-9a-f]{64}"$/);
      assert.equal(value.headers["x-loom-content-version"], value.headers.etag.slice(1, -1));
      assert.deepEqual(value.head.headers, value.headers);
      assert.deepEqual(
        { status: value.head.status, body: value.head.body, weak: value.weak, quotedComma: value.quotedComma, wildcard: value.wildcard },
        { status: 200, body: "", weak: 304, quotedComma: 304, wildcard: 304 },
      );
    }
    assert.match(matrix.success.manifest.headers["content-type"], /^application\/json/);
    assert.equal(matrix.success.record.headers["content-type"], "application/json; charset=utf-8");
    assert.equal(matrix.success.group.headers["content-type"], "application/x-ndjson; charset=utf-8");
    assert.equal(matrix.success.resource.body, "Nested LoomRealm PWA");
    assert.deepEqual(matrix.post, { status: 405, allow: "GET, HEAD", type: "application/problem+json", code: "METHOD_NOT_ALLOWED" });
    assert.deepEqual(matrix.malformed, Array.from({ length: 6 }, () => ({ status: 400, type: "application/problem+json", code: "INVALID_CONTENT_ROUTE" })));
    assert.deepEqual(matrix.missing, { status: 404, code: "CONTENT_NOT_FOUND" });
    assert.deepEqual(matrix.missingInstallation, { status: 404, code: "INSTALLATION_NOT_FOUND" });
    assert.deepEqual(matrix.badConditional, { status: 400, code: "INVALID_IF_NONE_MATCH" });
  } finally { await product.close(); }
});

test("canonical public manifests have stable bytes and versions across source JSON formatting", async () => {
  const product = await openProduct();
  try {
    const result = await product.page.evaluate(async () => {
      const semantic = { formatVersion: 1, state: { records: [{ namespace: "demo", key: "value", value: { z: 1, a: 2 } }] }, initial: { subsystem: "demo", input: null }, subsystems: [{ key: "demo" }] };
      const source = "export default () => ({ frame: async () => ({ type: 'completed', value: null }) });";
      const bundle = (gameEntryText) => ({
        formatVersion: 1,
        gameEntryText,
        launchManifestText: '{\n  "subsystems": [{"module":"demo.mjs","key":"demo"}], "formatVersion": 1\n}',
        content: [],
        executables: [{ logicalModule: "demo.mjs", mime: "text/javascript", body: new Blob([source], { type: "text/javascript" }) }],
      });
      const first = await window.__loomrealmPwaQualification.install(bundle(JSON.stringify(semantic)));
      const secondText = '{\n "subsystems" : [ { "key" : "demo" } ], "initial": {"input":null,"subsystem":"demo"}, "state":{"records":[{"value":{"a":2,"z":1},"key":"value","namespace":"demo"}]}, "formatVersion":1\n}';
      const second = await window.__loomrealmPwaQualification.install(bundle(secondText));
      const responses = await Promise.all([first, second].map(({ installationId }) => fetch(`/_lr/v1/games/${installationId}/manifest`)));
      const outcome = { bodies: await Promise.all(responses.map((response) => response.text())), versions: responses.map((response) => response.headers.get("x-loom-content-version")) };
      await Promise.all([first, second].map(({ installationId }) => window.__loomrealmPwaQualification.uninstall(installationId)));
      return outcome;
    });
    assert.equal(result.bodies[0], result.bodies[1]);
    assert.equal(result.versions[0], result.versions[1]);
  } finally { await product.close(); }
});

test("installation validates Content MIME, UTF-8, JSON, JSON Lines, and malformed entries before publication", async () => {
  const product = await openProduct();
  try {
    const result = await product.page.evaluate(async () => {
      const source = "export default () => ({ frame: async () => ({ type: 'completed', value: null }) });";
      const bundle = (content) => ({
        formatVersion: 1,
        gameEntryText: JSON.stringify({ formatVersion: 1, initial: { subsystem: "content", input: null }, subsystems: [{ key: "content" }] }),
        launchManifestText: JSON.stringify({ formatVersion: 1, subsystems: [{ key: "content", module: "content.mjs" }] }),
        content,
        executables: [{ logicalModule: "content.mjs", mime: "text/javascript", body: new Blob([source], { type: "text/javascript" }) }],
      });
      const invalid = [
        [{ databasePath: "Demo", kind: "resource", namespace: "resource.test", key: "bad.bin", mime: "not-a-mime", body: new Blob(["x"]) }],
        [{ databasePath: "Demo", kind: "record", namespace: "struct.test", key: "bad", mime: "application/json", body: new Blob(["{"]) }],
        [{ databasePath: "Demo", kind: "record", namespace: "struct.test", key: "bad-utf8", mime: "application/json", body: new Blob([new Uint8Array([0xff])]) }],
        [{ databasePath: "Demo", kind: "group", namespace: "group.test", key: "bad", mime: "application/x-ndjson", body: new Blob(['{"ok":true}\nnot-json\n']) }],
      ];
      const rejected = [];
      for (const content of invalid) {
        try { await window.__loomrealmPwaQualification.install(bundle(content)); rejected.push(false); }
        catch { rejected.push(true); }
      }
      const malformedRows = [];
      for (const candidate of [
        bundle(Array.from({ length: 4_097 }, () => null)),
        { ...bundle([]), executables: Array.from({ length: 1_025 }, () => null) },
      ]) {
        try { await window.__loomrealmPwaQualification.install(candidate); malformedRows.push(false); }
        catch { malformedRows.push(true); }
      }
      const legal = await window.__loomrealmPwaQualification.install(bundle([
        { databasePath: "Demo", kind: "resource", namespace: "resource.test", key: "legal.txt", mime: 'text/plain; note="a;b"', body: new Blob(["legal"]) },
      ]));
      const response = await fetch(`/_lr/v1/games/${encodeURIComponent(legal.installationId)}/databases/Demo/$db/resources/resource.test/legal.txt`);
      const observed = { status: response.status, mime: response.headers.get("content-type"), body: await response.text() };
      await window.__loomrealmPwaQualification.uninstall(legal.installationId);
      return { rejected, malformedRows, observed };
    });
    assert.deepEqual(result.rejected, [true, true, true, true]);
    assert.deepEqual(result.malformedRows, [true, true]);
    assert.deepEqual(result.observed, { status: 200, mime: 'text/plain; note="a;b"', body: "legal" });
  } finally { await product.close(); }
});

test("persistence grant, denial and quota paths are explicit; uninstall cannot be resurrected by cache residue", async () => {
  const product = await openProduct();
  try {
    const outcomes = await product.page.evaluate(async () => {
      const storage = navigator.storage;
      const original = storage.persist;
      Object.defineProperty(storage, "persist", { configurable: true, value: async () => true });
      const granted = await window.__loomrealmPwaQualification.requestPersistence();
      Object.defineProperty(storage, "persist", { configurable: true, value: async () => false });
      const denied = await window.__loomrealmPwaQualification.requestPersistence();
      const { estimate } = await window.__loomrealmPwaQualification.inspectStorage();
      Object.defineProperty(storage, "persist", { configurable: true, value: original });
      const installationId = window.__loomrealmPwa.installationId;
      await window.__loomrealmPwaQualification.uninstall();
      const after = await fetch(`/_lr/v1/games/${encodeURIComponent(installationId)}/databases/Demo/$db/records/struct.demo/config`);
      return { granted, denied, advisory: !!estimate, after: after.status };
    });
    assert.deepEqual(outcomes, { granted: "granted", denied: "denied", advisory: true, after: 404 });
  } finally { await product.close(); }
});

test("staging stays invisible, orphan GC removes it, and object corruption invalidates the published installation", async () => {
  const product = await openProduct();
  try {
    const { page } = product;
    const staging = await page.evaluate(async () => {
      const db = await new Promise((resolve, reject) => { const request = indexedDB.open("loomrealm-pwa-installations-v4", 1); request.onsuccess = () => resolve(request.result); request.onerror = () => reject(request.error); });
      const record = { installationId: "orphan-test", owner: "/", generation: crypto.randomUUID(), state: "staging", rootId: "orphan-root", createdAt: Date.now(), persistence: "denied" };
      await new Promise((resolve, reject) => { const tx = db.transaction("installations", "readwrite"); tx.objectStore("installations").put(record); tx.oncomplete = resolve; tx.onerror = () => reject(tx.error); });
      db.close();
      const root = await navigator.storage.getDirectory();
      const product = await root.getDirectoryHandle("loomrealm-pwa-v3", { create: true });
      const installations = await product.getDirectoryHandle("installations", { create: true });
      await installations.getDirectoryHandle("orphan-root", { create: true });
      const response = await fetch("/_lr/v1/games/orphan-test/manifest");
      return response.status;
    });
    assert.equal(staging, 409);
    await page.reload({ waitUntil: "domcontentloaded" });
    await page.waitForFunction(() => document.documentElement.dataset.loomrealmProduct === "ready", null, { timeout: 30_000 });
    const collected = await page.evaluate(async () => {
      const db = await new Promise((resolve, reject) => { const request = indexedDB.open("loomrealm-pwa-installations-v4", 1); request.onsuccess = () => resolve(request.result); request.onerror = () => reject(request.error); });
      const record = await new Promise((resolve, reject) => { const tx = db.transaction("installations", "readonly"); const request = tx.objectStore("installations").get("orphan-test"); request.onsuccess = () => resolve(request.result ?? null); request.onerror = () => reject(request.error); });
      db.close();
      return record;
    });
    assert.equal(collected, null);

    const corruption = await page.evaluate(async () => {
      const db = await new Promise((resolve, reject) => { const request = indexedDB.open("loomrealm-pwa-installations-v4", 1); request.onsuccess = () => resolve(request.result); request.onerror = () => reject(request.error); });
      const installationId = window.__loomrealmPwa.installationId;
      const get = q => new Promise((resolve, reject) => {
        q.onsuccess = () => resolve(q.result);
        q.onerror = () => reject(q.error);
      });
      const tx = db.transaction(["installations", "content"]);
      const [installation, buckets] = await Promise.all([
        get(tx.objectStore("installations").get(installationId)),
        get(tx.objectStore("content").getAll(IDBKeyRange.bound([installationId], [installationId, 255]))),
      ]);
      db.close();
      const entry = buckets.flatMap(bucket => bucket.items.map(item => item.entry))
        .find(value => value.kind === "record" && value.namespace === "struct.demo" && value.key === "config");
      const root = await navigator.storage.getDirectory();
      const product = await root.getDirectoryHandle("loomrealm-pwa-v3");
      const installations = await product.getDirectoryHandle("installations");
      const directory = await installations.getDirectoryHandle(installation.rootId);
      const objects = await directory.getDirectoryHandle("packs");
      const file = await objects.getFileHandle(entry.pack + ".bin");
      const writer = await file.createWritable(); await writer.write("corrupt"); await writer.close();
      const first = await fetch(`/_lr/v1/games/${encodeURIComponent(installationId)}/databases/Demo/$db/records/struct.demo/config`);
      const second = await fetch(`/_lr/v1/games/${encodeURIComponent(installationId)}/databases/Demo/$db/records/struct.demo/config`);
      return { statuses: [first.status, second.status], installationId, rootId: installation.rootId };
    });
    assert.deepEqual(corruption.statuses, [422, 409]);
    await page.reload({ waitUntil: "domcontentloaded" });
    await page.waitForFunction(() => document.documentElement.dataset.loomrealmProduct === "ready", null, { timeout: 30_000 });
    const maintained = await page.evaluate(async ({ oldInstallationId, oldRootId }) => {
      const db = await new Promise((resolve, reject) => { const request = indexedDB.open("loomrealm-pwa-installations-v4", 1); request.onsuccess = () => resolve(request.result); request.onerror = () => reject(request.error); });
      const record = await new Promise((resolve, reject) => { const tx = db.transaction("installations", "readonly"); const request = tx.objectStore("installations").get(oldInstallationId); request.onsuccess = () => resolve(request.result ?? null); request.onerror = () => reject(request.error); });
      db.close();
      const root = await navigator.storage.getDirectory();
      let rootExists = true;
      try { const product = await root.getDirectoryHandle("loomrealm-pwa-v3"); const installations = await product.getDirectoryHandle("installations"); await installations.getDirectoryHandle(oldRootId); }
      catch (error) { if (error.name === "NotFoundError") rootExists = false; else throw error; }
      return { record, rootExists, current: window.__loomrealmPwa.installationId };
    }, { oldInstallationId: corruption.installationId, oldRootId: corruption.rootId });
    assert.equal(maintained.record, null);
    assert.equal(maintained.rootExists, false);
    assert.notEqual(maintained.current, corruption.installationId);
  } finally { await product.close(); }
});

test("GET serves the verified bytes if the OPFS file changes before the response", async t => {
  const product = await openProduct();
  t.after(() => product.close());
  const { page, context } = product;
  await waitForDemo(page);
  const id = await page.evaluate(() => window.__loomrealmPwa.installationId);
  await context.serviceWorkers()[0].evaluate(id => {
    const digest = SubtleCrypto.prototype.digest;
    SubtleCrypto.prototype.digest = async function(...args) {
      SubtleCrypto.prototype.digest = digest;
      const result = await digest.apply(this, args);
      const hex = Array.from(new Uint8Array(result), b => b.toString(16).padStart(2, "0")).join("");
      let dir = await navigator.storage.getDirectory();
      for (const part of ["loomrealm-pwa-v3", "installations", id, "packs"]) dir = await dir.getDirectoryHandle(part);
      const file = await dir.getFileHandle(hex + ".bin");
      const writer = await file.createWritable();
      await writer.write("XoomRealm PWA");
      await writer.close();
      return result;
    };
  }, id);
  const results = await page.evaluate(async id => {
    const url = "/_lr/v1/games/" + id + "/databases/Demo/$db/resources/resource.demo/hello.txt";
    const initial = await fetch(url);
    return [initial.status, await initial.text(), (await fetch(url)).status, (await fetch(url)).status];
  }, id);
  assert.deepEqual(results, [200, "LoomRealm PWA", 422, 409]);
});

test("a warm directory cannot hide equal-length corruption on HEAD or conditional GET", async t => {
  const product = await openProduct();
  t.after(() => product.close());
  const results = await product.page.evaluate(async () => {
    const root = await navigator.storage.getDirectory();
    const installs = await (await root.getDirectoryHandle("loomrealm-pwa-v3")).getDirectoryHandle("installations");
    const results = [];
    for (const method of ["HEAD", "GET"]) {
      const { installationId } = await window.__loomrealmPwaQualification.reinstall();
      const url = "/_lr/v1/games/" + installationId + "/databases/Demo/$db/resources/resource.demo/hello.txt";
      const initial = await fetch(url);
      const version = initial.headers.get("x-loom-content-version");
      const bytes = new Uint8Array(await initial.arrayBuffer());
      bytes[0] ^= 1;
      const objects = await (await installs.getDirectoryHandle(installationId)).getDirectoryHandle("packs");
      const file = await objects.getFileHandle(version.slice(7) + ".bin");
      const writer = await file.createWritable();
      await writer.write(bytes);
      await writer.close();
      const headers = method === "GET" ? { "If-None-Match": initial.headers.get("etag") } : {};
      const corrupted = await fetch(url, { method, headers });
      results.push([initial.status, corrupted.status, (await fetch(url)).status]);
    }
    return results;
  });
  assert.deepEqual(results, [[200, 422, 409], [200, 422, 409]]);
});

test("an installation cancelled after staging leaves neither a registry record nor an OPFS namespace", async () => {
  const product = await openProduct();
  try {
    const result = await product.page.evaluate(async () => {
      const records = async () => {
        const db = await new Promise((resolve, reject) => { const request = indexedDB.open("loomrealm-pwa-installations-v4", 1); request.onsuccess = () => resolve(request.result); request.onerror = () => reject(request.error); });
        const values = await new Promise((resolve, reject) => { const tx = db.transaction("installations", "readonly"); const request = tx.objectStore("installations").getAll(); request.onsuccess = () => resolve(request.result); request.onerror = () => reject(request.error); });
        db.close();
        return values;
      };
      const roots = async () => {
        const root = await navigator.storage.getDirectory();
        try {
          const product = await root.getDirectoryHandle("loomrealm-pwa-v3");
          const installations = await product.getDirectoryHandle("installations");
          const names = [];
          for await (const [name] of installations.entries()) names.push(name);
          return names.sort();
        } catch (error) { if (error.name === "NotFoundError") return []; throw error; }
      };
      const beforeRecords = (await records()).map(({ installationId }) => installationId).sort();
      const beforeRoots = await roots();
      const controller = new AbortController();
      const add = IDBObjectStore.prototype.add;
      IDBObjectStore.prototype.add = function(value, ...keys) {
        const result = add.call(this, value, ...keys);
        if (this.name === "installations" && value.state === "staging" && !beforeRecords.includes(value.installationId)) {
          this.transaction.addEventListener("complete", () => controller.abort(new Error("qualification cancellation")), { once: true });
        }
        return result;
      };
      const source = "export default () => ({ frame: async () => ({ type: 'completed', value: null }) });";
      const install = window.__loomrealmPwaQualification.install({
        formatVersion: 1,
        gameEntryText: JSON.stringify({ formatVersion: 1, initial: { subsystem: "cancel", input: null }, subsystems: [{ key: "cancel" }] }),
        launchManifestText: JSON.stringify({ formatVersion: 1, subsystems: [{ key: "cancel", module: "cancel.mjs" }] }),
        content: [{ databasePath: "Demo", kind: "resource", namespace: "cancel", key: "large.bin", mime: "application/octet-stream", body: new Blob([new Uint8Array(8 * 1024 * 1024)]) }],
        executables: [{ logicalModule: "cancel.mjs", mime: "text/javascript", body: new Blob([source], { type: "text/javascript" }) }],
      }, controller.signal);
      let rejected = false;
      try { await install; } catch { rejected = true; }
      finally { IDBObjectStore.prototype.add = add; }
      return {
        cancelledAfterCommit: controller.signal.aborted,
        rejected,
        beforeRecords,
        afterRecords: (await records()).map(({ installationId }) => installationId).sort(),
        beforeRoots,
        afterRoots: await roots(),
      };
    });
    assert.equal(result.cancelledAfterCommit, true);
    assert.equal(result.rejected, true);
    assert.deepEqual(result.afterRecords, result.beforeRecords);
    assert.deepEqual(result.afterRoots, result.beforeRoots);
  } finally { await product.close(); }
});

test("installed databases keep identical local names and distinct bytes", async () => {
  const product = await openProduct();
  try {
    const result = await product.page.evaluate(async () => {
      const source = "export default () => ({ frame: async () => ({ type: 'completed', value: null }) });";
      const entry = (databasePath, body) => ({
        databasePath, kind: "record", namespace: "struct.Config", key: "common",
        mime: "application/json; charset=utf-8", body: new Blob([body], { type: "application/json" }),
      });
      const bundle = (content) => ({
        formatVersion: 1,
        gameEntryText: JSON.stringify({ formatVersion: 1, initial: { subsystem: "content", input: null }, subsystems: [{ key: "content" }] }),
        launchManifestText: JSON.stringify({ formatVersion: 1, subsystems: [{ key: "content", module: "content.mjs" }] }),
        content,
        executables: [{ logicalModule: "content.mjs", mime: "text/javascript", body: new Blob([source], { type: "text/javascript" }) }],
      });
      const installed = await window.__loomrealmPwaQualification.install(bundle([
        entry("GameData", "{\"owner\":\"parent\"}"),
        entry("GameData/World", "{\"owner\":\"world\"}"),
        entry("ModData", "{\"owner\":\"mod\"}"),
      ]));
      const base = `/_lr/v1/games/${encodeURIComponent(installed.installationId)}`;
      const read = async (databasePath) => {
        const response = await fetch(`${base}/databases/${databasePath}/$db/records/struct.Config/common`);
        return { status: response.status, body: await response.text(), version: response.headers.get("x-loom-content-version"), mime: response.headers.get("content-type"), head: (await fetch(`${base}/databases/${databasePath}/$db/records/struct.Config/common`, { method: "HEAD" })).status };
      };
      let duplicate = false;
      try {
        await window.__loomrealmPwaQualification.install(bundle([
          entry("GameData", "{\"owner\":\"one\"}"),
          entry("GameData", "{\"owner\":\"two\"}"),
        ]));
      } catch { duplicate = true; }
      const [parent, world, mod] = await Promise.all(["GameData", "GameData/World", "ModData"].map(read));
      const shared = "{\"owner\":\"shared\"}";
      const reused = await window.__loomrealmPwaQualification.install(bundle([
        entry("GameData", shared),
        entry("ModData", shared),
      ]));
      const reusedBase = `/_lr/v1/games/${encodeURIComponent(reused.installationId)}`;
      const sharedGame = await fetch(`${reusedBase}/databases/GameData/$db/records/struct.Config/common`);
      const sharedMod = await fetch(`${reusedBase}/databases/ModData/$db/records/struct.Config/common`);
      const root = await navigator.storage.getDirectory();
      const objects = await root.getDirectoryHandle("loomrealm-pwa-v3").then((product) => product.getDirectoryHandle("installations")).then((installations) => installations.getDirectoryHandle(reused.installationId)).then((installation) => installation.getDirectoryHandle("packs"));
      const names = [];
      for await (const [name] of objects.entries()) names.push(name);
      await window.__loomrealmPwaQualification.uninstall(installed.installationId);
      await window.__loomrealmPwaQualification.uninstall(reused.installationId);
      return {
        parent, world, mod, duplicate,
        sharedGame: await sharedGame.text(), sharedMod: await sharedMod.text(),
        sharedGameVersion: sharedGame.headers.get("x-loom-content-version"),
        sharedModVersion: sharedMod.headers.get("x-loom-content-version"),
        objectCount: names.length,
      };
    });
    assert.equal(result.parent.status, 200);
    assert.equal(result.parent.body, "{\"owner\":\"parent\"}");
    assert.equal(result.world.body, "{\"owner\":\"world\"}");
    assert.equal(result.mod.body, "{\"owner\":\"mod\"}");
    assert.equal(result.parent.mime, "application/json; charset=utf-8");
    assert.match(result.parent.version, /^sha256:[0-9a-f]{64}$/);
    assert.notEqual(result.parent.version, result.world.version);
    assert.equal(result.parent.head, 200);
    assert.equal(result.world.head, 200);
    assert.equal(result.duplicate, true);
    assert.equal(result.sharedGame, "{\"owner\":\"shared\"}");
    assert.equal(result.sharedMod, result.sharedGame);
    assert.equal(result.sharedGameVersion, result.sharedModVersion);
    assert.equal(result.objectCount, 4);
  } finally { await product.close(); }
});

test("a complete installation without databasePath is not reused", async () => {
  const product = await openProduct();
  try {
    const before = await product.page.evaluate(async () => window.__loomrealmPwa.installationId);
    await product.page.evaluate(async () => {
      await new Promise((resolve, reject) => {
        const request = indexedDB.open("loomrealm-pwa-installations-v4", 1);
        request.onerror = () => reject(request.error);
        request.onsuccess = () => {
          const db = request.result;
          const id = window.__loomrealmPwa.installationId;
          const tx = db.transaction("content", "readwrite");
          const scan = tx.objectStore("content").openCursor(IDBKeyRange.bound([id], [id, 255]));
          scan.onsuccess = () => {
            const cursor = scan.result;
            if (!cursor) return;
            const bucket = cursor.value;
            for (const { entry } of bucket.items) delete entry.databasePath;
            cursor.update(bucket);
            cursor.continue();
          };
          tx.oncomplete = () => { db.close(); resolve(); };
          tx.onerror = () => reject(tx.error);
        };
      });
    });
    await product.page.reload();
    await waitForDemo(product.page);
    const after = await product.page.evaluate(async () => {
      const installationId = window.__loomrealmPwa.installationId;
      const response = await fetch(`/_lr/v1/games/${encodeURIComponent(installationId)}/databases/Demo/$db/records/struct.demo/config`);
      return { installationId, status: response.status, body: await response.text() };
    });
    assert.notEqual(after.installationId, before);
    assert.equal(after.status, 200);
    assert.deepEqual(JSON.parse(after.body), { message: "ready" });
  } finally { await product.close(); }
});

test("database path problem codes stay distinct from ordinary Content names", async () => {
  const product = await openProduct();
  try {
    const result = await product.page.evaluate(async () => {
      const source = "export default () => ({ frame: async () => ({ type: 'completed', value: null }) });";
      const entry = (databasePath, body) => ({
        databasePath, kind: "record", namespace: "CON", key: "icon*",
        mime: "application/json; charset=utf-8", body: new Blob([body], { type: "application/json" }),
      });
      const installed = await window.__loomrealmPwaQualification.install({
        formatVersion: 1,
        gameEntryText: JSON.stringify({ formatVersion: 1, initial: { subsystem: "content", input: null }, subsystems: [{ key: "content" }] }),
        launchManifestText: JSON.stringify({ formatVersion: 1, subsystems: [{ key: "content", module: "content.mjs" }] }),
        content: [entry("GameData", "{\"owner\":\"game\"}"), entry("ModData", "{\"owner\":\"mod\"}")],
        executables: [{ logicalModule: "content.mjs", mime: "text/javascript", body: new Blob([source], { type: "text/javascript" }) }],
      });
      const base = `/_lr/v1/games/${encodeURIComponent(installed.installationId)}`;
      const read = async (url) => {
        const response = await fetch(url);
        const text = await response.text();
        return { status: response.status, cache: response.headers.get("cache-control"), body: text, code: response.headers.get("content-type")?.includes("problem") ? JSON.parse(text).code : undefined };
      };
      const game = await read(`${base}/databases/GameData/$db/records/CON/${encodeURIComponent("icon*")}`);
      const mod = await read(`${base}/databases/ModData/$db/records/CON/${encodeURIComponent("icon*")}`);
      const invalid = await read(`${base}/databases/CON/$db/records/CON/${encodeURIComponent("icon*")}`);
      const empty = await read(`${base}/databases/$db/records/CON/${encodeURIComponent("icon*")}`);
      const separators = await read(`${base}/databases/GameData//$db/records/CON/${encodeURIComponent("icon*")}`);
      const encodedDelimiter = await read(`${base}/databases/GameData/%24db/records/CON/${encodeURIComponent("icon*")}`);
      const badEncoding = await read(`${base}/databases/Game%ZZ/$db/records/CON/${encodeURIComponent("icon*")}`);
      const structure = await read(`${base}/nope`);
      const missing = await read(`${base}/databases/GameData/$db/records/CON/missing`);
      await window.__loomrealmPwaQualification.uninstall(installed.installationId);
      return { game, mod, invalid, empty, separators, encodedDelimiter, badEncoding, structure, missing };
    });
    assert.equal(result.game.status, 200);
    assert.equal(result.game.body, "{\"owner\":\"game\"}");
    assert.equal(result.mod.body, "{\"owner\":\"mod\"}");
    for (const failure of [result.invalid, result.empty, result.separators]) {
      assert.equal(failure.status, 400);
      assert.equal(failure.code, "DATABASE_PATH_INVALID");
      assert.equal(failure.cache, "no-store");
      assert.equal(failure.body.includes("[FSDB]"), false);
    }
    for (const failure of [result.encodedDelimiter, result.badEncoding, result.structure]) {
      assert.equal(failure.status, 400);
      assert.equal(failure.code, "INVALID_CONTENT_ROUTE");
      assert.equal(failure.cache, "no-store");
    }
    assert.equal(result.missing.status, 404);
    assert.equal(result.missing.code, "CONTENT_NOT_FOUND");
  } finally { await product.close(); }
});

test("the same source fixture matches Desktop packager bytes on the PWA Content path", async () => {
  const parent = await mkdtemp(join(tmpdir(), "pwa-parity-"));
  const root = join(parent, "game");
  const product = await openProduct();
  try {
    await waitForDemo(product.page);
    await writeContentParityFixture(root);
    const packed = await packFsdbRoot(root);
    assert.deepEqual([...new Set(packed.map((entry) => entry.databasePath))].sort(), ["GameData", "GameData/World", "ModData"]);
    assert.equal(packed.some((entry) => entry.databasePath === "Empty" || entry.databasePath.includes("Something")), false);
    const logos = packed.filter((entry) => entry.key === "logo");
    assert.equal(logos.length, 2);
    assert.equal(logos[0].contentVersion, logos[1].contentVersion);
    const records = packed.filter((entry) => entry.kind === "record" && entry.key === "common");
    assert.equal(new Set(records.map((entry) => entry.contentVersion)).size, records.length);
    const source = "export default () => ({ frame: async () => ({ type: 'completed', value: null }) });";
    const payload = {
      formatVersion: 1,
      gameEntryText: JSON.stringify({ formatVersion: 1, initial: { subsystem: "content", input: null }, subsystems: [{ key: "content" }] }),
      launchManifestText: JSON.stringify({ formatVersion: 1, subsystems: [{ key: "content", module: "content.mjs" }] }),
      presentation: { formatVersion: 1, scripts: [], styles: [] },
      executables: [{ logicalModule: "content.mjs", mime: "text/javascript", source, contentVersion: `sha256:${"c".repeat(64)}` }],
      content: packed.map((entry) => ({
        databasePath: entry.databasePath,
        kind: entry.kind,
        namespace: entry.namespace,
        key: entry.key,
        mime: entry.mime,
        encoding: "base64",
        body: Buffer.from(entry.bytes).toString("base64"),
      })),
    };
    validatePwaBundlePayload(payload);
    const expected = packed.map((entry) => ({
      databasePath: entry.databasePath,
      kind: entry.kind,
      namespace: entry.namespace,
      key: entry.key,
      mime: entry.mime,
      body: Buffer.from(entry.bytes).toString("base64"),
      contentVersion: entry.contentVersion,
    }));
    const observed = await product.page.evaluate(async (entries) => {
      const sourceText = "export default () => ({ frame: async () => ({ type: 'completed', value: null }) });";
      const decode = (value) => Uint8Array.from(atob(value), (character) => character.charCodeAt(0));
      const installed = await window.__loomrealmPwaQualification.install({
        formatVersion: 1,
        gameEntryText: JSON.stringify({ formatVersion: 1, initial: { subsystem: "content", input: null }, subsystems: [{ key: "content" }] }),
        launchManifestText: JSON.stringify({ formatVersion: 1, subsystems: [{ key: "content", module: "content.mjs" }] }),
        content: entries.map((entry) => ({
          databasePath: entry.databasePath,
          kind: entry.kind,
          namespace: entry.namespace,
          key: entry.key,
          mime: entry.mime,
          body: new Blob([decode(entry.body)], { type: entry.mime }),
        })),
        executables: [{ logicalModule: "content.mjs", mime: "text/javascript", body: new Blob([sourceText], { type: "text/javascript" }) }],
      });
      const base = `/_lr/v1/games/${encodeURIComponent(installed.installationId)}`;
      const read = async (entry) => {
        const database = entry.databasePath.split("/").map(encodeURIComponent).join("/");
        const key = entry.key.split("/").map(encodeURIComponent).join("/");
        const collection = entry.kind === "record" ? "records" : entry.kind === "group" ? "groups" : "resources";
        const url = `${base}/databases/${database}/$db/${collection}/${encodeURIComponent(entry.namespace)}/${key}`;
        const response = await fetch(url);
        const bytes = new Uint8Array(await response.arrayBuffer());
        let body = "";
        for (const byte of bytes) body += String.fromCharCode(byte);
        const head = await fetch(url, { method: "HEAD" });
        return {
          status: response.status,
          body: btoa(body),
          mime: response.headers.get("content-type"),
          version: response.headers.get("x-loom-content-version"),
          etag: response.headers.get("etag"),
          head: head.status,
          headBody: await head.text(),
          headVersion: head.headers.get("x-loom-content-version"),
          headEtag: head.headers.get("etag"),
        };
      };
      const reads = [];
      for (const entry of entries) reads.push(await read(entry));
      const empty = await fetch(`${base}/databases/Empty/$db/records/struct.Config/common`);
      const emptyBody = await empty.text();
      await window.__loomrealmPwaQualification.uninstall(installed.installationId);
      return { reads, empty: { status: empty.status, code: JSON.parse(emptyBody).code } };
    }, expected);
    assert.equal(observed.reads.length, expected.length);
    for (let index = 0; index < expected.length; index += 1) {
      const entry = expected[index];
      const actual = observed.reads[index];
      assert.equal(actual.status, 200, `${entry.databasePath} ${entry.kind} ${entry.key}`);
      assert.equal(actual.body, entry.body);
      assert.equal(actual.mime, entry.mime);
      assert.equal(actual.version, entry.contentVersion);
      assert.equal(actual.version, `sha256:${createHash("sha256").update(Buffer.from(entry.body, "base64")).digest("hex")}`);
      assert.equal(actual.etag, `"${entry.contentVersion}"`);
      assert.equal(actual.head, 200);
      assert.equal(actual.headBody, "");
      assert.equal(actual.headVersion, entry.contentVersion);
      assert.equal(actual.headEtag, `"${entry.contentVersion}"`);
    }
    assert.equal(observed.empty.status, 404);
    assert.equal(observed.empty.code, "CONTENT_NOT_FOUND");
  } finally {
    await product.close();
    await rm(parent, { recursive: true, force: true });
  }
});


test("another tab's startup GC waits for an active installation to publish", async () => {
  const product = await openProduct();
  try {
    const {page, context} = product;
    await page.evaluate(() => {
      const original = FileSystemDirectoryHandle.prototype.getFileHandle;
      let first = true;
      FileSystemDirectoryHandle.prototype.getFileHandle = async function(...args) {
        if (first && args[1]?.create) {
          first = false;
          window.installPaused = true;
          await new Promise(resolve => { window.releaseInstall = resolve; });
        }
        return original.apply(this, args);
      };
      window.installResult = null;
      window.__loomrealmPwaQualification.reinstall().then(
        value => { window.installResult = {ok: true, ...value}; },
        error => { window.installResult = {ok: false, message: String(error)}; });
    });
    await page.waitForFunction(() => window.installPaused === true);
    const other = await context.newPage();
    await other.goto(page.url(), {waitUntil: 'domcontentloaded'});
    await page.waitForFunction(async () => {
      const locks = await navigator.locks.query();
      return locks.pending.some(lock => lock.name === 'loomrealm-pwa-installations-v4:maintenance:/' && lock.mode === 'exclusive');
    });
    assert.equal(await other.evaluate(() => document.documentElement.dataset.loomrealmProduct), 'starting');
    await page.evaluate(() => window.releaseInstall());
    await page.waitForFunction(() => window.installResult !== null);
    const installed = await page.evaluate(() => window.installResult);
    assert.equal(installed.ok, true, installed.message);
    await other.waitForFunction(() => document.documentElement.dataset.loomrealmProduct === 'ready');
    assert.equal(await other.evaluate(async id => (await fetch(`/_lr/v1/games/${id}/manifest`)).status, installed.installationId), 200);
  } finally { await product.close(); }
});

// Delay delivery of a real, already committed readonly transaction in the SW.
// The Window can still change the installation from a separate connection.
async function holdFirstRead(t, expectedFetches) {
  const product = await openProduct();
  t.after(() => product.close());
  const { page, context } = product;
  await waitForDemo(page);
  const worker = context.serviceWorkers()[0];
  const id = await page.evaluate(async () => (await window.__loomrealmPwaQualification.reinstall()).installationId);
  await worker.evaluate(expected => {
    self.paused = Promise.withResolvers();
    self.release = Promise.withResolvers();
    self.arrived = Promise.withResolvers();
    self.responses = [];
    const respond = FetchEvent.prototype.respondWith;
    FetchEvent.prototype.respondWith = function(value) {
      if (responses.push(value) === expected) arrived.resolve();
      return respond.call(this, value);
    };
    self.counts = { gets: 0, buckets: 0, directories: 0, files: 0, hashes: 0 };
    const listen = IDBTransaction.prototype.addEventListener;
    IDBTransaction.prototype.addEventListener = function(type, callback, options) {
      if (this.mode !== "readonly" || type !== "complete" || !this.objectStoreNames.contains("installations")) {
        return listen.call(this, type, callback, options);
      }
      IDBTransaction.prototype.addEventListener = listen;
      return listen.call(this, type, async event => {
        paused.resolve();
        await release.promise;
        callback.call(this, event);
      }, options);
    };
    for (const [proto, method, key] of [
      [IDBObjectStore.prototype, "get", "gets"],
      [FileSystemDirectoryHandle.prototype, "getDirectoryHandle", "directories"],
      [FileSystemDirectoryHandle.prototype, "getFileHandle", "files"],
      [SubtleCrypto.prototype, "digest", "hashes"],
    ]) {
      const original = proto[method];
      proto[method] = function(...args) {
        counts[key === "gets" && this.name === "content" ? "buckets" : key]++;
        return original.apply(this, args);
      };
    }
  }, expectedFetches);
  await page.evaluate(id => {
    window.base = "/_lr/v1/games/" + id;
    window.firstRead = fetch(base + "/manifest").then(response => response.status);
  }, id);
  await worker.evaluate(() => paused.promise);
  return { page, worker, id };
}

test("Content bursts batch index reads, retain per-request checks, cancellation and queue beyond 32 active requests",
  { timeout: 30000 }, async t => {
    const { page, worker } = await holdFirstRead(t, 32);
    await page.evaluate(() => {
      const url = base + "/databases/Demo/$db/resources/resource.demo/hello.txt";
      window.controller = new AbortController();
      window.results = Promise.allSettled(Array.from({ length: 31 }, async (_, i) => {
        const options = i === 0 ? { signal: controller.signal } : i === 1 ? { method: "HEAD" }
          : i === 2 ? { headers: { "If-None-Match": "*" } } : {};
        const response = await fetch(i === 3 ? url + ".missing" : url, options);
        return [response.status, await response.text()];
      }));
    });
    await worker.evaluate(() => arrived.promise);
    await page.evaluate(() => {
      window.queued = fetch(base + "/manifest").then(response => response.status);
      controller.abort();
    });
    await worker.evaluate(async () => { release.resolve(); await Promise.all(responses); });
    const results = await page.evaluate(async () => (await window.results).map(r =>
      r.status === "rejected" ? r.reason.name : r.value));
    assert.equal(await page.evaluate(() => firstRead), 200);
    assert.equal(results[0], "AbortError");
    assert.deepEqual(results[1], [200, ""]);
    assert.deepEqual(results[2], [304, ""]);
    assert.equal(results[3][0], 404);
    assert.equal(results.filter(([status, body]) => status === 200 && body === "LoomRealm PWA").length, 27);
    assert.equal(await page.evaluate(() => queued), 200);
    assert.equal(await page.evaluate(async () => (await fetch(base + "/manifest")).status), 200);
    const counts = await worker.evaluate(() => self.counts);
    assert.ok(counts.gets <= 4 && counts.buckets <= 5, JSON.stringify(counts));
    assert.deepEqual([counts.directories, counts.files, counts.hashes], [4, 33, 33]);
  });

test("a late fetch cannot join a pre-retirement snapshot even before its completion callback",
  { timeout: 30000 }, async t => {
    const { page, worker, id } = await holdFirstRead(t, 3);
    await page.evaluate(async id => {
      // A different installation must not queue behind the paused transaction.
      const other = await fetch("/_lr/v1/games/" + window.__loomrealmPwa.installationId + "/manifest");
      if (other.status !== 200) throw Error("Other installation unavailable");
      const db = await new Promise((resolve, reject) => {
        const open = indexedDB.open("loomrealm-pwa-installations-v4", 1);
        open.onsuccess = () => resolve(open.result);
        open.onerror = () => reject(open.error);
      });
      const tx = db.transaction("installations", "readwrite");
      const store = tx.objectStore("installations");
      const get = store.get(id);
      get.onsuccess = () => store.put({ ...get.result, state: "invalid" });
      await new Promise((resolve, reject) => { tx.oncomplete = resolve; tx.onabort = () => reject(tx.error); });
      db.close();
    }, id);
    // Wait for the late fetch to reach the SW before releasing the old read.
    await page.evaluate(() => {
      window.late = fetch(base + "/databases/Demo/$db/records/struct.demo/config").then(r => r.status);
    });
    await worker.evaluate(async () => { await arrived.promise; release.resolve(); });
    assert.deepEqual(await page.evaluate(() => Promise.all([firstRead, late])), [200, 409]);
    assert.equal(await page.evaluate(async () => (await fetch(base + "/manifest")).status), 409);
    await page.evaluate(id => window.__loomrealmPwaQualification.uninstall(id), id);
    assert.equal(await page.evaluate(async () => (await fetch(base + "/manifest")).status), 404);
  });

test("Content retries after IDB and OPFS faults and limits retained directories across installs", async t => {
  const product = await openProduct();
  t.after(() => product.close());
  const { page, context } = product;
  await waitForDemo(page);
  const worker = context.serviceWorkers()[0];
  await worker.evaluate(() => {
    function failOnce(proto, method, when) {
      const original = proto[method];
      proto[method] = function(...args) {
        if (!when(...args)) return original.apply(this, args);
        proto[method] = original;
        throw new Error("injected " + method + " failure");
      };
    }
    failOnce(IDBFactory.prototype, "open", name => name === "loomrealm-pwa-installations-v4");
    failOnce(IDBObjectStore.prototype, "get", () => true);
    // A failed invalidation write leaves the publication unchanged. The next
    // lookup must retry the directory open, not reuse the rejected promise.
    failOnce(FileSystemDirectoryHandle.prototype, "getDirectoryHandle", name => name === "packs");
    failOnce(IDBDatabase.prototype, "transaction", (_, mode) => mode === "readwrite");
    self.opens = 0;
    const root = StorageManager.prototype.getDirectory;
    StorageManager.prototype.getDirectory = function() { opens++; return root.call(this); };
  });
  const statuses = await page.evaluate(async () => {
    const install = async () => "/_lr/v1/games/" + (await window.__loomrealmPwaQualification.reinstall()).installationId + "/manifest";
    const first = await install();
    const statuses = [];
    for (let i = 0; i < 5; i++) statuses.push((await fetch(first)).status);
    let last;
    for (let i = 0; i < 8; i++) {
      last = await install();
      statuses.push((await fetch(last)).status);
    }
    statuses.push((await fetch(last)).status, (await fetch(first)).status);
    return statuses;
  });
  assert.deepEqual(statuses, [500, 500, 500, ...Array(12).fill(200)]);
  assert.equal(await worker.evaluate(() => opens), 11); // failure, retry, eight roots, evicted first
});
