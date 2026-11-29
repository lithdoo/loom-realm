import { access, rm } from "node:fs/promises";
import path from "node:path";
import {
  discoverWorkspaces,
  repoRoot,
  runNpm,
  topologicalSort,
} from "./workspace-packages.mjs";

const includePrivate = process.argv.includes("--all");
const allWorkspaces = await discoverWorkspaces();
const selected = allWorkspaces.filter(
  (workspace) => !workspace.relativeDirectory.startsWith("examples/")
    && (includePrivate || !workspace.manifest.private),
);
const ordered = topologicalSort(selected);

for (const workspace of selected) {
  const dist = path.resolve(workspace.directory, "dist");
  const expected = path.join(path.resolve(repoRoot), workspace.relativeDirectory.replaceAll("/", path.sep), "dist");
  if (dist !== expected || !dist.startsWith(`${path.resolve(repoRoot)}${path.sep}`)) {
    throw new Error(`refusing to remove unexpected path: ${dist}`);
  }
  await rm(dist, { recursive: true, force: true });
}

for (const workspace of ordered) {
  if (!workspace.manifest.scripts?.build) {
    throw new Error(`${workspace.name} has no build script`);
  }
  runNpm(["run", "build", "-w", workspace.name]);
  await access(path.join(workspace.directory, "dist"));
}

console.log(`\nClean-built ${ordered.length} workspace(s) in dependency order.`);
