import { changedScopes, discoverTests, testPlan } from "../scripts/ci/test-plan.mjs";
import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import test from "node:test";
import { classifyPaths, requiresBrowser } from "../scripts/ci/impact.mjs";

const root = new URL("../", import.meta.url);
const read = async (relative) => (await readFile(new URL(relative, root), "utf8")).replaceAll("\r\n", "\n");

test("active workflow surface is compact and product-neutral", async () => {
  const files = (await readdir(new URL(".github/workflows/", root))).sort();
  assert.deepEqual(files, ["ci.yml", "deploy-pages.yml", "full-qualification.yml", "release-beta.yml"]);
  assert.ok(files.every((name) => !/^m\d+/i.test(name)));
  for (const former of ["runner-diagnostics.yml", "deploy-pokeman-staging.yml", "pokeman-staging-qualification.yml"]) {
    assert.ok(!files.includes(former));
  }
});

test("PokeMan PWA ownership is recorded outside LoomRealm", async () => {
  const migration = await read("doc/30-implementation/pokeman-pwa-migration.md");
  assert.match(migration, /lithdoo-labs\/pokeman/);
  assert.match(migration, /pwa-staging\.yml/);
  assert.match(migration, /lab-server\/projects\/pwa-runner/);
});

test("impact routing exposes only framework capabilities and fails closed", () => {
  assert.deepEqual(classifyPaths(["doc/20-modules/main-system/README.md"]), {
    code: false,
    core: false,
    content: false,
    presentation: false,
    schema: false,
    pwa: false,
    dialogue: false,
    desktop: false,
    windows: false,
    docs: true,
  });

  const foundation = classifyPaths(["packages/foundation/src/index.ts"]);
  for (const key of ["code", "core", "content", "presentation", "schema", "pwa", "dialogue", "desktop", "windows"]) {
    assert.equal(foundation[key], true, `foundation must affect ${key}`);
  }
  assert.equal("map" in foundation, false);
  assert.equal("battle" in foundation, false);

  const dialogue = classifyPaths(["game-libs/rpg-dialogue/src/index.ts"]);
  assert.equal(dialogue.dialogue, true);
  assert.equal(dialogue.core, false);
  assert.equal(dialogue.presentation, true);
  assert.equal(requiresBrowser(dialogue), true);

  const importer = classifyPaths(["tools/fixtures/essentials-v21.1/lib/source/reader.mjs"]);
  assert.equal(importer.core, true);
  assert.equal(importer.content, true);
  assert.equal(requiresBrowser(importer), false);

  const unknown = classifyPaths(["new-runtime-surface.bin"]);
  assert.equal(unknown.code, true);
  assert.equal(unknown.core, true);
  assert.equal(unknown.desktop, true);
  assert.equal(unknown.windows, true);
});

test("daily CI has one fail-closed summary and no Map or Battle product lane", async () => {
  const ci = await read(".github/workflows/ci.yml");
  const runner = await read("scripts/ci/run-capability.mjs");
  const manifest = await read("package.json");
  assert.match(ci, /name: CI \/ summary/);
  assert.match(ci, /require_success "\$LINUX_REQUIRED" "\$LINUX_RESULT"/);
  assert.match(ci, /require_success "\$BROWSER_REQUIRED" "\$BROWSER_RESULT"/);
  assert.match(ci, /needs\.impact\.outputs\.dialogue.*\x27dialogue\x27/);
  for (const source of [ci, runner, manifest]) {
    assert.doesNotMatch(source, /@loomrealm-game\/(?:map|battle|tile-presentation)/);
    assert.doesNotMatch(source, /run-capability\.mjs (?:map|battle)/);
  }
  const plan = await testPlan(["core"]);
  assert.ok(plan.minimal);
  assert.ok(plan.tests.includes("test/repository-governance.test.mjs"));
  assert.match(runner, /node\("examples\/minimal-consumer\/index\.mjs"\)/);
  const execution = await read("scripts/release/workspace-packages.mjs");
  assert.match(execution, /shell: false/);
  assert.match(runner, /node\(corepackCli, "npm", \.\.\.args\)/);
  assert.doesNotMatch(ci, /--no-sandbox|ELECTRON_DISABLE_SANDBOX/);
});

test("full qualification remains framework-only", async () => {
  const workflow = await read(".github/workflows/full-qualification.yml");
  assert.match(workflow, /node: \[20, 24\]/);
  assert.match(workflow, /runs-on: windows-latest/);
  assert.match(workflow, /d863beab3c59c3bd4f271514a228fa8fee0bf5b6/);
  assert.match(workflow, /chmod 4755/);
  assert.match(workflow, /LOOMREALM_CHROMIUM_PATH/);
  assert.doesNotMatch(workflow, /exact_essentials|OFFICIAL_ARCHIVE_IDENTITY|map-build/);
  assert.doesNotMatch(workflow, /@loomrealm-game\/(?:map|battle|tile-presentation)/);
  assert.doesNotMatch(workflow, /--no-sandbox|ELECTRON_DISABLE_SANDBOX/);
});

test("regression discovers every workspace, contract and fixture test exactly once", async () => {
  const { discoverWorkspaces, internalDependencies } = await import("../scripts/release/workspace-packages.mjs");
  const workspaces = await discoverWorkspaces();
  const byName = new Map(workspaces.map(w => [w.name, w]));
  const expected = [...await discoverTests("test"), ...await discoverTests("tools/fixtures")];
  const full = await testPlan(["regression"]);
  assert.ok(full.minimal);
  for (const w of workspaces) {
    if (!w.manifest.scripts?.build) continue;
    const index = full.builds.indexOf(w.relativeDirectory);
    assert.ok(index >= 0, w.name);
    for (const name of internalDependencies(w, byName)) {
      const dependency = full.builds.indexOf(byName.get(name).relativeDirectory);
      assert.ok(dependency >= 0 && dependency < index, name + " before " + w.name);
    }
    expected.push(...await discoverTests(w.relativeDirectory + "/test"));
  }
  assert.equal(new Set(full.builds).size, full.builds.length);
  assert.deepEqual([...full.tests, ...full.e2e].sort(), expected.sort());
  assert.ok(full.tests.includes("apps/pwa/test/frame-targeted-presentation.test.mjs"));
  assert.ok(full.e2e.every(file => file.includes(".e2e.test.")));
  assert.ok(full.tests.every(file => !file.includes(".e2e.test.")));
  const union = await testPlan(["regression", "core", "pwa", "session-events", "pwa-unit", "stability"]);
  assert.deepEqual(union, full);
  const linux = await testPlan(["full-linux"]);
  const desktop = await testPlan(["desktop"]);
  assert.ok(linux.release);
  assert.ok(!linux.tests.includes("test/m15-boundary.test.mjs"));
  assert.deepEqual([...new Set([...linux.tests, ...linux.e2e, ...desktop.tests])].sort(), expected);
});

test("explicit scopes, change routing and stability selection never silently run an empty suite", async () => {
  assert.deepEqual(changedScopes(["doc/guide.md"]), ["docs"]);
  assert.deepEqual(changedScopes(["apps/pwa/src/installer.ts"]), ["pwa"]);
  for (const paths of [[], ["unknown.file"], ["packages/fsdb/src/example.ts"]]) {
    const scopes = changedScopes(paths);
    for (const name of ["core", "content", "presentation", "pwa", "dialogue", "schema-form", "desktop"]) {
      assert.ok(scopes.includes(name), name);
    }
  }
  const stress = await testPlan(["stability"]);
  assert.ok(stress.stressTests.includes("apps/pwa/test/provisioning-bridges.test.mjs"));
  assert.ok(stress.stressE2e.includes("apps/pwa/test/bundle-download.e2e.test.mjs"));
  assert.equal(stress.tests.length + stress.e2e.length, 0);
  const unit = await testPlan(["pwa-unit", "stability"]);
  assert.ok(unit.tests.includes("apps/pwa/test/provisioning-bridges.test.mjs"));
  assert.deepEqual(unit.stressTests, []);
  assert.deepEqual(unit.stressE2e, stress.stressE2e);
  assert.equal((await testPlan(["pwa"], { quick: true })).filter, "quick");
  await assert.rejects(testPlan(["not-a-scope"]), /Unknown/);
  await assert.rejects(testPlan([]), /at least one/);
});
