import { execFileSync, spawn } from "node:child_process";
import { availableParallelism } from "node:os";
import { join } from "node:path";
import { corepackCli, discoverWorkspaces, repoRoot, run } from "../release/workspace-packages.mjs";
import { changedScopes, testPlan } from "./test-plan.mjs";

const node = (...args) => run(process.execPath, args);
function npm(...args) {
  if (process.platform !== "win32") return run("npm", args);
  if (!corepackCli) throw Error("Cannot locate the pinned Corepack CLI");
  return node(corepackCli, "npm", ...args);
}

function localPaths() {
  const git = (...args) => execFileSync("git", ["-c", "core.safecrlf=false", ...args], { cwd: repoRoot, encoding: "utf8" }).split("\0").filter(Boolean);
  // Include both sides of moves, as well as staged, unstaged and new files.
  return [...git("diff", "--name-only", "--no-renames", "-z", "HEAD"),
    ...git("ls-files", "--others", "--exclude-standard", "-z")];
}

async function stage(name, task) {
  const start = performance.now();
  try { return await task(); }
  finally { console.log("[timing] %s %ds", name, ((performance.now() - start) / 1000).toFixed(3)); }
}

const started = performance.now();
const args = process.argv.slice(2);
const requested = args.filter(a => a !== "--plan");
const quick = requested.includes("changed");
const scopes = quick ? changedScopes(localPaths()) : requested;
if (quick && requested.length !== 1) throw Error("Use test:scope to specify explicit test suites");
const plan = await testPlan(scopes, { quick });
if (args.includes("--plan")) {
  await new Promise(resolve => process.stdout.write(JSON.stringify({ scopes, ...plan }, null, 2) + "\n", resolve));
  process.exit(0);
}
console.log("Scopes:", scopes.join(", "), "test files:", plan.tests.length + plan.e2e.length + plan.stressTests.length + plan.stressE2e.length);

if (plan.release) {
  // Pack verification requires a clean build. Reuse it for every dependent
  // scope in this invocation, including tests for the private hosts.
  await stage("clean release build", () => npm("run", "release:build"));
  const published = new Set((await discoverWorkspaces()).filter(w => !w.manifest.private).map(w => w.relativeDirectory));
  plan.builds = plan.builds.filter(d => !published.has(d));
}
if (plan.builds.length) {
  // Release the compiler process and its source graphs before starting browsers.
  await stage("build", () => node("scripts/ci/build-projects.mjs",
    ...(plan.qualification ? ["--qualification"] : []), ...plan.builds));
}
if (plan.minimal) await stage("minimal consumer", () => node("examples/minimal-consumer/index.mjs"));

function launch(args) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, { cwd: repoRoot, stdio: "inherit", shell: false });
    child.once("error", reject);
    child.once("close", (code, signal) => {
      if (code === 0) resolve();
      else reject(Error(args[0] + " exited with " + (signal ?? code)));
    });
  });
}

async function runTests(tests, e2e, filter) {
  const marker = "\\[stability\\] ";
  const pattern = filter === "quick" ? "^(?!" + marker + ")" : "^" + marker;
  const selection = filter === "all" ? [] : ["--test-name-pattern=" + pattern];
  // Controls, dialogue and form contracts launch Chromium too. Schedule them
  // in the same two browser slots as the PWA suite, even on many-core hosts.
  const browsers = [], ordinary = [];
  for (const file of tests) {
    const usesBrowser = /(?:^|[/-])browser\.test\./.test(file) || /^test\/(rpg-dialogue|schema-form)-v1\//.test(file);
    (usesBrowser ? browsers : ordinary).push(file);
  }
  const cores = availableParallelism();
  const overlap = cores >= 4 && ordinary.length && (browsers.length || e2e.length);
  const runFiles = (name, files, workers) => files.length && stage(name + " " + filter, () => launch([
    "--test", "--test-concurrency=" + Math.min(workers, cores), ...selection, ...files,
  ]));
  const runNode = () => runFiles("node", ordinary, overlap ? 2 : 4);
  const runBrowsers = async () => {
    await runFiles("controls and presentation", browsers, 2);
    if (e2e.length) await stage("PWA " + filter, () => launch([
      "apps/pwa/scripts/run-e2e.mjs", "suite", ...selection, ...e2e.map(file => join(repoRoot, file)),
    ]));
  };
  if (!overlap) {
    await runNode();
    await runBrowsers();
  } else {
    const results = await Promise.allSettled([runNode(), runBrowsers()]);
    for (const result of results) if (result.status === "rejected") throw result.reason;
  }
}
await runTests(plan.tests, plan.e2e, plan.filter);
await runTests(plan.stressTests, plan.stressE2e, "stability");
if (plan.packedHostra) await stage("packed Hostra", () => node("scripts/qualify-hostra-packed.mjs"));
if (plan.packs.length) await stage("pack", () => npm("pack", "--dry-run", ...plan.packs.flatMap(name => ["-w", name])));
if (plan.release) await stage("release verification", () => npm("run", "release:verify"));
if (plan.docs) await stage("documentation", () => {
  node("scripts/run-python.mjs", "scripts/check-doc-links.py");
  node("scripts/run-python.mjs", "scripts/check-doc-commands.py");
});
console.log("[timing] total %ds", ((performance.now() - started) / 1000).toFixed(3));
