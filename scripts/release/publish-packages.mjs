import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import {
  discoverWorkspaces,
  repoRoot,
  run,
  runNpm,
  topologicalSort,
} from "./workspace-packages.mjs";

const manifestArgument = process.argv[2] ?? "artifacts/release/npm/manifest.json";
const manifestPath = path.resolve(repoRoot, manifestArgument);
const manifest = JSON.parse(await readFile(manifestPath, "utf8"));

if (manifest.schemaVersion !== 1) {
  throw new Error(`unsupported release manifest schema: ${manifest.schemaVersion}`);
}
if (manifest.tag !== "beta" || !/^\d+\.\d+\.\d+-beta\.\d+$/.test(manifest.version)) {
  throw new Error(`refusing to publish non-beta manifest: ${manifest.version} (${manifest.tag})`);
}
const checkoutCommit = run("git", ["rev-parse", "HEAD"], { capture: true }).stdout.trim();
if (!/^[0-9a-f]{40}$/.test(manifest.sourceCommit) || manifest.sourceCommit !== checkoutCommit) {
  throw new Error(`release manifest source ${manifest.sourceCommit} does not match checkout ${checkoutCommit}`);
}
if (!process.env.NODE_AUTH_TOKEN) throw new Error("NODE_AUTH_TOKEN is required");
if (process.env.LOOMREALM_ALLOW_UNLICENSED_PUBLISH !== "1") {
  throw new Error("packages are UNLICENSED; set LOOMREALM_ALLOW_UNLICENSED_PUBLISH=1 only after an explicit release decision");
}

const expectedPackages = topologicalSort(
  (await discoverWorkspaces()).filter((workspace) => !workspace.manifest.private),
).map((workspace) => workspace.name);
const manifestPackages = manifest.packages?.map((item) => item.name);
if (!Array.isArray(manifestPackages) || manifestPackages.join("\n") !== expectedPackages.join("\n")) {
  throw new Error("release manifest package inventory does not match the publishable workspace set");
}

const verifiedTarballs = [];
for (const item of manifest.packages) {
  if (item.version !== manifest.version) throw new Error(`${item.name} does not match manifest version ${manifest.version}`);
  if (path.basename(item.tarball) !== item.tarball) throw new Error(`invalid tarball path: ${item.tarball}`);
  const tarball = path.join(path.dirname(manifestPath), item.tarball);
  const bytes = await readFile(tarball);
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  const sha512 = createHash("sha512").update(bytes).digest("hex");
  if (sha256 !== item.sha256 || sha512 !== item.sha512) {
    throw new Error(`tarball checksum mismatch: ${item.tarball}`);
  }
  verifiedTarballs.push(tarball);
}

for (const tarball of verifiedTarballs) {
  runNpm(["publish", tarball, "--tag", "beta", "--access", "public", "--provenance"]);
}

console.log(`Published ${manifest.packages.length} packages as ${manifest.version} with dist-tag beta.`);
