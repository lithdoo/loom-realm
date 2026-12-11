import { execFileSync, spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rm, stat, symlink } from "node:fs/promises";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const temporary = await mkdtemp(path.join(os.tmpdir(), "loomrealm-hostra-pack-"));

try {
  const npmArguments = [
    "pack",
    "-w",
    "@loomrealm/game-launcher-hostra",
    "--pack-destination",
    temporary,
    "--json",
  ];
  const output = execFileSync(
    process.platform === "win32" ? "npm.cmd" : "npm",
    npmArguments,
    {
      cwd: root,
      encoding: "utf8",
      shell: process.platform === "win32",
    },
  );
  const packed = JSON.parse(output)[0];
  const tarball = path.join(temporary, packed.filename);
  execFileSync("tar", ["-xzf", tarball, "-C", temporary]);
  const packageRoot = path.join(temporary, "package");
  const workspace = path.join(root, "packages", "game-launcher-hostra", "package.json");
  const resolve = createRequire(workspace);
  const manifest = JSON.parse(await readFile(workspace, "utf8"));
  // Resolve from the workspace: npm may install dependencies locally instead of
  // hoisting them into the repository's node_modules.
  for (const dependency of Object.keys(manifest.dependencies)) {
    let directory;
    for (const searchPath of resolve.resolve.paths(dependency) ?? []) {
      const candidatePath = path.join(searchPath, dependency);
      const candidate = await readFile(path.join(candidatePath, "package.json"), "utf8")
        .then(JSON.parse, error => { if (error.code === "ENOENT") return null; throw error; });
      if (candidate?.name === dependency) {
        directory = await realpath(candidatePath);
        break;
      }
    }
    if (!directory) throw new Error(`Cannot locate installed dependency: ${dependency}`);
    const destination = path.join(packageRoot, "node_modules", dependency);
    await mkdir(path.dirname(destination), { recursive: true });
    await symlink(directory, destination, process.platform === "win32" ? "junction" : "dir");
  }
  const entry = path.join(packageRoot, "dist", "index.js");
  const runner = path.join(packageRoot, "dist", "runner", "entry.js");
  if (!(await stat(entry)).isFile() || !(await stat(runner)).isFile()) {
    throw new Error("Packed Hostra artifacts are incomplete");
  }
  const imported = await import(pathToFileURL(entry).href);
  if (
    typeof imported.prepareHostraGame !== "function" ||
    typeof imported.createHostraRuntimeHosting !== "function"
  ) {
    throw new Error("Packed Hostra public surface is not importable");
  }
  const smoke = spawnSync(process.execPath, [runner], {
    cwd: packageRoot,
    env: {},
    encoding: "utf8",
    timeout: 10_000,
  });
  if (smoke.status !== 1) {
    throw new Error("Packed Runner did not fail closed without bootstrap");
  }
} finally {
  await rm(temporary, { recursive: true, force: true });
}
