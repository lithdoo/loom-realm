import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { activeId, deployRelease, readActiveId } from "../scripts/deploy-staging.mjs";

test("active release file stores a single deployment identity", () => {
  assert.equal(activeId("PWA_RELEASE_ID=0123456789abcdef\n"), "0123456789abcdef");
  assert.equal(activeId("note\n"), null);
  assert.equal(activeId("PWA_RELEASE_ID=候选-1.2+qa\r\n"), "候选-1.2+qa");
  assert.equal(activeId("PWA_RELEASE_ID=a\nPWA_RELEASE_ID=b\n"), null);
});

test("a failed candidate leaves the active release untouched", async t => {
  const root = await mkdtemp(join(tmpdir(), "loomrealm-deploy-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = join(root, "source");
  await mkdir(join(source, "pwa", "sample"), { recursive: true });
  await mkdir(join(root, "deploy-state"), { recursive: true });
  await writeFile(join(source, "pwa", "sample", "index.html"), "new", "utf8");
  await writeFile(join(root, "deploy-state", "active.env"), "PWA_RELEASE_ID=aaaaaaaaaaaaaaa\n");
  const calls = [];
  const result = await deployRelease({
    releaseId: "bbbbbbbbbbbbbbb",
    dataRoot: root,
    sourceDir: source,
    candidatePort: 8790,
    officialPort: 8787,
    candidateProject: "candidate",
    officialProject: "official",
    candidateUrl: "http://candidate/pwa/sample",
    officialUrl: "http://official/pwa/sample",
    releaseDir: (id) => `/engine/releases/${id}`,
    portPublished: async (port, project) => project === "official" && port === 8787,
    compose: async (...args) => { calls.push(args); throw new Error("candidate down"); },
    smoke: async () => { throw new Error("smoke failed"); },
  });
  assert.equal(result.status, "candidate-failed");
  assert.equal(await readActiveId(root), "aaaaaaaaaaaaaaa");
  assert.deepEqual(calls[0][3], ["up", "-d", "--force-recreate", "--wait"]);
  assert.deepEqual(calls[1][3], ["down"]);
});

test("a failed official check restores the previous release", async t => {
  const root = await mkdtemp(join(tmpdir(), "loomrealm-deploy-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = join(root, "source");
  await mkdir(source, { recursive: true });
  await writeFile(join(source, "marker.txt"), "new", "utf8");
  await mkdir(join(root, "deploy-state"), { recursive: true });
  await writeFile(join(root, "deploy-state", "active.env"), "PWA_RELEASE_ID=aaaaaaaaaaaaaaa\n");
  const calls = [];
  let smoked = 0;
  const result = await deployRelease({
    releaseId: "bbbbbbbbbbbbbbb",
    dataRoot: root,
    sourceDir: source,
    candidatePort: 8790,
    officialPort: 8787,
    candidateProject: "candidate",
    officialProject: "official",
    candidateUrl: "http://candidate/pwa/sample",
    officialUrl: "http://official/pwa/sample",
    releaseDir: (id) => `/engine/releases/${id}`,
    portPublished: async (port, project) => project === "official" && port === 8787,
    compose: async (project, releaseDir, port, action) => {
      calls.push({ project, releaseDir, port, action });
    },
    smoke: async (url) => {
      smoked += 1;
      // Candidate/official checks run before the new identity is published.
      assert.equal(await readActiveId(root), "aaaaaaaaaaaaaaa");
      if (url.startsWith("http://official") && smoked === 2) throw new Error("official smoke failed");
    },
  });
  assert.equal(result.status, "rolled-back");
  assert.equal(result.active, "aaaaaaaaaaaaaaa");
  assert.equal(await readActiveId(root), "aaaaaaaaaaaaaaa");
  assert.equal(calls.at(-1).project, "official");
  assert.equal(calls.at(-1).releaseDir, "/engine/releases/aaaaaaaaaaaaaaa");
  assert.equal(await readFile(join(root, "releases", "bbbbbbbbbbbbbbb", "marker.txt"), "utf8"), "new");
});

test("missing official port rolls back without publishing the new SHA", async t => {
  const root = await mkdtemp(join(tmpdir(), "loomrealm-deploy-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = join(root, "source");
  await mkdir(source, { recursive: true });
  await writeFile(join(source, "marker.txt"), "new", "utf8");
  await mkdir(join(root, "deploy-state"), { recursive: true });
  await writeFile(join(root, "deploy-state", "active.env"), "PWA_RELEASE_ID=aaaaaaaaaaaaaaa\n");
  const checks = [];
  const smokes = [];
  const result = await deployRelease({
    releaseId: "bbbbbbbbbbbbbbb",
    dataRoot: root,
    sourceDir: source,
    candidatePort: 8790,
    officialPort: 8787,
    candidateProject: "candidate",
    officialProject: "official",
    candidateUrl: "candidate",
    officialUrl: "official",
    releaseDir: (id) => `/engine/releases/${id}`,
    portPublished: async (port, project) => {
      checks.push([port, project ?? null]);
      return false;
    },
    compose: async () => {},
    smoke: async (...args) => { smokes.push(args); },
  });
  assert.equal(result.status, "rolled-back");
  assert.equal(await readActiveId(root), "aaaaaaaaaaaaaaa");
  assert.deepEqual(checks, [[8790, null], [8787, "official"]]);
  assert.deepEqual(smokes.map(([url, , releaseDir]) => [url, releaseDir]), [
    ["candidate", "/engine/releases/bbbbbbbbbbbbbbb"],
    ["official", "/engine/releases/aaaaaaaaaaaaaaa"],
  ]);
});

test("successful deployment commits active SHA after official health and persists Nginx configuration", async t => {
  const root = await mkdtemp(join(tmpdir(), "loomrealm-deploy-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = join(root, "source");
  await mkdir(join(source, "pwa", "sample"), { recursive: true });
  await writeFile(join(source, "pwa", "sample", "index.html"), "ready", "utf8");
  const seen = [];
  const result = await deployRelease({
    releaseId: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
    dataRoot: root,
    sourceDir: source,
    candidatePort: 8790,
    officialPort: 8787,
    candidateProject: "candidate",
    officialProject: "official",
    candidateUrl: "candidate",
    officialUrl: "official",
    releaseDir: (id) => `/engine/releases/${id}`,
    portPublished: async (port, project) => project === "official" && port === 8787,
    compose: async (project, releaseDir, port, action) => {
      seen.push(`${project}:${action[0]}`);
      if (action[0] === "up") {
        assert.match(await readFile(join(root, "releases", "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb", "nginx.conf"), "utf8"), /location \/ \{/);
      }
    },
    smoke: async (url) => {
      seen.push(`smoke:${url}`);
      assert.equal(await readActiveId(root), null, "active release must not be committed before official HTTP smoke");
    },
  });
  assert.equal(result.status, "published");
  assert.equal(await readActiveId(root), "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb");
  assert.deepEqual(seen, ["candidate:up", "smoke:candidate", "candidate:down", "official:up", "smoke:official"]);
});

test("deployment validates identity before copying and never overwrites an active or retained directory", async t => {
  const root = await mkdtemp(join(tmpdir(), "loomrealm-deploy-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, "deploy-state"));
  await writeFile(join(root, "deploy-state", "active.env"), "PWA_RELEASE_ID=live\n");
  const sourceDir = join(root, "source");
  await mkdir(sourceDir);
  await writeFile(join(sourceDir, "marker"), "new");
  for (const id of ["live", "older"]) {
    await mkdir(join(root, "releases", id), { recursive: true });
    await writeFile(join(root, "releases", id, "marker"), "old");
  }
  const calls = [];
  const deploy = (releaseId, extra = {}) => deployRelease({ releaseId, dataRoot: root, sourceDir,
    releaseDir: id => join(root, "releases", id), portPublished: async () => false,
    compose: async (...args) => { calls.push(args); }, ...extra });
  for (const invalid of ["../source", "..", ".", "/etc", "a\nb", "live", "C:\\path"]) await assert.rejects(deploy(invalid));
  assert.equal((await deploy("older")).error.code, "EEXIST");
  assert.equal((await deploy("busy", { portPublished: async () => true })).status, "candidate-failed");
  assert.equal((await deploy("发布-2.1", { verify: async () => { throw Error("bad package"); } })).error.message, "bad package");
  await assert.rejects(readFile(join(root, "releases", "发布-2.1", "marker")), { code: "ENOENT" });
  for (const id of ["live", "older"]) assert.equal(await readFile(join(root, "releases", id, "marker"), "utf8"), "old");
  assert.equal(await readActiveId(root), "live");
  assert.equal(calls.length, 0);
});
