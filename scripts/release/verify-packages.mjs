import { createHash } from "node:crypto";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
  collectExportTargets,
  collectRuntimeImportPackages,
  discoverWorkspaces,
  repoRoot,
  run,
  runNpm,
  topologicalSort,
} from "./workspace-packages.mjs";

function argumentValue(name) {
  const index = process.argv.indexOf(name);
  if (index === -1) return undefined;
  const value = process.argv[index + 1];
  if (!value || value.startsWith("--")) throw new Error(`${name} requires a value`);
  return value;
}

async function checksum(filename, algorithm) {
  return createHash(algorithm).update(await readFile(filename)).digest("hex");
}

const requestedOutput = argumentValue("--output");
let temporaryRoot;
let outputDirectory;
if (requestedOutput) {
  outputDirectory = path.resolve(repoRoot, requestedOutput);
  const allowedRoot = path.resolve(repoRoot, "artifacts", "release");
  if (outputDirectory !== allowedRoot && !outputDirectory.startsWith(`${allowedRoot}${path.sep}`)) {
    throw new Error(`release output must be under ${allowedRoot}`);
  }
  await rm(outputDirectory, { recursive: true, force: true });
  await mkdir(outputDirectory, { recursive: true });
} else {
  temporaryRoot = await mkdtemp(path.join(tmpdir(), "loomrealm-pack-"));
  outputDirectory = path.join(temporaryRoot, "packages");
  await mkdir(outputDirectory, { recursive: true });
}

try {
  const workspaces = topologicalSort(
    (await discoverWorkspaces()).filter((workspace) => !workspace.manifest.private),
  );
  const versions = new Set(workspaces.map((workspace) => workspace.manifest.version));
  if (versions.size !== 1) throw new Error(`publishable workspaces use mixed versions: ${[...versions].join(", ")}`);
  const [version] = versions;
  if (!/^\d+\.\d+\.\d+-beta\.\d+$/.test(version)) throw new Error(`expected a beta version, received ${version}`);

  const packages = [];
  for (const workspace of workspaces) {
    const manifest = workspace.manifest;
    for (const field of ["description", "license", "repository", "bugs", "homepage", "publishConfig"]) {
      if (!manifest[field]) throw new Error(`${workspace.name} is missing package metadata: ${field}`);
    }
    const declaredRuntimeDependencies = new Set([
      ...Object.keys(manifest.dependencies ?? {}),
      ...Object.keys(manifest.optionalDependencies ?? {}),
      ...Object.keys(manifest.peerDependencies ?? {}),
    ]);
    const runtimeImports = await collectRuntimeImportPackages(path.join(workspace.directory, "dist"));
    for (const dependency of runtimeImports) {
      if (!declaredRuntimeDependencies.has(dependency)) {
        throw new Error(`${workspace.name} imports undeclared runtime dependency: ${dependency}`);
      }
    }
    const pack = runNpm(
      ["pack", "-w", workspace.name, "--json", "--pack-destination", outputDirectory],
      { capture: true },
    );
    const report = JSON.parse(pack.stdout);
    if (!Array.isArray(report) || report.length !== 1) throw new Error(`unexpected npm pack report for ${workspace.name}`);
    const packed = report[0];
    const fileNames = new Set(packed.files.map((entry) => entry.path.replaceAll("\\", "/")));
    for (const required of ["package.json", "README.md"]) {
      if (!fileNames.has(required)) throw new Error(`${workspace.name} tarball is missing ${required}`);
    }
    if (![...fileNames].some((name) => name.endsWith(".js"))) {
      throw new Error(`${workspace.name} tarball has no JavaScript runtime files`);
    }
    if (![...fileNames].some((name) => name.endsWith(".d.ts"))) {
      throw new Error(`${workspace.name} tarball has no TypeScript declarations`);
    }
    for (const target of collectExportTargets(manifest.exports)) {
      if (!target.startsWith("./")) continue;
      const packedTarget = target.slice(2);
      if (!fileNames.has(packedTarget)) {
        throw new Error(`${workspace.name} export target is absent from tarball: ${target}`);
      }
    }
    const tarballPath = path.join(outputDirectory, packed.filename);
    packages.push({
      name: workspace.name,
      version: manifest.version,
      directory: workspace.relativeDirectory,
      tarball: packed.filename,
      size: packed.size,
      integrity: packed.integrity,
      sha256: await checksum(tarballPath, "sha256"),
      sha512: await checksum(tarballPath, "sha512"),
    });
  }

  const installRoot = await mkdtemp(path.join(tmpdir(), "loomrealm-install-"));
  try {
    const dependencies = Object.fromEntries(
      packages.map((item) => [item.name, pathToFileURL(path.join(outputDirectory, item.tarball)).href]),
    );
    await writeFile(
      path.join(installRoot, "package.json"),
      `${JSON.stringify({ private: true, type: "module", dependencies }, null, 2)}\n`,
    );
    runNpm(["install", "--ignore-scripts", "--package-lock=false", "--no-audit", "--no-fund"], {
      cwd: installRoot,
    });
    await writeFile(
      path.join(installRoot, "smoke.mjs"),
      `${packages.map((item) => `await import(${JSON.stringify(item.name)});`).join("\n")}\nconsole.log("Imported ${packages.length} packed packages.");\n`,
    );
    run(process.execPath, ["smoke.mjs"], { cwd: installRoot });
  } finally {
    await rm(installRoot, { recursive: true, force: true });
  }

  const manifest = {
    schemaVersion: 1,
    version,
    tag: "beta",
    createdAt: new Date().toISOString(),
    node: process.version,
    sourceCommit: run("git", ["rev-parse", "HEAD"], { capture: true }).stdout.trim(),
    packages,
  };
  await writeFile(path.join(outputDirectory, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);
  console.log(`\nVerified ${packages.length} package tarballs at ${outputDirectory}.`);
} finally {
  if (temporaryRoot) await rm(temporaryRoot, { recursive: true, force: true });
}
