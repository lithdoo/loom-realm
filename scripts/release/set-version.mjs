import { readFile, writeFile } from "node:fs/promises";
import { discoverWorkspaces, repoRoot } from "./workspace-packages.mjs";
import path from "node:path";

const version = process.argv[2];
if (!version || !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(version)) {
  throw new Error("usage: node scripts/release/set-version.mjs <semver>");
}

const workspaces = await discoverWorkspaces();
const workspaceNames = new Set(workspaces.map((workspace) => workspace.name));
const missingDescriptions = {
  "@loomrealm-game/common-controls": "Reusable LoomRealm game control ports and browser input adapters.",
  "@loomrealm-game/schema-form": "Schema-driven LoomRealm controls and browser presentation components.",
  "@loomrealm/desktop": "Private desktop composition and Hostra integration for LoomRealm.",
  "@loomrealm/pwa": "Private progressive web application composition for LoomRealm.",
};

for (const workspace of workspaces) {
  const manifest = JSON.parse(await readFile(workspace.manifestPath, "utf8"));
  manifest.version = version;
  manifest.description ??= missingDescriptions[manifest.name];
  manifest.license = "UNLICENSED";

  for (const field of ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"]) {
    for (const dependency of Object.keys(manifest[field] ?? {})) {
      if (workspaceNames.has(dependency)) manifest[field][dependency] = version;
    }
  }

  if (!manifest.private) {
    manifest.files ??= [];
    if (!manifest.files.includes("README.md")) manifest.files.push("README.md");
    manifest.publishConfig = { access: "public" };
    manifest.repository = {
      type: "git",
      url: "git+https://github.com/lithdoo/loom-realm.git",
      directory: workspace.relativeDirectory,
    };
    manifest.bugs = { url: "https://github.com/lithdoo/loom-realm/issues" };
    manifest.homepage = `https://github.com/lithdoo/loom-realm/tree/main/${workspace.relativeDirectory}#readme`;
  }
  if (manifest.name === "@loomrealm/fsdb-http") {
    manifest.files = manifest.files.filter((entry) => entry !== "M12_CORE_EXTRACTION.md");
  }
  await writeFile(workspace.manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
}

const rootManifestPath = path.join(repoRoot, "package.json");
const rootManifest = JSON.parse(await readFile(rootManifestPath, "utf8"));
rootManifest.version = version;
rootManifest.license = "UNLICENSED";
await writeFile(rootManifestPath, `${JSON.stringify(rootManifest, null, 2)}\n`);

console.log(`Set ${workspaces.length} workspaces and the root manifest to ${version}.`);
