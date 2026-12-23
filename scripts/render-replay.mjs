// Opt-in qualification only. No imports from production, hooks or wire extensions.
import assert from "node:assert/strict";
import { RenderManager } from "../packages/subsystem/dist/internal/render-manager.js";
import { RendererRenderStore } from "../packages/renderer/dist/internal/render-store.js";
import { WebProjector } from "../packages/renderer/dist/internal/web-projector.js";
import { encodeForRole, decodeForRole } from "../packages/data/dist/profile-codec.js";

const now = () => performance.now();
const sessionId = "replay", generation = 1, subsystemKey = "map";
const store = new RendererRenderStore(generation);
store.beginCarrier();
const manager = new RenderManager();
manager.enableUpdateMetricsForQualification();

let counts;
class Element {
  attrs = new Map();
  children = [];
  getAttribute(name) { counts.reads++; return this.attrs.get(name) ?? null; }
  setAttribute(name, value) { counts.writes++; this.attrs.set(name, value); }
  removeAttribute(name) { counts.deletes++; this.attrs.delete(name); }
  get nextSibling() {
    counts.siblings++;
    const list = this.parentNode?.children;
    return list?.[list.indexOf(this) + 1] ?? null;
  }
  remove() {
    if (!this.parentNode) return;
    counts.removes++;
    const list = this.parentNode.children;
    list.splice(list.indexOf(this), 1);
    this.parentNode = null;
  }
  insertBefore(child, before) {
    if (child.parentNode) { counts.moves++; child.remove(); counts.removes--; }
    else counts.inserts++;
    this.children.splice(before ? this.children.indexOf(before) : this.children.length, 0, child);
    child.parentNode = this;
  }
  receiveRenderData() { counts.data++; }
  receiveRenderEvent() { counts.events++; }
}
const document = { body: new Element(), createElement: () => new Element(),
  defaultView: { customElements: { get: () => Element } } };
const projector = new WebProjector({ document, resourceClient: { async resource() { throw Error("unused"); } }, reportFailure(e) { throw e; } });
const domains = () => store.readPresentationFacts().domains;
const source = { read: () => ({ sessionId, subsystems: [{ subsystemKey, generation, eligible: true, domains: domains() }] }) };
const recent = [], slow = [], pending = [];
let follow = 0;
function record(row) {
  recent.push(row);
  if (recent.length > 8) recent.shift();
  if (row.storeMs + row.projectMs > 16) {
    slow.push(recent.slice());
    if (slow.length > 8) slow.shift();
    follow = 8;
  } else if (follow) { slow.at(-1).push(row); follow--; }
}

function copies(before, after, row) {
  if (before === after) return;
  row.arrays++;
  for (let i = 0; i < after.length; i++) {
    const node = after[i];
    const old = before[i]?.key === node.key ? before[i] : before.find(n => n.key === node.key);
    if (!old || old === node) continue;
    row.nodes++;
    copies(old.children, node.children, row);
  }
}

async function send(input) {
  // Do not bill the in-process transport and projector to the author call.
  await Promise.resolve();
  const start = now();
  const text = encodeForRole(input, "subsystem");
  const encoded = now();
  const msg = decodeForRole(text, "renderer");
  const decoded = now();
  const row = msg.type === "render.domains" ? {} : pending.shift();
  Object.assign(row, { sessionId, generation, subsystemKey, type: msg.type,
    domain: msg.domainId, revision: msg.revision, ops: msg.ops?.length, bytes: Buffer.byteLength(text),
    waitMs: Math.max(0, start - (row.queued ?? start)), encodeMs: encoded - start, decodeMs: decoded - encoded,
    nodes: 0, arrays: 0, reads: 0, writes: 0, deletes: 0, siblings: 0, moves: 0, inserts: 0, removes: 0, data: 0, events: 0 });
  counts = row;
  const before = domains()[0]?.roots ?? [];
  const t = now();
  const disposition = msg.type === "render.domains" ? store.onDomains(msg)
    : msg.type === "render.snapshot" ? store.onSnapshot(msg)
    : msg.type === "render.patch" ? store.onPatch(msg) : store.onEvent(msg);
  const committed = now();
  assert.equal(disposition.kind, "accepted");
  if (msg.type === "render.event") projector.deliverRenderEvent({ ...msg, sessionId, subsystemKey, generation });
  else projector.reevaluate(source, () => {});
  row.storeMs = committed - t;
  row.projectMs = now() - committed;
  copies(before, domains()[0]?.roots ?? before, row);
  record(row);
  return { kind: "sent" };
}
const peer = { binding: { generation, subsystemKey }, render: {
  sendDomains: send, sendSnapshot: send, sendPatch: send, sendEvent: send,
} };
const node = (key, children = []) => ({ key, tag: "lr-test", data: {}, children,
  attrs: { x: "0", y: "0", alpha: "255", elapsed: "0", frame: "1", rank: "0", dir: "l", visible: "true" } });
const state = { zIndex: 0, roots: [node("scene", Array.from({ length: 320 }, (_, i) => node("v" + i)))] };
const domain = manager.createDomain(state);
const turn = () => new Promise(resolve => setImmediate(resolve));
const results = [];
function enqueue(label, action) {
  const row = { label };
  const start = now();
  pending.push(row);
  action();
  row.queued = now();
  row.authorMs = row.queued - start;
  results.push(row);
  return row;
}
async function measure(label, action) {
  const row = enqueue(label, action);
  row.depth = manager.snapshotForQualification().pendingWork;
  // Exclude the detached qualification snapshot from queue timing.
  row.queued = now();
  await turn();
  const { lastUpdate } = manager.snapshotForQualification();
  if (label.startsWith("update")) row.authorCopies = lastUpdate?.structuralNodeClones;
  assert.equal(pending.length, 0);
}
await measure("baseline", () => manager.setDataPeer(peer));
for (const size of [1, 12, 48, 96]) {
  await measure("update" + size, () => domain.update({ nodes: Array.from({ length: size },
    (_, i) => ({ key: "v" + i, attrs: { set: { elapsed: String(size) } } })) }));
}
const insert = i => ({ op: "insert", parentKey: "scene", beforeKey: null, node: node("n" + i) });
await measure("append", () => domain.patch({ ops: Array.from({ length: 12 }, (_, i) => insert(i)) }));
await measure("remove", () => domain.patch({ ops: Array.from({ length: 12 }, (_, i) => ({ op: "remove", key: "n" + i })) }));
await measure("mixed + stacking fallback", () => domain.patch({ zIndex: 1, ops: [
  insert(12), { op: "move", key: "n12", parentKey: "scene", beforeKey: "v1" },
  ...["1", "2"].map(x => ({ op: "update", key: "v0", attrs: { set: { x } } })),
  { op: "remove", key: "n12" },
] }));
await measure("event", () => domain.emit({ name: "hit", targetKey: "v0", data: {} }));
assert.equal(results.at(-1).events, 1);
await measure("replace", () => domain.replace(state));
// The controlled peer deliberately holds one publication until the next
// microtask. Observe queue depth and preserve the update/event/update fence.
const change = x => domain.update({ nodes: [{ key: "v0", attrs: { set: { x } } }] });
enqueue("before", () => change("1"));
enqueue("fence", () => domain.emit({ name: "hit", targetKey: "v0", data: {} }));
enqueue("after", () => change("2"));
const queuedBehindInFlight = manager.snapshotForQualification().pendingWork;
assert.equal(queuedBehindInFlight, 2);
for (const row of pending) row.queued = now();
await turn();
assert.deepEqual(results.slice(-3).map(r => r.type), ["render.patch", "render.event", "render.patch"]);
assert.equal(results.at(-1).revision, results.at(-3).revision + 1);
const beforeFailure = store.snapshotForQualification().domains[0];
const rejected = store.onPatch({
  type: "render.patch", domainId: beforeFailure.domainId,
  baseRevision: beforeFailure.revision, revision: beforeFailure.revision + 1,
  ops: [
    { op: "update", key: "v0", attrs: { set: { x: "3" } } },
    { op: "update", key: "v1", attrs: { remove: ["missing"] } },
  ],
});
assert.equal(rejected.kind, "protocol-fatal");
assert.equal(store.snapshotForQualification().domains[0].roots, beforeFailure.roots);
console.log(JSON.stringify({ results, queuedBehindInFlight, rejected: rejected.kind, slow }, null, 2));
