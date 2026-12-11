import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import {
  collectBareImportPackages,
  discoverWorkspaces,
  expectedNpmVersion,
} from "../scripts/release/workspace-packages.mjs";

const root = new URL("../", import.meta.url);
const readJson = async (relative) => JSON.parse(await readFile(new URL(relative, root), "utf8"));

test("workspace manifests and lockfile form one coherent Beta version set", async () => {
  const rootManifest = await readJson("package.json");
  const lockfile = await readJson("package-lock.json");
  const workspaces = await discoverWorkspaces();
  const names = new Set(workspaces.map((workspace) => workspace.name));

  assert.equal(workspaces.length, 22);
  assert.equal(names.size, workspaces.length);
  assert.equal(lockfile.version, rootManifest.version);
  assert.equal(lockfile.packages[""].version, rootManifest.version);
  assert.equal(rootManifest.packageManager, `npm@${expectedNpmVersion}`);

  for (const workspace of workspaces) {
    const { manifest, name, relativeDirectory } = workspace;
    assert.equal(manifest.version, rootManifest.version, `${name} version`);
    assert.equal(manifest.license, rootManifest.license, `${name} license`);
    assert.equal(manifest.type, "module", `${name} module type`);
    assert.equal(manifest.engines?.node, rootManifest.engines.node, `${name} Node support`);
    assert.equal(lockfile.packages[relativeDirectory]?.version, rootManifest.version, `${name} lockfile version`);

    for (const field of ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"]) {
      for (const [dependency, version] of Object.entries(manifest[field] ?? {})) {
        if (names.has(dependency)) {
          assert.equal(version, rootManifest.version, `${name} ${field} ${dependency}`);
        }
      }
    }
  }
});

test("only framework and game-library packages are publishable with complete metadata", async () => {
  const workspaces = await discoverWorkspaces();
  const publishable = workspaces.filter((workspace) => !workspace.manifest.private);
  const privateWorkspaces = workspaces.filter((workspace) => workspace.manifest.private);

  assert.equal(publishable.length, 19);
  assert.deepEqual(
    privateWorkspaces.map((workspace) => workspace.relativeDirectory).sort(),
    ["apps/desktop", "apps/pwa", "examples/minimal-consumer"],
  );

  for (const workspace of publishable) {
    const { manifest, name, relativeDirectory } = workspace;
    assert.match(relativeDirectory, /^(?:packages|game-libs)\//, `${name} publish location`);
    assert.ok(manifest.description, `${name} description`);
    assert.ok(manifest.exports, `${name} exports`);
    assert.ok(manifest.scripts?.build, `${name} build script`);
    assert.ok(manifest.scripts?.test, `${name} test script`);
    assert.ok(manifest.files?.some((entry) => entry.replace(/\/$/, "") === "dist"), `${name} dist files`);
    assert.ok(manifest.files?.includes("README.md"), `${name} README files`);
    assert.equal(manifest.publishConfig?.access, "public", `${name} public access`);
    assert.deepEqual(manifest.repository, {
      type: "git",
      url: "git+https://github.com/lithdoo/loom-realm.git",
      directory: relativeDirectory,
    });
    assert.equal(manifest.bugs?.url, "https://github.com/lithdoo/loom-realm/issues");
    assert.equal(
      manifest.homepage,
      `https://github.com/lithdoo/loom-realm/tree/main/${relativeDirectory}#readme`,
    );
  }

  for (const workspace of privateWorkspaces) {
    assert.equal(workspace.manifest.publishConfig, undefined, workspace.name);
  }
});

test("release import scanner recognizes package roots and ignores local or protocol imports", () => {
  const source = `
    import value from "@scope/runtime/subpath";
    export { helper } from "plain-package/feature";
    import "side-effect-package";
    const lazy = import("dynamic-package/entry");
    import local from "./local.js";
    import fs from "node:fs";
    import alias from "#internal";
  `;
  assert.deepEqual(
    [...collectBareImportPackages(source)].sort(),
    ["@scope/runtime", "dynamic-package", "plain-package", "side-effect-package"],
  );
});

test("repository text policy keeps executable artifacts stable across platforms", async () => {
  const attributes = (await readFile(new URL(".gitattributes", root), "utf8"))
    .trim()
    .split(/\r?\n/);
  assert.deepEqual(attributes, [
    "*.bat text eol=crlf",
    "*.js text eol=lf",
    "*.css text eol=lf",
  ]);
});

test("release workflow retains exact-subject and explicit-license publication guards", async () => {
  const workflow = await readFile(new URL(".github/workflows/release-beta.yml", root), "utf8");
  const publisher = await readFile(new URL("scripts/release/publish-packages.mjs", root), "utf8");
  const workspaceTools = await readFile(new URL("scripts/release/workspace-packages.mjs", root), "utf8");
  const rootManifest = await readJson("package.json");

  assert.match(workflow, /No successful Full Qualification run exists for/);
  assert.match(workflow, /LOOMREALM_ALLOW_UNLICENSED_PUBLISH/);
  assert.match(workflow, /--prerelease/);
  assert.match(workflow, /npm run release:verify -- --output artifacts\/release\/npm/);
  assert.match(workflow, /corepack enable npm/);
  assert.match(workflow, /test "\$\(npm --version\)" = "10\.9\.2"/);
  assert.match(workflow, /run: npm run release:publish/);
  assert.doesNotMatch(workflow, /node scripts\/release\/(?:verify|publish)-packages\.mjs/);
  assert.match(publisher, /--tag", "beta"/);
  assert.match(publisher, /--access", "public"/);
  assert.match(publisher, /--provenance/);
  assert.match(publisher, /release manifest package inventory does not match/);
  assert.match(publisher, /manifest\.schemaVersion !== 1/);
  assert.match(publisher, /manifest\.sourceCommit !== checkoutCommit/);
  assert.match(workspaceTools, /corepackCli/);
  assert.match(workspaceTools, /invoke\(\["--version"\]/);
  assert.match(workspaceTools, /verifiedNpmVersion !== expectedNpmVersion/);
  assert.ok(
    publisher.indexOf("verifiedTarballs.push") < publisher.indexOf("for (const tarball of verifiedTarballs)"),
    "all tarballs must be verified before the publish loop",
  );
  assert.equal(
    rootManifest.scripts["docs:check"],
    "npm run docs:check-links && npm run docs:check-commands",
  );
});
