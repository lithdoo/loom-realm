import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { discoverWorkspaces, internalDependencies, repoRoot, topologicalSort } from "../release/workspace-packages.mjs";
import { classifyPaths } from "./impact.mjs";

export async function discoverTests(directory) {
  const result = [];
  async function walk(dir) {
    for (const entry of await readdir(join(repoRoot, dir), { withFileTypes: true })) {
      const file = dir + "/" + entry.name;
      if (entry.isDirectory() && !["node_modules", "dist", ".git"].includes(entry.name)) await walk(file);
      if (entry.isFile() && /\.test\.[cm]?js$/.test(file)) result.push(file);
    }
  }
  await walk(directory);
  if (!result.length) throw Error("Empty test tree: " + directory);
  return result.sort();
}

export function changedScopes(paths) {
  const impact = classifyPaths(paths);
  const scopes = [];
  if (impact.core) scopes.push("core");
  if (impact.content) scopes.push("content");
  if (impact.presentation) scopes.push("presentation");
  if (impact.schema) scopes.push("schema-form");
  if (impact.dialogue) scopes.push("dialogue");
  if (impact.desktop) scopes.push("desktop");
  if (impact.pwa) scopes.push("pwa");
  if (impact.docs && paths.length) scopes.push("docs");
  return scopes;
}

const isE2E = path => /\.e2e\.test\.[cm]?js$/.test(path);
const desktopBoundary = "test/m15-boundary.test.mjs";
const desktop = "apps/desktop";
const pwa = "apps/pwa";
const controls = "game-libs/game-common-controls";
const hostra = "packages/game-launcher-hostra";
const launcher = "packages/game-launcher-pwa";
const fsdbHttp = "packages/fsdb-http";

// Scopes select evidence, never invoke one another's npm scripts. Resolve the
// union before compiling so an overlapping scope cannot rebuild or retest.
export async function testPlan(requested, { quick = false } = {}) {
  if (!requested.length) throw Error("Expected at least one test scope");
  const workspaces = await discoverWorkspaces();
  const projects = workspaces.filter(w => w.manifest.scripts?.build);
  const dirs = projects.map(w => w.relativeDirectory);
  const framework = dirs.filter(d => d.startsWith("packages/") || d === desktop);
  const suites = new Set(), files = new Set(), builds = new Set(), packs = new Set();
  let minimal = false, packedHostra = false, release = false, docs = false;
  const trees = new Map();
  const tree = dir => {
    if (!trees.has(dir)) trees.set(dir, discoverTests(dir));
    return trees.get(dir);
  };
  const build = (...dirs) => dirs.forEach(dir => builds.add(dir));
  const add = (...paths) => paths.forEach(file => files.add(file));
  const pack = (...names) => names.forEach(name => packs.add("@loomrealm/" + name));
  const packages = async (...dirs) => {
    build(...dirs);
    for (const dir of dirs) add(...await tree(dir + "/test"));
  };
  const contracts = async (...prefixes) => {
    for (const prefix of prefixes) add(...await tree("test/" + prefix));
  };
  const include = async (...names) => {
    for (const name of names) {
      if (suites.has(name)) continue;
      suites.add(name);
      switch (name) {
        case "build": build(...dirs); break;
        case "build-pwa": build(pwa); break;
        case "docs": docs = true; break;
        case "compat":
          await packages(...framework);
          minimal = true;
          break;
        case "core":
          await include("compat");
          build(controls);
          add("test/repository-governance.test.mjs", "test/ci-architecture.test.mjs", "test/m11-boundary.test.mjs");
          await contracts("game-common-controls-input-v1", "render-update-v1", "viewport-state-v1", "shared-state-v1", "session-events-v1");
          break;
        case "fixtures":
          build(fsdbHttp);
          add(...await tree("tools/fixtures"));
          break;
        case "content":
          await include("fixtures");
          await packages("packages/fsdb", fsdbHttp);
          build("packages/renderer", "packages/subsystem");
          add("test/m12-boundary.test.mjs", "test/ci-architecture.test.mjs");
          pack("fsdb", "fsdb-http");
          break;
        case "presentation":
          build(desktop);
          await packages("packages/renderer");
          await contracts("web-presentation-v2", "viewport-state-v1");
          add("test/m13-boundary.test.mjs");
          await include("controls");
          pack("renderer");
          break;
        case "controls":
          await packages(controls);
          build("packages/renderer", "packages/subsystem");
          await contracts("game-controls-input-v1", "game-common-controls-input-v1", "game-control-ports-v1");
          break;
        case "schema-form":
        case "dialogue": {
          const lib = name === "dialogue" ? "rpg-dialogue" : name;
          await packages("game-libs/" + lib);
          await contracts(lib + "-v1");
          packs.add("@loomrealm-game/" + lib);
          break;
        }
        case "pwa-unit":
          build(pwa);
          add(...(await tree(pwa + "/test")).filter(file => !isE2E(file)));
          break;
        case "pwa":
          await packages(pwa, launcher);
          await contracts("frame-targeted-presentation-v1", "session-events-v1");
          break;
        case "session-events":
          await include("pwa");
          await packages("packages/session-events", "packages/subsystem", "packages/main", hostra);
          break;
        case "shared-state":
          await packages("packages/shared-state", "packages/session-events", "packages/game-package",
            launcher, "packages/subsystem", "packages/main", hostra);
          await contracts("shared-state-v1");
          break;
        case "desktop":
          await packages(desktop);
          add(desktopBoundary);
          break;
        case "hostra":
          await packages(hostra);
          packedHostra = true;
          break;
        case "contracts":
          build(...dirs);
          add(...await tree("test"));
          break;
        case "stability": break;
        case "pack":
          release = true;
          build(...projects.filter(w => !w.manifest.private).map(w => w.relativeDirectory));
          break;
        case "full-windows":
          await include("shared-state", "hostra");
          await packages(desktop);
          pack("shared-state", "game-launcher-pwa");
          break;
        case "regression":
        case "full-linux":
          await packages(...dirs);
          await include("fixtures", "contracts");
          minimal = true;
          if (name === "full-linux") await include("pack");
          break;
        default: throw Error("Unknown test scope: " + name);
      }
    }
  };
  await include(...requested);
  if (suites.has("full-linux") && !requested.some(s => ["desktop", "regression", "contracts"].includes(s))) {
    files.delete(desktopBoundary); // requires its own pinned Hostra checkout in CI
  }
  const stress = new Set();
  if (suites.has("stability")) {
    // Detect the marker in source, never a hand-written second inventory.
    let found = false;
    for (const owner of [...dirs, "test", "tools/fixtures"]) {
      const workspace = dirs.includes(owner);
      for (const file of await tree(workspace ? owner + "/test" : owner)) {
        if (!/\btest\(\s*["\x27\x60]\[stability\] /.test(await readFile(join(repoRoot, file), "utf8"))) continue;
        found = true;
        if (!files.has(file)) stress.add(file);
        if (workspace) build(owner); else build(...dirs);
      }
    }
    if (!found) throw Error("No stability coverage found");
  }

  // Test helpers use desktop + fsdb-http for byte parity. These are test-only
  // edges, independent of the dependency graph shipped to consumers.
  if (builds.has(desktop) || builds.has(pwa)) build(fsdbHttp);
  const byName = new Map(workspaces.map(w => [w.name, w]));
  const ordered = topologicalSort(workspaces);
  for (const w of [...ordered].reverse()) {
    if (builds.has(w.relativeDirectory)) {
      for (const dep of internalDependencies(w, byName)) build(byName.get(dep).relativeDirectory);
    }
  }
  const order = ordered.map(w => w.relativeDirectory).filter(d => builds.has(d));
  if (order.length !== builds.size) throw Error("Unknown build target");
  const all = [...files].sort();
  const isBrowser = f => f.startsWith(pwa + "/test/") && isE2E(f);
  return {
    builds: order, tests: all.filter(f => !isBrowser(f)), e2e: all.filter(isBrowser),
    minimal, packedHostra, docs, release, packs: release || quick ? [] : [...packs].sort(),
    stressTests: [...stress].filter(f => !isBrowser(f)), stressE2e: [...stress].filter(isBrowser),
    filter: quick && !suites.has("stability") ? "quick" : "all",
    qualification: suites.has("build-pwa") || all.some(isBrowser) || [...stress].some(isBrowser),
  };
}
