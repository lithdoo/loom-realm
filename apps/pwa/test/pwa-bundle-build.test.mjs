import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { buildPwaBundle, readPwaRelease, validatePwaBundlePayload } from "../scripts/build-bundle.mjs";

const fixture = () => ({
  formatVersion: 1,
  gameEntryText: JSON.stringify({
    formatVersion: 1,
    initial: { subsystem: "demo", input: {} },
    subsystems: [{ key: "demo" }],
  }),
  launchManifestText: JSON.stringify({
    formatVersion: 1,
    subsystems: [{ key: "demo", module: "subsystems/demo.mjs" }],
  }),
  presentation: { formatVersion: 1, scripts: [], styles: [] },
  executables: [{
    logicalModule: "subsystems/demo.mjs",
    mime: "text/javascript",
    source: "export default () => ({ async frame() { return { type: 'completed' }; } });",
  }],
  content: [{
    databasePath: "Demo",
    kind: "record",
    namespace: "struct.demo",
    key: "config",
    mime: "application/json",
    encoding: "base64",
    body: "eyJvayI6dHJ1ZX0=",
  }],
});

test("generic PWA bundle input rejects malformed manifests, duplicate identities, and invalid encodings", () => {
  assert.doesNotThrow(() => validatePwaBundlePayload(fixture()));
  const missingView = fixture();
  missingView.presentation.scripts.push({ databasePath: "Demo", namespace: "view", key: "ui.js" });
  assert.throws(() => validatePwaBundlePayload(missingView), /presentation resource/);
  assert.throws(() => validatePwaBundlePayload({ ...fixture(), presentation: {} }));
  const duplicate = fixture();
  duplicate.content.push({ ...duplicate.content[0] });
  assert.throws(() => validatePwaBundlePayload(duplicate), /Duplicate PWA Content identity/);
  const otherDatabase = fixture();
  otherDatabase.content.push({ ...otherDatabase.content[0], databasePath: "ModData" });
  assert.doesNotThrow(() => validatePwaBundlePayload(otherDatabase));
  const invalidPath = fixture();
  invalidPath.content[0].databasePath = "Demo/";
  assert.throws(() => validatePwaBundlePayload(invalidPath), /Invalid databasePath/);
  for (const key of [123, null, { key: "config" }]) {
    const typed = fixture();
    typed.content[0].key = key;
    assert.throws(() => validatePwaBundlePayload(typed), /content\[0\]\.key must be a non-empty string/);
  }
  const missingKey = fixture();
  delete missingKey.content[0].key;
  assert.throws(() => validatePwaBundlePayload(missingKey), /content\[0\]\.key must be a non-empty string/);
  const numericPath = fixture();
  numericPath.content[0].databasePath = 123;
  assert.throws(() => validatePwaBundlePayload(numericPath), /content\[0\]\.databasePath must be a non-empty string/);
  const ordinary = fixture();
  ordinary.content[0].namespace = "CON";
  ordinary.content[0].key = "icon*";
  assert.doesNotThrow(() => validatePwaBundlePayload(ordinary));
  const nestedResource = fixture();
  nestedResource.content[0].kind = "resource";
  nestedResource.content[0].namespace = "resource.images";
  nestedResource.content[0].key = "ui/icons/potion*";
  nestedResource.content[0].mime = "image/png";
  assert.doesNotThrow(() => validatePwaBundlePayload(nestedResource));
  const invalidEncoding = fixture();
  invalidEncoding.content[0].body = "not base64!";
  assert.throws(() => validatePwaBundlePayload(invalidEncoding), /canonical base64/);
  const invalidManifest = fixture();
  invalidManifest.gameEntryText = "not json";
  assert.throws(() => validatePwaBundlePayload(invalidManifest), /gameEntryText/);
});

test("generic PWA builder emits an app-scoped installation bundle without product-specific code", async () => {
  const temp = await mkdtemp(join(tmpdir(), "loomrealm-pwa-bundle-"));
  try {
    const input = join(temp, "input.json");
    const outputDir = join(temp, "output");
    await writeFile(input, JSON.stringify(fixture()));
    const result = await buildPwaBundle({
      bundlePath: input,
      appId: "fixture-game",
      basePath: "/pwa/fixture-game/",
      outputDir,
    });
    assert.equal(result.appId, "fixture-game");
    assert.equal(result.basePath, "/pwa/fixture-game/");
    assert.match(result.bundleId, /^loomrealm-pwa-v3-[0-9a-f]{64}$/);
    const generation = JSON.parse(await readFile(join(outputDir, "generation.json"), "utf8"));
    assert.equal(generation.basePath, "/pwa/fixture-game/");
    assert.equal(generation.appId, "fixture-game");
    const { index: bundle } = await readPwaRelease(outputDir);
    assert.equal(bundle.version, 3);
    assert.equal(bundle.content[0].body, undefined);
    const item = bundle.content[0];
    const bytes = await readFile(join(outputDir, "packs", item.pack + ".bin"));
    assert.deepEqual(bytes.subarray(item.offset, item.offset + item.size), Buffer.from(fixture().content[0].body, "base64"));
    await assert.rejects(readFile(join(outputDir, "installation-bundle.json")), { code: "ENOENT" });
    for (const file of ["index.html", "window.js", "service-worker.js", "session-worker.js", "worker-runner.js"]) {
      const content = await readFile(join(outputDir, file), "utf8");
      assert.ok(content.length > 0, "missing " + file);
    }
    const launch = JSON.parse(await readFile(join(outputDir, "installation-launch.json"), "utf8"));
    assert.equal(launch.bundleId, result.bundleId);
    assert.equal(launch.presentation, undefined);
    assert.deepEqual(bundle.presentation, fixture().presentation);
    const windowSource = await readFile(join(outputDir, "window.js"), "utf8");
    assert.doesNotMatch(windowSource, /installation-bundle\.json|lr-bundle-parts|lr-part-|loomrealm-pwa-downloads|installFixture|decodeBlob/);
    assert.match(windowSource, /installation-launch\.json/);
    assert.doesNotMatch(windowSource, /PokeMan|pokeman/);
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
});
