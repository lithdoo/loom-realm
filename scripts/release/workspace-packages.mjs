import { readFile, readdir } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";

export const repoRoot = fileURLToPath(new URL("../../", import.meta.url));
const rootManifest = JSON.parse(readFileSync(path.join(repoRoot, "package.json"), "utf8"));
export const expectedNpmVersion = rootManifest.packageManager?.match(/^npm@(.+)$/)?.[1];
export const corepackCli = [
  path.join(path.dirname(process.execPath), "node_modules", "corepack", "dist", "corepack.js"),
  path.resolve(path.dirname(process.execPath), "..", "lib", "node_modules", "corepack", "dist", "corepack.js"),
].find(existsSync);
let verifiedNpmVersion;

export async function readJson(filename) {
  return JSON.parse(await readFile(filename, "utf8"));
}

export async function discoverWorkspaces() {
  const workspaces = [];
  for (const parent of ["packages", "game-libs", "apps", "examples"]) {
    const parentPath = path.join(repoRoot, parent);
    let entries;
    try {
      entries = await readdir(parentPath, { withFileTypes: true });
    } catch (error) {
      if (error.code === "ENOENT") continue;
      throw error;
    }
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (!entry.isDirectory()) continue;
      const directory = path.join(parentPath, entry.name);
      const manifestPath = path.join(directory, "package.json");
      try {
        const manifest = await readJson(manifestPath);
        if (manifest.name) {
          workspaces.push({
            name: manifest.name,
            relativeDirectory: path.relative(repoRoot, directory).replaceAll(path.sep, "/"),
            directory,
            manifestPath,
            manifest,
          });
        }
      } catch (error) {
        if (error.code !== "ENOENT") throw error;
      }
    }
  }
  return workspaces;
}

export function internalDependencies(workspace, names) {
  const result = new Set();
  for (const field of ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"]) {
    for (const name of Object.keys(workspace.manifest[field] ?? {})) {
      if (names.has(name)) result.add(name);
    }
  }
  return result;
}

export function topologicalSort(workspaces) {
  const byName = new Map(workspaces.map((workspace) => [workspace.name, workspace]));
  const names = new Set(byName.keys());
  const dependencies = new Map(
    workspaces.map((workspace) => [workspace.name, internalDependencies(workspace, names)]),
  );
  const ordered = [];
  const remaining = new Set(names);

  while (remaining.size > 0) {
    const ready = [...remaining]
      .filter((name) => [...dependencies.get(name)].every((dependency) => !remaining.has(dependency)))
      .sort();
    if (ready.length === 0) {
      throw new Error(`workspace dependency cycle: ${[...remaining].sort().join(", ")}`);
    }
    for (const name of ready) {
      remaining.delete(name);
      ordered.push(byName.get(name));
    }
  }
  return ordered;
}

export function run(command, args, options = {}) {
  const cwd = options.cwd ?? repoRoot;
  console.log(`\n> ${[command, ...args].join(" ")}`);
  const result = spawnSync(command, args, {
    cwd,
    env: process.env,
    stdio: options.capture ? "pipe" : "inherit",
    encoding: options.capture ? "utf8" : undefined,
    shell: false,
    ...options,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    const detail = options.capture ? `\n${result.stdout ?? ""}${result.stderr ?? ""}` : "";
    throw new Error(`${command} exited with ${result.status}${detail}`);
  }
  return result;
}

export function runNpm(args, options = {}) {
  const invoke = (npmArgs, npmOptions = {}) => {
    if (corepackCli) return run(process.execPath, [corepackCli, "npm", ...npmArgs], npmOptions);
    if (process.platform === "win32") {
      throw new Error("cannot locate the Corepack CLI beside the active Node.js installation");
    }
    return run("npm", npmArgs, npmOptions);
  };
  if (verifiedNpmVersion === undefined) {
    verifiedNpmVersion = invoke(["--version"], { capture: true }).stdout.trim();
  }
  if (!expectedNpmVersion || verifiedNpmVersion !== expectedNpmVersion) {
    throw new Error(
      `release operations require npm ${expectedNpmVersion ?? "<missing packageManager>"}; `
      + `run through the repository-pinned npm (received ${verifiedNpmVersion || "unknown"})`,
    );
  }
  return invoke(args, options);
}

export function collectExportTargets(exportsValue) {
  if (typeof exportsValue === "string") return [exportsValue];
  if (!exportsValue || typeof exportsValue !== "object") return [];
  return Object.values(exportsValue).flatMap(collectExportTargets);
}

function packageNameFromSpecifier(specifier) {
  if (
    specifier.startsWith(".")
    || specifier.startsWith("/")
    || specifier.startsWith("#")
    || specifier.includes(":")
  ) return undefined;
  const segments = specifier.split("/");
  if (specifier.startsWith("@")) {
    return segments.length >= 2 ? `${segments[0]}/${segments[1]}` : undefined;
  }
  return segments[0] || undefined;
}

export function collectBareImportPackages(source) {
  const packages = new Set();
  const patterns = [
    /\b(?:import|export)\s+(?:[^"'`;]*?\s+from\s*)?(["'])([^"']+)\1/g,
    /\bimport\s*\(\s*(["'])([^"']+)\1\s*\)/g,
  ];
  for (const pattern of patterns) {
    for (const match of source.matchAll(pattern)) {
      const packageName = packageNameFromSpecifier(match[2]);
      if (packageName) packages.add(packageName);
    }
  }
  return packages;
}

export async function collectRuntimeImportPackages(directory) {
  const packages = new Set();
  const visit = async (current) => {
    for (const entry of await readdir(current, { withFileTypes: true })) {
      const filename = path.join(current, entry.name);
      if (entry.isDirectory()) {
        await visit(filename);
      } else if (entry.isFile() && entry.name.endsWith(".js")) {
        for (const packageName of collectBareImportPackages(await readFile(filename, "utf8"))) {
          packages.add(packageName);
        }
      }
    }
  };
  await visit(directory);
  return packages;
}
