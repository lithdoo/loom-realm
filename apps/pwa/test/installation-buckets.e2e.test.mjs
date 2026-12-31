import test from "node:test";
import assert from "node:assert/strict";
import { bucketNumber, findContent, restoreContent, splitContent } from "../dist/types/content-buckets.js";
import { openProduct, waitForDemo } from "./helpers/browser.mjs";

test("bucket collisions preserve full identities and publication order", () => {
  const entries = [{ kind: "manifest" }];
  for (let i = 0; i < 512; i++) {
    entries.push({ kind: "resource", databasePath: "demo/" + i, namespace: "resource.demo", key: "a/b" });
  }
  const { buckets, sizes } = splitContent(entries);
  const ordered = [...buckets.values()].sort((a, b) => a.number - b.number);
  assert.ok(ordered.some(bucket => bucket.items.length > 1));
  for (const entry of entries) assert.equal(findContent(buckets.get(bucketNumber(entry)), entry), entry);
  assert.deepEqual(restoreContent(sizes, ordered), entries);
  assert.equal(restoreContent(sizes, ordered.slice(1)), null);
  ordered[0].items[0].position = ordered[1].items[0].position;
  assert.equal(restoreContent(sizes, ordered), null);
});

async function openStorage(t) {
  const product = await openProduct();
  t.after(() => product.close());
  await waitForDemo(product.page);
  await product.page.evaluate(async () => {
    window.resultOf = q => new Promise((resolve, reject) => {
      q.onsuccess = () => resolve(q.result);
      q.onerror = () => reject(q.error);
    });
    window.db = await resultOf(indexedDB.open("loomrealm-pwa-installations-v4", 1));
    window.inspectRows = async id => {
      const tx = db.transaction(["installations", "launch", "content"]);
      const [meta, launch, buckets] = await Promise.all([
        resultOf(tx.objectStore("installations").get(id)),
        resultOf(tx.objectStore("launch").count(id)),
        resultOf(tx.objectStore("content").count(IDBKeyRange.bound([id], [id, 255]))),
      ]);
      return [meta?.state ?? null, launch, buckets];
    };
  });
  return product.page;
}

test("publication rolls back all stores on a synchronous write failure", async t => {
  const page = await openStorage(t);
  const result = await page.evaluate(async () => {
    const add = IDBObjectStore.prototype.add;
    let id, buckets = 0, failure, aborted = false;
    IDBObjectStore.prototype.add = function(value, ...keys) {
      if (this.name === "installations") id = value.installationId;
      if (this.name === "content" && ++buckets === 2) {
        this.transaction.addEventListener("abort", () => { aborted = true; });
        throw Error("injected bucket write failure");
      }
      return add.call(this, value, ...keys);
    };
    try { await window.__loomrealmPwaQualification.reinstall(); }
    catch (error) { failure = error.message; }
    finally { IDBObjectStore.prototype.add = add; }
    return { failure, aborted, rows: await inspectRows(id) };
  });
  assert.deepEqual(result, { failure: "injected bucket write failure", aborted: true, rows: [null, 0, 0] });
});

test("missing launch data invalidates the installation across executable and Content routes", async t => {
  const page = await openStorage(t);
  const result = await page.evaluate(async () => {
    const { installationId: id } = await window.__loomrealmPwaQualification.reinstall();
    const module = "/_lr/internal/executables/" + id + "/subsystems/demo.mjs";
    const initial = await fetch(module);
    await resultOf(db.transaction("launch", "readwrite").objectStore("launch").delete(id));
    const missing = await fetch(module);
    const content = await fetch("/_lr/v1/games/" + id + "/manifest");
    return [initial.status, missing.status, (await missing.json()).code, content.status];
  });
  assert.deepEqual(result, [200, 422, "CONTENT_INTEGRITY_FAILED", 409]);
});

test("missing published bucket invalidates only its own installation", async t => {
  const page = await openStorage(t);
  const result = await page.evaluate(async () => {
    const { installationId: id } = await window.__loomrealmPwaQualification.reinstall();
    const status = async id => (await fetch("/_lr/v1/games/" + id + "/manifest")).status;
    const initial = await status(id);
    const tx = db.transaction("content", "readwrite");
    const store = tx.objectStore("content");
    const buckets = await resultOf(store.getAll(IDBKeyRange.bound([id], [id, 255])));
    const manifest = buckets.find(b => b.items.some(({ entry }) => entry.kind === "manifest"));
    await resultOf(store.delete([id, manifest.number]));
    return [initial, await status(id), await status(id), await status(window.__loomrealmPwa.installationId)];
  });
  assert.deepEqual(result, [200, 422, 409, 200]);
});

test("cleanup abort keeps all rows retired until retry and leaves adjacent installations alone", async t => {
  const page = await openStorage(t);
  const result = await page.evaluate(async () => {
    const control = window.__loomrealmPwaQualification;
    const { installationId: id } = await control.reinstall();
    const before = await inspectRows(id);
    const remove = IDBObjectStore.prototype.delete;
    let failed = false;
    IDBObjectStore.prototype.delete = function(key) {
      const q = remove.call(this, key);
      if (this.name === "launch") this.transaction.abort();
      return q;
    };
    try { await control.uninstall(id); }
    catch { failed = true; }
    finally { IDBObjectStore.prototype.delete = remove; }
    const interrupted = await inspectRows(id);
    await control.uninstall(id);
    return { before, failed, interrupted, after: await inspectRows(id), other: await inspectRows(window.__loomrealmPwa.installationId) };
  });
  assert.equal(result.failed, true);
  assert.ok(result.before[2] > 0);
  assert.deepEqual(result.interrupted, ["invalid", 1, result.before[2]]);
  assert.deepEqual(result.after, [null, 0, 0]);
  assert.deepEqual(result.other, result.before);
});

test("an undeletable orphan does not block startup or cleanup of its neighbors", async t => {
  const page = await openStorage(t);
  const result = await page.evaluate(async () => {
    const control = window.__loomrealmPwaQualification;
    const active = window.__loomrealmPwa.installationId;
    const tx = db.transaction("installations", "readwrite");
    for (const id of ["locked", "next"]) {
      tx.objectStore("installations").add({
        owner: "/", installationId: id, rootId: id, generation: id,
        state: "staging", createdAt: 0, persistence: "denied",
      });
    }
    await new Promise((resolve, reject) => { tx.oncomplete = resolve; tx.onabort = reject; });
    const remove = FileSystemDirectoryHandle.prototype.removeEntry;
    FileSystemDirectoryHandle.prototype.removeEntry = function(name, options) {
      if (name === "locked") throw new DOMException("busy", "NoModificationAllowedError");
      return remove.call(this, name, options);
    };
    try { await control.restart(); }
    finally { FileSystemDirectoryHandle.prototype.removeEntry = remove; }
    const interrupted = [(await inspectRows("locked"))[0], (await inspectRows("next"))[0]];
    await control.restart();
    return [interrupted, (await inspectRows("locked"))[0], window.__loomrealmPwa.installationId === active];
  });
  assert.deepEqual(result, [["invalid", null], null, true]);
});

test("startup GC leaves foreign products and old resumable transfers untouched", async t => {
  const page = await openStorage(t);
  const states = await page.evaluate(async () => {
    const tx = db.transaction("installations", "readwrite");
    const rows = [
      { owner: "/neighbor/", state: "invalid" },
      { owner: "/neighbor/", state: "staging", resume: { scope: "/neighbor/", bundleId: "paused" } },
      { owner: "/", state: "staging", resume: { scope: "/", bundleId: "resumable" } },
    ];
    const ids = rows.map(row => {
      const id = crypto.randomUUID();
      tx.objectStore("installations").add({
        ...row, installationId: id, rootId: id, generation: id, createdAt: 0, persistence: "denied",
      });
      return id;
    });
    await new Promise((resolve, reject) => { tx.oncomplete = resolve; tx.onabort = reject; });
    await window.__loomrealmPwaQualification.restart();
    return Promise.all(ids.map(async id => (await inspectRows(id))[0]));
  });
  assert.deepEqual(states, ["invalid", "staging", "staging"]);
});
