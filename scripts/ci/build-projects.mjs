import { join, resolve, relative } from "node:path";
import { mkdirSync } from "node:fs";
import ts from "typescript";
import { pathToFileURL } from "node:url";
import { discoverWorkspaces, repoRoot, run } from "../release/workspace-packages.mjs";

// Keep tsconfig options, declarations and type checking identical to a project
// build. Reuse the compiler process, never stale dist files as a cache key.
const diagnostics = {
  getCanonicalFileName: file => file,
  getCurrentDirectory: () => repoRoot,
  getNewLine: () => "\n",
};
function check(errors) {
  if (errors.length) throw Error(ts.formatDiagnosticsWithColorAndContext(errors, diagnostics));
}

function compile(directory, config = "tsconfig.json", overrides = {}, write) {
  const parsed = ts.getParsedCommandLineOfConfigFile(join(directory, config), overrides, {
    ...ts.sys, onUnRecoverableConfigFileDiagnostic: error => check([error]),
  });
  check(parsed.errors);
  const project = ts.createProgram({ ...parsed, rootNames: parsed.fileNames });
  check(ts.getPreEmitDiagnostics(project));
  const result = project.emit(undefined, write);
  check(result.diagnostics);
  if (result.emitSkipped && !parsed.options.noEmit) throw Error("No compiler output for " + directory);
}

export function buildProjects(dirs, qualification) {
  let shared;
  for (const dir of dirs) {
    console.log("Build", dir);
    const cwd = resolve(repoRoot, dir);
    const node = (...args) => run(process.execPath, args, { cwd });
    if (dir === "packages/fsdb-http") node("scripts/clean-dist.mjs");
    if (dir === "packages/subsystem" || dir === "packages/renderer") {
      const outDir = join(cwd, "dist/internal/shared");
      if (!shared) {
        shared = new Map();
        compile(join(repoRoot, "packages/render-internal"), "tsconfig.json", { outDir }, (file, text) => {
          shared.set(relative(outDir, file), text);
        });
      }
      mkdirSync(outDir, { recursive: true });
      for (const [file, text] of shared) ts.sys.writeFile(join(outDir, file), text);
    }
    compile(cwd);
    if (dir.startsWith("game-libs/")) {
      compile(cwd, "tsconfig.browser.json");
      node("scripts/build-browser.mjs");
    }
    if (dir === "apps/desktop") node("scripts/build.mjs");
    if (dir === "apps/pwa") {
      compile(join(repoRoot, "examples/pwa-demo"));
      node("scripts/build.mjs", ...(qualification ? ["--qualification"] : []));
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2);
  const dirs = args.filter(name => name !== "--qualification");
  const known = new Set((await discoverWorkspaces()).filter(w => w.manifest.scripts?.build).map(w => w.relativeDirectory));
  if (!dirs.length || dirs.some(dir => !known.has(dir))) throw Error("Unknown build target");
  buildProjects(dirs, args.includes("--qualification"));
}
