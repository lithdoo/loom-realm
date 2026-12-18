import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { buildReceipt } from "../../scripts/finalize-offline-release.mjs";
import { deriveProductGeneration, emitProductArtifacts } from "../../scripts/build-identity.mjs";
import { pwaBundleId } from "../../scripts/pwa-bundle-id.mjs";
import { buildPwaBundle, finalizeOfflineRelease } from "../../scripts/build-bundle.mjs";

// Change an actual build input so all four scripts and B belong to another G.
async function replaceRuntime(base, payload) {
  const dir = fileURLToPath(new URL("../../", import.meta.url));
  const entries = ["window", "session-worker", "worker-runner", "service-worker"].map(name => ({
    input: join(dir, "src", (name === "window" || name === "service-worker" ? "bundle-" : "") + name + "-entry.ts"),
    output: name + ".js",
  }));
  const defs = { __LOOMREALM_BUNDLE__: "true", __LOOMREALM_GAME_COMMON_CONTROLS_SOURCE__: JSON.stringify("// changed build input") };
  const generation = await deriveProductGeneration(entries, dir, defs);
  const { outputDir, appId, basePath } = base;
  const bundleId = pwaBundleId(generation, payload);
  await emitProductArtifacts(entries, outputDir, dir, generation, defs);
  const emit = (file, data) => writeFile(join(outputDir, file + ".json"), JSON.stringify(data) + "\n");
  await emit("generation", { version: 1, generation, appId, basePath });
  await emit("installation-launch", { bundleId, presentation: payload.presentation });
  await emit("installation-bundle", { bundleId, ...payload });
  const product = { outputDir, appId, basePath, generation, bundleId };
  return { ...product, receipt: await buildReceipt(product) };
}

export async function build(root, appId, release, title, {
  newRuntime = false, brokenView = false, large = false, bundleParts = false,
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
    for (let i = 0; i < 7; i++) payload.content.push({
      ...payload.content[0], key: i + ".bin", mime: "application/octet-stream",
      body: Buffer.alloc(1048576, i + 1).toString("base64"),
    });
  }
  await writeFile(bundlePath, JSON.stringify(payload));
  let product = await buildPwaBundle({ outputDir, bundlePath, appId, basePath: "/" + appId + "/" });
  if (newRuntime) product = await replaceRuntime(product, payload);
  if (release) {
    await writeFile(join(outputDir, "index.html"), '<!doctype html><body><script type="module" src="./bootstrap.js"></script>');
    await writeFile(join(outputDir, "bootstrap.js"), 'document.body.dataset.shell="' + release + '"; import("./window.js");');
    await writeFile(join(outputDir, "manifest.json"), "{}");
    await writeFile(join(outputDir, "icon.png"), "fixture");
    await finalizeOfflineRelease({ product, release, bundleParts, assets: ["bootstrap.js", "manifest.json", "icon.png?v=123"] });
  }
  return product;
}
