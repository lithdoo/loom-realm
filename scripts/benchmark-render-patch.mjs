// Run this same script against either build, including the pre-patch manager.
import assert from "node:assert/strict";
import { cpus } from "node:os";
import { RenderManager } from "../packages/subsystem/dist/internal/render-manager.js";
import { RendererRenderStore } from "../packages/renderer/dist/internal/render-store.js";
import { encodeForRole, decodeForRole } from "../packages/data/dist/profile-codec.js";

const samples = Number(process.argv[2] ?? 40);
assert(Number.isSafeInteger(samples) && samples > 0);
// A longer run can isolate steady-state patch cost without serializing
// thousands of full snapshots between the incremental measurements.
const incrementalOnly = process.argv.includes("--incremental-only");
const warmup = incrementalOnly ? 250 : 5;
const node = (key, children = [], data = {}, attrs = {}) => ({ key, tag: "lr-item", attrs, data, children });
const terrain = node("terrain", Array.from({ length: 256 }, (_, i) =>
  node("tile" + i, [], { atlas: Array.from({ length: 16 }, (_, j) => ({ j, region: "x".repeat(270) })) })));
const actors = Array.from({ length: 48 }, (_, i) => node("a" + i, [], { tick: 0, metadata: { id: i } }, { x: "0" }));
const scene = (children) => ({ zIndex: 0, roots: [node("scene", [terrain, node("actors", children)])] });
const effect = i => node("fx" + i, [], { amount: i });
const percentile = (values, q) => +[...values].sort((a,b) => a-b)[Math.ceil(q * values.length) - 1].toFixed(4);

async function run(mode, workload) {
  const store = new RendererRenderStore(1);
  store.beginCarrier();
  let children = [...actors, effect(0)];
  const initial = scene(children);
  const manager = new RenderManager();
  const domain = manager.createDomain(initial);
  if (mode === "patch" && !domain.patch) return;
  let sent;
  const send = async message => {
    sent = message;
    return { kind: "sent" };
  };
  const replay = mode === "store-only";
  assert.equal(store.onDomains({ type: "render.domains", domains: ["d1"] }).kind, "accepted");
  manager.setDataPeer({ binding: { generation: 1 }, render: { sendDomains: send, sendSnapshot: send, sendPatch: send } });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(store.onSnapshot(decodeForRole(encodeForRole(sent, "subsystem"), "renderer")).kind, "accepted");
  const read = () => store.readPresentationFacts().domains[0].roots[0];
  const times = [], sizes = [];
  let reused = 0;
  for (let i = 1; i <= samples + warmup; i++) {
    const before = read();
    const ops = [];
    if (workload !== "update") {
      const move = children.at(-2);
      children = [move, ...children.slice(0, -2), effect(i)];
      ops.push({ op: "remove", key: "fx" + (i-1) },
        { op: "move", key: move.key, parentKey: "actors", beforeKey: children[1].key },
        { op: "insert", parentKey: "actors", beforeKey: null, node: effect(i) });
    }
    const nodes = [];
    if (workload !== "structure") {
      for (let j = 0; j < 12; j++) {
        const actor = children[j], attrs = { x: String(i) }, data = { tick: i };
        nodes.push({ key: actor.key, attrs: { set: attrs }, data: { set: data } });
        children[j] = { ...actor, attrs, data: { ...actor.data, ...data } };
      }
      ops.push(...nodes.map(update => ({ op: "update", ...update })));
    }
    const next = scene(children);
    const message = { type: "render.patch", domainId: "d1", baseRevision: i, revision: i+1, ops };
    sent = undefined;
    const start = performance.now();
    let wire, incoming = message;
    if (!replay) {
      if (mode === "replace") domain.replace(next);
      else if (mode === "update") domain.update({ nodes });
      else domain.patch({ ops });
      wire = encodeForRole(sent, "subsystem");
      incoming = decodeForRole(wire, "renderer");
    }
    const result = incoming.type === "render.patch" ? store.onPatch(incoming) : store.onSnapshot(incoming);
    const ms = performance.now() - start;
    assert.equal(result.kind, "accepted");
    assert.equal(incoming.type, mode === "replace" ? "render.snapshot" : "render.patch");
    assert.equal(incoming.revision, i+1);
    const after = read();
    assert.deepEqual(JSON.parse(JSON.stringify(after.children[1].children)), children);
    if (i > warmup) {
      times.push(ms);
      sizes.push(Buffer.byteLength(wire ?? encodeForRole(message, "subsystem")));
      if (before.children[0] === after.children[0] &&
          before.children[0].children[0].data.atlas === after.children[0].children[0].data.atlas) reused++;
    }
    await Promise.resolve();
  }
  assert.deepEqual(JSON.parse(JSON.stringify(read())), scene(children).roots[0]);
  console.log(JSON.stringify({ mode, workload, bytesP50: percentile(sizes, .5),
    msP50: percentile(times, .5), msP95: percentile(times, .95), reused, samples }));
}
console.log({ node: process.version, cpu: cpus()[0].model, samples, warmup, incrementalOnly });
for (const workload of ["structure", "mixed", "update"]) {
  if (!incrementalOnly && workload !== "update") await run("replace", workload);
  await run("store-only", workload);
  await run(workload === "update" ? "update" : "patch", workload);
}
