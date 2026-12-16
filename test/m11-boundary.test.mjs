import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const root = new URL("../", import.meta.url);
const read = (relative) => readFile(new URL(relative, root), "utf8");

test("Subsystem exposes Render author operations without wire authority", async () => {
  const index = await read("packages/subsystem/dist/index.d.ts");
  const model = await read("packages/subsystem/dist/model.d.ts");
  const render = await read("packages/subsystem/dist/render.d.ts");
  for (const name of ["RenderNode", "RenderDomainState", "RenderEvent", "RenderDomain"]) {
    assert.match(index, new RegExp(`\\b${name}\\b`));
  }
  assert.match(render, /type RenderNode = RenderNodeV1/);
  assert.match(render, /replace\(state: RenderDomainState\): void/);
  assert.match(render, /update\(update: RenderDomainUpdate\): void/);
  assert.match(render, /patch\(patch: RenderDomainPatch\): void/);
  assert.match(index, /\bRenderDomainPatch\b/);
  assert.match(index, /\bRenderDomainOperation\b/);
  assert.match(render, /readonly ops: readonly RenderDomainOperation\[\]/);
  assert.doesNotMatch(render, /RenderPatchOpV1|RenderPatchV1|RenderNode(?:Move|Insert|Remove|Update)V1/);
  assert.match(render, /emit\(event: RenderEvent\): void/);
  assert.match(index, /\bRenderDomainUpdate\b/);
  assert.doesNotMatch(index, /\bRenderStringDelta\b|\bRenderDataDelta\b|\bRenderNodeUpdate\b/);
  assert.match(render, /close\(\): void/);
  assert.match(model, /createRenderDomain\(initialState: RenderDomainState\): RenderDomain/);
  assert.doesNotMatch(index, /(?:RenderManager|RenderStore|RenderSnapshot|RenderPatch|domainId|generation|revision)/);
});

test("Render staging stays private to each endpoint and off the Data profile", async () => {
  const data = await import("@loomrealm/data");
  assert.deepEqual(Object.keys(data).sort(), [
    "RENDERER_DATA_PROFILE_V3", "createRendererDataPeer", "createSubsystemDataPeer",
  ]);
  for (const name of ["data", "subsystem", "renderer"]) {
    const manifest = JSON.parse(await read(`packages/${name}/package.json`));
    assert.doesNotMatch(JSON.stringify(manifest.exports), /render-patch|\*/);
    assert.doesNotMatch(await read(`packages/${name}/dist/index.d.ts`), /stageRenderPatch|RenderIndex/);
    await assert.rejects(import(`@loomrealm/${name}/dist/internal/shared/render-patch.js`), { code: "ERR_PACKAGE_PATH_NOT_EXPORTED" });
  }
});

test("author order, wire order and replica order agree for array subclasses", async () => {
  const { connectedSender, settle, baseline, committedDomain } =
    await import("./render-update-v1/helpers/render-fixtures.mjs");
  const { encodeForRole, decodeForRole } = await import("../packages/data/dist/profile-codec.js");
  class ReverseList extends Array {
    *[Symbol.iterator]() { for (let i = this.length - 1; i >= 0; i--) yield this[i]; }
  }
  const { manager, domain, messages } = await connectedSender();
  const store = baseline(messages[1].roots);
  const insert = key => ({ op: "insert", parentKey: "root", beforeKey: null,
    node: { key, tag: "sprite", attrs: {}, data: {}, children: [] } });
  domain.patch({ ops: new ReverseList(insert("a"), insert("b")) });
  await settle();
  const decoded = decodeForRole(encodeForRole(messages[2], "subsystem"), "renderer");
  assert.equal(store.onPatch(decoded).kind, "accepted");
  const keys = roots => roots[0].children.map(child => child.key);
  assert.deepEqual(keys(manager.snapshotForQualification().domains[0].state.roots), ["a", "b"]);
  assert.deepEqual(keys(committedDomain(store).roots), ["a", "b"]);
});

test("Renderer keeps Render replica and qualification observation internal", async () => {
  const index = await read("packages/renderer/dist/index.d.ts");
  const control = await read("packages/renderer/dist/control.d.ts");
  const manifest = JSON.parse(await read("packages/renderer/package.json"));
  assert.doesNotMatch(index, /(?:RenderStore|RenderReplica|RenderSubscription|RenderEventTrace)/);
  assert.doesNotMatch(control, /(?:snapshotForQualification|renderQualification|RendererRenderStore)/);
  assert.deepEqual(Object.keys(manifest.dependencies).sort(), [
    "@loomrealm/data",
    "@loomrealm/foundation",
    "@loomrealm/fsdb",
    "@loomrealm/platform-ports",
    "@loomrealm/renderer-control",
    "@loomrealm/wire",
  ]);
});

test("M11 does not introduce forbidden generic Render abstractions", async () => {
  const subsystem = await read("packages/subsystem/dist/internal/render-manager.d.ts");
  const renderer = await read("packages/renderer/dist/internal/render-store.d.ts");
  assert.doesNotMatch(`${subsystem}\n${renderer}`, /(?:Observable|EventBus|VirtualDOM|Reconciler|ComponentRegistry|RenderRPC|Ack|Nack|Resync)/i);
});
