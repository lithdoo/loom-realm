import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { buildReceipt, writeGeneration } from "../../scripts/finalize-offline-release.mjs";
import { deriveProductGeneration, emitProductArtifacts } from "../../scripts/build-identity.mjs";
import { pwaBundleId } from "../../scripts/pwa-bundle-id.mjs";
import { finalizeOfflineRelease } from "../../scripts/build-bundle.mjs";
import { buildBundle, compileProductRuntime } from "../../scripts/build-bundle-core.mjs";

// Each browser test worker exercises one fixed source graph. Only the four
// runtime scripts are shared. The build-identity and changed-runtime tests
// compile fresh inputs and never consult these snapshots.
const snapshots = new Map();
async function snapshot(entries, root, definitions) {
  const runtime = await compileProductRuntime(entries, root, definitions);
  const temporary = await mkdtemp(join(tmpdir(), "lr-runtime-"));
  try {
    await runtime.emit(temporary);
    const artifacts = await Promise.all(entries.map(async ({ output }) =>
      [output, await readFile(join(temporary, output))]));
    return {
      generation: runtime.generation,
      async emit(directory) {
        // No links to a shared output: fixtures deliberately tamper with releases.
        for (const [name, bytes] of artifacts) await writeFile(join(directory, name), bytes);
      },
    };
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
}

function fixtureRuntime(entries, root, definitions) {
  const key = JSON.stringify([root, entries, definitions]);
  if (!snapshots.has(key)) {
    snapshots.set(key, snapshot(entries, root, definitions).catch(error => {
      snapshots.delete(key);
      throw error;
    }));
  }
  return snapshots.get(key);
}

// Change an actual build input so all four scripts and B belong to another G.
async function replaceRuntime(base) {
  const dir = fileURLToPath(new URL("../../", import.meta.url));
  const entries = ["window", "session-worker", "worker-runner", "service-worker"].map(name => ({
    input: join(dir, "src", (name === "window" || name === "service-worker" ? "bundle-" : "") + name + "-entry.ts"),
    output: name + ".js",
  }));
  const wrapper = base.outputDir + ".runtime.mjs";
  await writeFile(wrapper, 'import ' + JSON.stringify(entries[0].input.replaceAll("\\\\", "/")) + '; document.body.dataset.changed = "true";');
  entries[0].input = wrapper;
  const defs = { __LOOMREALM_BUNDLE__: "true" };
  const generation = await deriveProductGeneration(entries, dir, defs);
  const { outputDir, appId, basePath } = base;
  const launch = JSON.parse(await readFile(join(outputDir, "installation-launch.json"), "utf8"));
  const bundleId = pwaBundleId(generation, launch.index.sha256);
  await emitProductArtifacts(entries, outputDir, dir, generation, defs);
  const emit = (file, data) => writeFile(join(outputDir, file + ".json"), JSON.stringify(data) + "\n");
  await writeGeneration(outputDir, { generation, appId, basePath });
  await emit("installation-launch", { ...launch, bundleId });
  const product = { outputDir, appId, basePath, generation, bundleId };
  return { ...product, receipt: await buildReceipt(product) };
}

export async function build(root, appId, release, title, {
  sharedObjects = 0, shell, newRuntime = false, brokenView = false, large = false, oversized = false,
  serialized = !large && !sharedObjects,
} = {}) {
  const outputDir = join(root, appId + release);
  const bundlePath = outputDir + ".json";
  const payload = {
    formatVersion: 1,
    gameEntryText: JSON.stringify({ formatVersion: 1, initial: { subsystem: "demo", input: {} }, subsystems: [{ key: "demo" }] }),
    launchManifestText: JSON.stringify({ formatVersion: 1, subsystems: [{ key: "demo", module: "demo.mjs" }] }),
    presentation: { formatVersion: 1, scripts: [{ databasePath: "Demo", namespace: "Presentation", key: "panel.js" }], styles: [] },
    content: [{ databasePath: "Demo", namespace: "resource.Presentation", kind: "resource", key: "panel.js",
      mime: "text/javascript", encoding: "base64",
      body: Buffer.from('customElements.define("lr-panel",class extends HTMLElement {})').toString("base64") }],
    executables: [{ logicalModule: "demo.mjs", mime: "text/javascript", contentVersion: "v1",
      source: `export default scope => ({
        async frame(frame) {
          scope.createRenderDomain({ zIndex: 0, roots: [{ key: "screen", tag: "lr-panel",
            attrs: { id: "screen", "data-title": "${title}" }, data: {}, children: [] }] });
          return await new Promise(resolve => frame.signal.addEventListener("abort", () => resolve({ type: "cancelled" })));
        }
      });` }],
  };
  if (brokenView) payload.content[0].body = Buffer.from("// missing custom element").toString("base64");
  if (large) {
    // Exercise a large serialized descriptor in the restart case. Other
    // transfer cases can pass the exact same bytes to the native input API.
    const { databasePath, namespace, kind } = payload.content[0];
    for (let i = 0; i < 7; i++) payload.content.push({
      databasePath, namespace, kind, key: i + ".bin", mime: "application/octet-stream",
      ...(serialized ? { encoding: "base64", body: Buffer.alloc(1048576, i + 1).toString("base64") } :
        { body: Buffer.alloc(1048576, i + 1) }),
    });
  }
  if (oversized) payload.content.push({
    ...payload.content[0], key: "large.bin", mime: "application/octet-stream",
    body: Buffer.alloc(4 * 1024 * 1024 + 1, 123).toString("base64"),
  });
  if (sharedObjects) {
    const body = Buffer.alloc(4 * 1024 ** 2, 7);
    for (let i = 0; i < sharedObjects; ++i) payload.content.push({
      databasePath: "Demo", namespace: "resource.Shared", kind: "resource", key: i + ".bin",
      mime: "application/octet-stream", body,
    });
    for (let i = 0; i < 40; ++i) {
      const key = "extra" + i + ".js";
      payload.presentation.scripts.push({ ...payload.presentation.scripts[0], key });
      payload.content.push({ ...payload.content[0], key, body: Buffer.from("// " + i).toString("base64") });
    }
    payload.executables[0].source = payload.executables[0].source.replace('id: "screen"', 'id: "screen", "data-large": "x".repeat(1200000)');
    const module = "pkg/".repeat(300) + "main.mjs";
    payload.executables[0].logicalModule = module;
    payload.launchManifestText = JSON.stringify({ formatVersion: 1, subsystems: [{ key: "demo", module }] });
  }
  if (serialized) await writeFile(bundlePath, JSON.stringify(payload));
  const input = serialized ? { bundlePath } : { payload };
  let product = await buildBundle({ shell, outputDir, ...input, appId, basePath: "/" + appId + "/" }, fixtureRuntime);
  if (newRuntime) product = await replaceRuntime(product);
  if (release) {
    await writeFile(join(outputDir, "index.html"), '<!doctype html><base href="/' + appId + '/"><body><script type="module" src="./bootstrap.js"></script>');
    await writeFile(join(outputDir, "bootstrap.js"), 'document.body.dataset.shell="' + release + '"; import("./window.js");');
    await writeFile(join(outputDir, "manifest.json"), "{}");
    await writeFile(join(outputDir, "icon.png"), "fixture");
    await finalizeOfflineRelease({ product, release, assets: ["bootstrap.js", "manifest.json", "icon.png?v=123"] });
  }
  return product;
}
