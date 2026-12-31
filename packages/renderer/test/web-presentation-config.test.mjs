import assert from "node:assert/strict";
import test from "node:test";
import {
  prepareWebPresentationV1,
  validateWebPresentationConfigV1,
} from "../dist/internal/web-presentation-config.js";

const version = `sha256:${"a".repeat(64)}`;
const valid = {
  formatVersion: 1,
  scripts: [{ databasePath: "content", namespace: "presentation", key: "scripts/main.js" }],
  styles: [{ databasePath: "content", namespace: "presentation", key: "styles/main.css" }],
};

test("Web Presentation Config v1 accepts only its closed frozen shape", () => {
  assert.deepEqual(validateWebPresentationConfigV1(valid), valid);
  for (const candidate of [
    null,
    {},
    { ...valid, formatVersion: 2 },
    { ...valid, extra: true },
    { ...valid, scripts: [{ databasePath: "content", namespace: "presentation", key: "a.js", extra: true }] },
    { ...valid, scripts: [{ databasePath: "content", namespace: "presentation", key: "a.js" }, { databasePath: "content", namespace: "presentation", key: "a.js" }] },
    { ...valid, styles: [{ databasePath: "content", namespace: "presentation", key: "a.css" }, { databasePath: "content", namespace: "presentation", key: "a.css" }] },
  ]) assert.throws(() => validateWebPresentationConfigV1(candidate));
  assert.throws(() => validateWebPresentationConfigV1({
    ...valid,
    scripts: [{ namespace: "presentation", key: "a.js" }],
  }));
  assert.throws(() => validateWebPresentationConfigV1({
    ...valid,
    scripts: [{ databasePath: "GameData/", namespace: "presentation", key: "a.js" }],
  }));
  assert.deepEqual(validateWebPresentationConfigV1({
    ...valid,
    scripts: [
      { databasePath: "GameData", namespace: "CON", key: "icons/a*.js" },
      { databasePath: "ModData", namespace: "CON", key: "icons/a*.js" },
    ],
  }).scripts.map((ref) => ref.databasePath), ["GameData", "ModData"]);
});

test("validation completes before prepared Content resolution begins", async () => {
  let calls = 0;
  let reads = 0;
  for (const candidate of [
    { ...valid, unknown: true },
    { ...valid, scripts: Array(1) },
    { ...valid, get scripts() { reads++; return valid.scripts; } },
    { ...valid, scripts: [{ ...valid.scripts[0], get key() { reads++; return "unused"; } }] },
    { ...valid, scripts: Object.defineProperty([], "0", { enumerable: true, get() { reads++; return valid.scripts[0]; } }) },
  ]) {
    await assert.rejects(prepareWebPresentationV1(candidate, async () => {
      calls += 1;
      throw new Error("must not run");
    }));
  }
  assert.equal(reads, 0);
  assert.equal(calls, 0);
});

test("a long bootstrap queue preserves order and drains started work before failure", async () => {
  const refs = (type) => Array.from({ length: 37 }, (_, index) => ({ ...valid.scripts[0], key: index + "." + type }));
  const config = { formatVersion: 1, styles: refs("css"), scripts: refs("js") };
  let active = 0, peak = 0;
  const resolve = async ref => {
    peak = Math.max(peak, ++active);
    await new Promise(done => setImmediate(done));
    active--;
    return { contentVersion: version, mime: ref.key.endsWith("js") ? "text/javascript" : "text/css", browserSource: ref.key };
  };
  const prepared = await prepareWebPresentationV1(config, resolve);
  assert.ok(peak > 0 && peak <= 32);
  for (const list of ["scripts", "styles"]) {
    assert.deepEqual(prepared[list].map(item => item.key), config[list].map(item => item.key));
  }
  await assert.rejects(prepareWebPresentationV1(config, async ref => {
    if (ref.key === "1.css") throw Error("invalid asset");
    return resolve(ref);
  }), /invalid asset/);
  assert.equal(active, 0);
});

test("preparation fixes declaration order, versions and exact MIME essence", async () => {
  const config = {
    formatVersion: 1,
    scripts: [
      { databasePath: "content", namespace: "presentation", key: "scripts/first.js" },
      { databasePath: "content", namespace: "presentation", key: "scripts/second.js" },
    ],
    styles: [
      { databasePath: "content", namespace: "presentation", key: "styles/first.css" },
      { databasePath: "content", namespace: "presentation", key: "styles/second.css" },
    ],
  };
  const prepared = await prepareWebPresentationV1(config, async (ref) => ({
    contentVersion: version,
    mime: ref.key.endsWith(".js") ? "text/javascript; charset=utf-8" : "text/css; charset=utf-8",
    browserSource: `private:${ref.key}`,
  }));
  assert.deepEqual(prepared.scripts.map(({ key }) => key), ["scripts/first.js", "scripts/second.js"]);
  assert.deepEqual(prepared.styles.map(({ key }) => key), ["styles/first.css", "styles/second.css"]);

  await assert.rejects(prepareWebPresentationV1(valid, async (ref) => ({
    contentVersion: version,
    mime: ref.key.endsWith(".js") ? "application/javascript" : "text/css",
    browserSource: "private:value",
  })));
  await assert.rejects(prepareWebPresentationV1(valid, async (ref) => ({
    contentVersion: version,
    mime: ref.key.endsWith(".js") ? "text/javascript" : "text/plain",
    browserSource: "private:value",
  })));
  await assert.rejects(prepareWebPresentationV1(valid, async (ref) => ({
    contentVersion: version,
    mime: ref.key.endsWith(".js") ? "text/javascript;" : "text/css",
    browserSource: "private:value",
  })));
});
