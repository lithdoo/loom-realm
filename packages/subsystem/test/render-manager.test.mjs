import test from "node:test";
import assert from "node:assert/strict";
import { RenderManager } from "../dist/internal/render-manager.js";

const state = (roots, zIndex = 0) => ({ zIndex, roots });
const node = (key, children = [], tag = "sprite", attrs = {}, data = {}) => ({
  key,
  tag,
  attrs,
  data,
  children,
});
const turn = () => new Promise((resolve) => setImmediate(resolve));
const settle = async () => { for (let index = 0; index < 8; index += 1) await turn(); };

function peer(generation = 1, hooks = {}) {
  const messages = [];
  const send = async (message) => {
    messages.push(message);
    const result = await hooks.send?.(message);
    return result ?? { kind: "sent" };
  };
  return {
    binding: { subsystemKey: "demo", generation, dataProfile: "loomrealm.renderer-data/3" },
    render: {
      sendDomains: send,
      sendSnapshot: send,
      sendPatch: send,
      sendEvent: send,
    },
    close: async () => {},
    messages,
  };
}

test("RenderDomain commits detached local authority and enforces lifetime identity", () => {
  const manager = new RenderManager();
  const source = state([node("root", [], "sprite", { x: "1" }, { nested: { value: 1 } })], 4);
  const domain = manager.createDomain(source);
  source.roots[0].attrs.x = "changed";
  source.roots[0].data.nested.value = 9;
  assert.equal(manager.snapshotForQualification().domains[0].state.roots[0].attrs.x, "1");
  assert.equal(manager.snapshotForQualification().domains[0].state.roots[0].data.nested.value, 1);

  assert.throws(() => domain.replace(state([node("root", [], "other")])), /tag/);
  assert.equal(manager.snapshotForQualification().domains[0].state.zIndex, 4);
  domain.replace(state([]));
  assert.throws(() => domain.replace(state([node("root")])), /reused/);
  assert.throws(() => domain.emit({ targetKey: "root", name: "hit", data: {} }), /Stale/);
  domain.close();
  domain.close();
  assert.throws(() => domain.replace(state([])), /closed/);
  assert.throws(() => domain.update({ zIndex: 1 }), /closed/);
  assert.throws(() => domain.emit({ targetKey: "root", name: "hit", data: {} }), /closed/);
});

test("Render author validation is atomic and zIndex is a signed safe integer", () => {
  const manager = new RenderManager();
  assert.throws(() => manager.createDomain({ zIndex: 0, roots: [], extra: true }), TypeError);
  assert.throws(() => manager.createDomain(state([node("same"), node("same")])), TypeError);
  const cyclic = node("cycle");
  cyclic.children.push(cyclic);
  assert.throws(() => manager.createDomain(state([cyclic])), TypeError);
  const sparse = [];
  sparse.length = 1;
  assert.throws(() => manager.createDomain(state(sparse)), TypeError);
  const wide = manager.createDomain(state([], 2_147_483_648));
  wide.close();
  assert.throws(() => manager.createDomain(state([], Number.MAX_SAFE_INTEGER + 1)), TypeError);
  assert.equal(manager.snapshotForQualification().domains.length, 0);
  const domain = manager.createDomain(state([node("a")]));
  assert.throws(() => domain.emit({ targetKey: "a", name: "", data: {} }), TypeError);
  assert.equal(manager.snapshotForQualification().domains[0].state.roots[0].key, "a");
});

test("Render author validation rejects non-scalar strings in generic data synchronously", () => {
  const manager = new RenderManager();
  assert.throws(() => manager.createDomain(state([
    node("root", [], "sprite", {}, { value: "\ud800" }),
  ])), /Unicode/);
  const domain = manager.createDomain(state([
    node("root", [], "sprite", {}, { value: "😀" }),
  ]));
  assert.throws(() => domain.replace(state([
    node("root", [], "sprite", {}, { nested: ["\udc00"] }),
  ])), /Unicode/);
  assert.throws(() => domain.emit({ targetKey: "root", name: "tick", data: { value: "\ud800" } }), /Unicode/);
  assert.equal(manager.snapshotForQualification().domains[0].state.roots[0].data.value, "😀");
});

test("fresh carrier publishes Registry then baseline and orders Event after target", async () => {
  const manager = new RenderManager();
  const domain = manager.createDomain(state([node("root")], 2));
  const current = peer();
  manager.setDataPeer(current);
  domain.emit({ targetKey: "root", name: "ready", data: { n: 1 } });
  await settle();
  assert.deepEqual(current.messages.map(({ type }) => type), [
    "render.domains",
    "render.snapshot",
    "render.event",
  ]);
  assert.equal(current.messages[1].revision, 1);
  assert.equal(current.messages[2].targetKey, "root");

  manager.setDataPeer(null);
  domain.emit({ targetKey: "root", name: "lost", data: {} });
  const fresh = peer();
  manager.setDataPeer(fresh);
  await settle();
  assert.deepEqual(fresh.messages.map(({ type }) => type), ["render.domains", "render.snapshot"]);
  assert.equal(fresh.messages[1].domainId, current.messages[1].domainId);
  assert.equal(fresh.messages[1].revision, 1);
});

test("close discards pending Domain work and waits for an already-started send before removal", async () => {
  let releaseSnapshot;
  const gate = new Promise((resolve) => { releaseSnapshot = resolve; });
  const manager = new RenderManager();
  const domain = manager.createDomain(state([node("root")]));
  const current = peer(1, {
    async send(message) {
      if (message.type === "render.snapshot") await gate;
    },
  });
  manager.setDataPeer(current);
  await turn();
  await turn();
  assert.deepEqual(current.messages.map(({ type }) => type), ["render.domains", "render.snapshot"]);
  domain.emit({ targetKey: "root", name: "pending", data: {} });
  domain.replace(state([node("root", [], "sprite", { x: "2" })]));
  domain.close();
  assert.equal(current.messages.length, 2);
  releaseSnapshot();
  await settle();
  assert.deepEqual(current.messages.map(({ type }) => type), [
    "render.domains",
    "render.snapshot",
    "render.domains",
  ]);
  assert.deepEqual(current.messages[2].domains, []);
});

test("revision exhaustion rolls one live business Domain to a fresh wire identity", async () => {
  const manager = new RenderManager();
  const domain = manager.createDomain(state([node("root")]));
  const current = peer();
  manager.setDataPeer(current);
  await settle();
  const oldId = current.messages[1].domainId;
  manager.setRevisionForQualification(oldId, Number.MAX_SAFE_INTEGER);
  domain.replace(state([node("root", [], "sprite", { x: "2" })]));
  await settle();
  assert.deepEqual(current.messages.slice(-2).map(({ type }) => type), [
    "render.domains",
    "render.snapshot",
  ]);
  const replacement = current.messages.at(-1);
  assert.notEqual(replacement.domainId, oldId);
  assert.equal(replacement.revision, 1);
  assert.deepEqual(current.messages.at(-2).domains, [replacement.domainId]);
});

test("revision exhaustion publishes the latest authority when later state work is pending", async () => {
  let releaseEvent;
  const eventGate = new Promise((resolve) => { releaseEvent = resolve; });
  let blockEvent = false;
  const manager = new RenderManager();
  const domain = manager.createDomain(state([node("root", [], "sprite", {}, { n: 0 })]));
  const current = peer(1, {
    async send(message) {
      if (blockEvent && message.type === "render.event") await eventGate;
    },
  });
  manager.setDataPeer(current);
  await settle();
  const oldId = current.messages[1].domainId;
  blockEvent = true;
  domain.emit({ targetKey: "root", name: "hold", data: {} });
  await turn();
  manager.setRevisionForQualification(oldId, Number.MAX_SAFE_INTEGER);
  domain.update({ nodes: [{ key: "root", data: { set: { n: 1 } } }] });
  domain.update({ nodes: [{ key: "root", data: { set: { n: 2 } } }] });
  releaseEvent();
  await settle();
  const replacement = current.messages.at(-1);
  assert.equal(replacement.type, "render.snapshot");
  assert.notEqual(replacement.domainId, oldId);
  assert.equal(replacement.revision, 1);
  assert.equal(replacement.roots[0].data.n, 2);
  assert.equal(manager.snapshotForQualification().domains[0].state.roots[0].data.n, 2);
});

test("Runtime cleanup closes every still-live RenderDomain", () => {
  const manager = new RenderManager();
  const domain = manager.createDomain(state([node("root")]));
  manager.closeAll();
  assert.throws(() => domain.replace(state([])), /closed/);
  assert.throws(() => manager.createDomain(state([])), /closed/);
});

test("Domain count and publication backlog exceed historical caps without dropping Events", async () => {
  const unbounded = new RenderManager();
  for (let index = 0; index < 257; index += 1) unbounded.createDomain(state([]));
  assert.equal(unbounded.snapshotForQualification().domains.length, 257);

  let releaseSnapshot;
  const gate = new Promise((resolve) => { releaseSnapshot = resolve; });
  const manager = new RenderManager();
  const domain = manager.createDomain(state([node("root")]));
  let blocked = true;
  const current = peer(1, {
    async send(message) {
      if (blocked && message.type === "render.snapshot") await gate;
    },
  });
  manager.setDataPeer(current);
  await turn();
  await turn();
  for (let index = 0; index < 1_500; index += 1) {
    assert.doesNotThrow(() => domain.emit({ targetKey: "root", name: "pulse", data: { index } }));
  }
  assert.doesNotThrow(() => domain.replace(state([node("root", [], "sprite", { final: "yes" })])));
  assert.ok(manager.snapshotForQualification().pendingWork > 1_024);
  blocked = false;
  releaseSnapshot();
  await settle();
  assert.equal(current.messages.filter(({ type }) => type === "render.event").length, 1_500);
  assert.equal(current.messages.at(-1).type, "render.snapshot");
  assert.equal(current.messages.at(-1).roots[0].attrs.final, "yes");
});

test("retained Event is an authoritative coalescing barrier", async () => {
  let release;
  let blockNext = false;
  const gate = new Promise((resolve) => { release = resolve; });
  const manager = new RenderManager();
  const domain = manager.createDomain(state([node("root")]));
  const current = peer(1, {
    async send(message) {
      if (blockNext && message.type === "render.snapshot") {
        blockNext = false;
        await gate;
      }
    },
  });
  manager.setDataPeer(current);
  await settle();
  blockNext = true;
  domain.replace(state([node("root", [], "sprite", { phase: "before" })]));
  domain.emit({ targetKey: "root", name: "barrier", data: {} });
  domain.replace(state([node("root", [], "sprite", { phase: "after" })]));
  await turn();
  release();
  await settle();
  assert.deepEqual(current.messages.slice(-3).map(({ type }) => type), [
    "render.snapshot",
    "render.event",
    "render.snapshot",
  ]);
  assert.equal(current.messages.at(-3).roots[0].attrs.phase, "before");
  assert.equal(current.messages.at(-1).roots[0].attrs.phase, "after");
});

test("an Event is a coalescing barrier only for its own Domain", async () => {
  let release;
  let blockNext = false;
  const gate = new Promise((resolve) => { release = resolve; });
  const manager = new RenderManager();
  const first = manager.createDomain(state([node("first")]));
  const second = manager.createDomain(state([node("second")]));
  const current = peer(1, {
    async send(message) {
      if (blockNext && message.type === "render.snapshot") {
        blockNext = false;
        await gate;
      }
    },
  });
  manager.setDataPeer(current);
  await settle();
  blockNext = true;
  first.replace(state([node("first", [], "sprite", { phase: "blocked" })]));
  second.replace(state([node("second", [], "sprite", { phase: "before" })]));
  first.emit({ targetKey: "first", name: "barrier", data: {} });
  second.replace(state([node("second", [], "sprite", { phase: "after" })]));
  await turn();
  release();
  await settle();
  const tail = current.messages.slice(-3);
  assert.deepEqual(tail.map(({ type }) => type), [
    "render.snapshot",
    "render.snapshot",
    "render.event",
  ]);
  assert.equal(tail[1].domainId, current.messages[2].domainId);
  assert.equal(tail[1].roots[0].attrs.phase, "after");
});

test("an unemitted create-close lifecycle never publishes stale Domain presence", async () => {
  let releaseRegistry;
  const gate = new Promise((resolve) => { releaseRegistry = resolve; });
  let first = true;
  const manager = new RenderManager();
  const current = peer(1, {
    async send(message) {
      if (first && message.type === "render.domains") {
        first = false;
        await gate;
      }
    },
  });
  manager.setDataPeer(current);
  const domain = manager.createDomain(state([node("ephemeral")]));
  domain.close();
  releaseRegistry();
  await settle();
  assert.ok(current.messages.every((message) =>
    message.type !== "render.domains" || message.domains.length === 0));
  assert.equal(current.messages.some(({ type }) => type === "render.snapshot"), false);
});

test("RenderDomain.update mutates existing node attrs/data/zIndex without a Snapshot after baseline", async () => {
  const manager = new RenderManager();
  const nested = { value: 1, keep: { huge: "x".repeat(32) } };
  const domain = manager.createDomain(state([node("root", [node("child")], "sprite", { x: "1" }, nested)]));
  const current = peer();
  manager.setDataPeer(current);
  await settle();
  const before = manager.snapshotForQualification().domains[0].state.roots[0];
  domain.update({
    zIndex: 9,
    nodes: [{
      key: "root",
      attrs: { set: { x: "2" }, remove: [] },
      data: { set: { value: 7 } },
    }],
  });
  const source = { zIndex: 3, nodes: [{ key: "root", data: { set: { value: 8 } } }] };
  domain.update(source);
  source.nodes[0].data.set.value = 99;
  await settle();
  const patches = current.messages.filter(({ type }) => type === "render.patch");
  assert.equal(current.messages.filter(({ type }) => type === "render.snapshot").length, 1);
  assert.equal(patches.length, 2);
  assert.equal(patches[0].baseRevision, 1);
  assert.equal(patches[0].revision, 2);
  assert.equal(patches[0].zIndex, 9);
  assert.equal(patches[0].ops[0].op, "update");
  assert.equal(patches[0].ops[0].key, "root");
  assert.equal(patches[0].ops[0].attrs.set.x, "2");
  assert.deepEqual(patches[0].ops[0].attrs.remove, []);
  assert.equal(patches[0].ops[0].data.set.value, 7);
  assert.equal(patches[1].ops[0].data.set.value, 8);
  const after = manager.snapshotForQualification().domains[0].state.roots[0];
  assert.equal(after.attrs.x, "2");
  assert.equal(after.data.value, 8);
  assert.equal(after.data.keep.huge, before.data.keep.huge);
  assert.equal(after.children[0].key, "child");
});

test("large attrs/data remove uses one membership probe per current member", () => {
  const memberCount = 10_000;
  const removeCount = 5_000;
  const attrs = Object.fromEntries(Array.from({ length: memberCount }, (_, index) => [`attr-${index}`, String(index)]));
  const data = Object.fromEntries(Array.from({ length: memberCount }, (_, index) => [`data-${index}`, index]));
  const manager = new RenderManager();
  manager.enableUpdateMetricsForQualification();
  const domain = manager.createDomain(state([node("root", [], "sprite", attrs, data)]));

  domain.update({
    nodes: [{
      key: "root",
      attrs: { remove: Array.from({ length: removeCount }, (_, index) => `attr-${index}`) },
      data: { remove: Array.from({ length: removeCount }, (_, index) => `data-${index}`) },
    }],
  });

  const qualification = manager.snapshotForQualification();
  assert.equal(Object.keys(qualification.domains[0].state.roots[0].attrs).length, memberCount - removeCount);
  assert.equal(Object.keys(qualification.domains[0].state.roots[0].data).length, memberCount - removeCount);
  assert.equal(qualification.lastUpdate.deltaCurrentMembers, memberCount * 2);
  assert.equal(qualification.lastUpdate.deltaRemovedMembers, removeCount * 2);
  assert.equal(qualification.lastUpdate.deltaMembershipProbes, memberCount * 2);
  console.log("RENDER_DELTA_COMPLEXITY", JSON.stringify({
    currentMembers: qualification.lastUpdate.deltaCurrentMembers,
    removedMembers: qualification.lastUpdate.deltaRemovedMembers,
    membershipProbes: qualification.lastUpdate.deltaMembershipProbes,
  }));
});

test("RenderDomain.update is local-atomic and distinguishes missing from explicit undefined", () => {
  const manager = new RenderManager();
  const domain = manager.createDomain(state([node("root", [], "sprite", { x: "1" }, { n: 1 })], 4));
  assert.throws(() => domain.update({}), TypeError);
  assert.throws(() => domain.update({ zIndex: undefined }), TypeError);
  assert.throws(() => domain.update({ nodes: undefined }), TypeError);
  assert.throws(() => domain.update({ nodes: [] }), TypeError);
  assert.throws(() => domain.update({ nodes: [{ key: "missing", data: { set: { n: 2 } } }] }), TypeError);
  assert.throws(() => domain.update({ nodes: [{ key: "root", data: { remove: ["missing"] } }] }), TypeError);
  assert.throws(() => domain.update({
    nodes: [
      { key: "root", data: { set: { n: 2 } } },
      { key: "root", attrs: { set: { x: "9" } } },
    ],
  }), TypeError);
  const extra = []; extra[0] = { key: "root", data: { set: { n: 2 } } }; extra.foo = true;
  assert.throws(() => domain.update({ nodes: extra }), TypeError);
  const hidden = [{ key: "root", data: { set: { n: 2 } } }];
  Object.defineProperty(hidden, "hidden", { value: true });
  assert.throws(() => domain.update({ nodes: hidden }), TypeError);
  const symbolic = [{ key: "root", data: { set: { n: 2 } } }];
  symbolic[Symbol("extra")] = true;
  assert.throws(() => domain.update({ nodes: symbolic }), TypeError);
  let observed = 0;
  const indexedAccessor = [];
  Object.defineProperty(indexedAccessor, "0", {
    enumerable: true,
    get() {
      observed += 1;
      return { key: "root", data: { set: { n: 2 } } };
    },
  });
  indexedAccessor.length = 1;
  assert.throws(() => domain.update({ nodes: indexedAccessor }), TypeError);
  assert.equal(observed, 0);
  const removeAccessor = [];
  Object.defineProperty(removeAccessor, "0", {
    enumerable: true,
    get() {
      observed += 1;
      return "n";
    },
  });
  removeAccessor.length = 1;
  assert.throws(() => domain.update({ nodes: [{ key: "root", data: { remove: removeAccessor } }] }), TypeError);
  assert.equal(observed, 0);
  const accessor = { nodes: [{ key: "root", data: { set: { n: 2 } } }] };
  Object.defineProperty(accessor, "zIndex", { get() { return 1; }, enumerable: true });
  assert.throws(() => domain.update(accessor), TypeError);
  domain.update({ zIndex: 2_147_483_648 });
  assert.throws(() => domain.update({ zIndex: Number.MAX_SAFE_INTEGER + 1 }), TypeError);
  assert.equal(manager.snapshotForQualification().domains[0].state.roots[0].attrs.x, "1");
  assert.equal(manager.snapshotForQualification().domains[0].state.roots[0].data.n, 1);
  assert.equal(manager.snapshotForQualification().domains[0].state.zIndex, 2_147_483_648);
  domain.update({ zIndex: 4 });
  assert.equal(manager.snapshotForQualification().domains[0].state.zIndex, 4);
});

test("baseline in-flight update stays a Snapshot and later updates become Patches", async () => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const manager = new RenderManager();
  const domain = manager.createDomain(state([node("root")], 1));
  const current = peer(1, {
    async send(message) {
      if (message.type === "render.snapshot") await gate;
    },
  });
  manager.setDataPeer(current);
  domain.update({ nodes: [{ key: "root", data: { set: { phase: "during-baseline" } } }] });
  await turn();
  assert.equal(current.messages.some(({ type }) => type === "render.patch"), false);
  release();
  await settle();
  domain.update({ nodes: [{ key: "root", data: { set: { phase: "after" } } }] });
  await settle();
  const types = current.messages.map(({ type }) => type);
  assert.deepEqual(types, ["render.domains", "render.snapshot", "render.patch"]);
  assert.equal(current.messages[1].roots[0].data.phase, "during-baseline");
  assert.equal(current.messages[2].ops[0].data.set.phase, "after");
  assert.equal(current.messages[2].baseRevision, 1);
});

test("Event barrier keeps later updates from coalescing into an earlier Snapshot", async () => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const manager = new RenderManager();
  const domain = manager.createDomain(state([node("root")]));
  const current = peer(1, {
    async send(message) {
      if (message.type === "render.snapshot" && message.roots[0].attrs.phase === "first") await gate;
    },
  });
  manager.setDataPeer(current);
  await settle();
  domain.replace(state([node("root", [], "sprite", { phase: "first" })]));
  domain.emit({ targetKey: "root", name: "barrier", data: {} });
  domain.update({ nodes: [{ key: "root", attrs: { set: { phase: "after" } } }] });
  await turn();
  release();
  await settle();
  const tail = current.messages.slice(-3);
  assert.deepEqual(tail.map(({ type }) => type), ["render.snapshot", "render.event", "render.patch"]);
  assert.equal(tail[0].roots[0].attrs.phase, "first");
  assert.equal(tail[2].ops[0].attrs.set.phase, "after");
});

test("backlog beyond 1024 retains the latest same-Domain authority", async () => {
  let release;
  let blockSnapshots = false;
  const gate = new Promise((resolve) => { release = resolve; });
  const manager = new RenderManager();
  const domain = manager.createDomain(state([node("root")]));
  const current = peer(1, {
    async send(message) {
      if (blockSnapshots && message.type === "render.snapshot") await gate;
    },
  });
  manager.setDataPeer(current);
  await settle();
  blockSnapshots = true;
  domain.replace(state([node("root", [], "sprite", { phase: "hold" })]));
  await turn();
  await turn();
  for (let index = 0; index < 1_024; index += 1) {
    domain.update({ nodes: [{ key: "root", data: { set: { n: index } } }] });
  }
  assert.ok(manager.snapshotForQualification().pendingWork >= 1_024);
  domain.update({ nodes: [{ key: "root", data: { set: { n: 2048 } } }] });
  assert.ok(manager.snapshotForQualification().pendingWork > 1_024);
  release();
  await settle();
  assert.equal(manager.snapshotForQualification().domains[0].state.roots[0].data.n, 2048);
});

test("zIndex-only update maps to an empty-ops Patch", async () => {
  const manager = new RenderManager();
  const domain = manager.createDomain(state([node("root")], 1));
  const current = peer();
  manager.setDataPeer(current);
  await settle();
  domain.update({ zIndex: 8 });
  await settle();
  const patch = current.messages.find(({ type }) => type === "render.patch");
  assert.equal(patch.zIndex, 8);
  assert.deepEqual(patch.ops, []);
});

test("send failure invalidates the old peer instead of retrying a Patch", async () => {
  const manager = new RenderManager();
  const domain = manager.createDomain(state([node("root")]));
  let calls = 0;
  const current = peer(1, {
    async send() {
      calls += 1;
      if (calls > 2) return { kind: "terminal", terminal: { kind: "carrier-lost" } };
      return { kind: "sent" };
    },
  });
  manager.setDataPeer(current);
  await settle();
  domain.update({ nodes: [{ key: "root", data: { set: { n: 1 } } }] });
  await settle();
  domain.update({ nodes: [{ key: "root", data: { set: { n: 2 } } }] });
  await settle();
  assert.equal(manager.snapshotForQualification().pendingWork, 0);
});

test("update op count exceeds the historical 4096 cap atomically", () => {
  const roots = Array.from({ length: 4096 }, (_, index) => node(`n${index}`));
  const manager = new RenderManager();
  const domain = manager.createDomain(state(roots));
  domain.update({
    nodes: roots.map((item) => ({ key: item.key, data: { set: { n: 1 } } })),
  });
  assert.equal(manager.snapshotForQualification().domains[0].state.roots[0].data.n, 1);
  const overflow = Array.from({ length: 4097 }, (_, index) => node(`k${index}`));
  const other = manager.createDomain(state(overflow));
  assert.doesNotThrow(() => other.update({
    nodes: overflow.map((item) => ({ key: item.key, data: { set: { n: 1 } } })),
  }));
  assert.equal(manager.snapshotForQualification().domains[1].state.roots[0].data.n, 1);
});

test("fresh generation resets wire identity history while same-generation replacement preserves it", async () => {
  const manager = new RenderManager();
  const retired = manager.createDomain(state([node("retired")]));
  const first = peer(1);
  manager.setDataPeer(first);
  await settle();
  assert.equal(first.messages[1].domainId, "d1");
  retired.close();
  const domain = manager.createDomain(state([node("same")]));
  await settle();
  assert.equal(first.messages.at(-1).domainId, "d2");

  domain.replace(state([]));
  const sameGeneration = peer(1);
  manager.setDataPeer(sameGeneration);
  assert.throws(() => domain.replace(state([node("same")])), /reused/);

  const freshGeneration = peer(2);
  manager.setDataPeer(freshGeneration);
  domain.replace(state([node("same")]));
  await settle();
  assert.equal(freshGeneration.messages[0].type, "render.domains");
  assert.equal(freshGeneration.messages[0].domains[0], "d1");
  assert.equal(freshGeneration.messages[1].type, "render.snapshot");
  assert.equal(freshGeneration.messages[1].domainId, "d1");
  assert.equal(freshGeneration.messages[1].revision, 1);
});

test("queued Event from an old carrier is never replayed to its replacement", async () => {
  let releaseSnapshot;
  const gate = new Promise((resolve) => { releaseSnapshot = resolve; });
  const manager = new RenderManager();
  const domain = manager.createDomain(state([node("root")]));
  const oldCarrier = peer(1, {
    async send(message) {
      if (message.type === "render.snapshot") await gate;
    },
  });
  manager.setDataPeer(oldCarrier);
  await turn();
  await turn();
  domain.emit({ targetKey: "root", name: "old", data: {} });

  const replacement = peer(1);
  manager.setDataPeer(replacement);
  releaseSnapshot();
  await settle();
  assert.deepEqual(replacement.messages.map(({ type }) => type), ["render.domains", "render.snapshot"]);
});

test("Render authoring exceeds historical node, tree-depth, and attrs caps", () => {
  const manager = new RenderManager();
  const wideAttrs = Object.fromEntries(Array.from({ length: 257 }, (_, index) => [`attr-${index}`, "v"]));
  const manyRoots = Array.from({ length: 16_385 }, (_, index) => node(`n${index}`));
  manyRoots[0].attrs = wideAttrs;
  assert.doesNotThrow(() => manager.createDomain(state(manyRoots)));
  let deep = node("deep-40");
  for (let depth = 39; depth >= 1; depth -= 1) deep = node(`deep-${depth}`, [deep]);
  assert.doesNotThrow(() => manager.createDomain(state([deep])));
  assert.equal(manager.snapshotForQualification().domains.length, 2);
});

test("backlog retains every accepted Event before later authoritative work", async () => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const manager = new RenderManager();
  const domain = manager.createDomain(state([node("root")]));
  const current = peer(1, {
    async send(message) {
      if (message.type === "render.snapshot" && message.roots[0].data?.hold === 1) await gate;
    },
  });
  manager.setDataPeer(current);
  await settle();
  domain.replace(state([node("root", [], "sprite", {}, { hold: 1 })]));
  await turn();
  for (let index = 0; index < 1_024; index += 1) {
    domain.emit({ targetKey: "root", name: "pulse", data: { index } });
  }
  assert.ok(manager.snapshotForQualification().pendingWork >= 1_024);
  domain.update({ nodes: [{ key: "root", data: { set: { hold: 2 } } }] });
  assert.ok(manager.snapshotForQualification().pendingWork > 1_024);
  release();
  await settle();
  assert.equal(current.messages.filter(({ type }) => type === "render.event").length, 1_024);
  assert.equal(current.messages.at(-1).type, "render.patch");
  assert.equal(current.messages.at(-1).ops[0].data.set.hold, 2);
});

test("ordered patch detaches inputs, fences events and shares immutable state across rebaseline", async () => {
  const manager = new RenderManager();
  const domain = manager.createDomain(state([node("root", [node("static"), node("b"), node("a")],
    "group", {}, { retained: { list: [1, 2] } })]));
  const first = peer();
  manager.setDataPeer(first);
  await settle();
  const before = first.messages[1].roots[0];
  const birth = node("fresh", [node("label")], "sprite", {}, { nested: { x: 1 } });
  const payload = { tick: [4] };
  const ops = [
    { op: "insert", node: birth, parentKey: "root", beforeKey: "b" },
    { op: "move", key: "a", parentKey: "fresh", beforeKey: "label" },
    { op: "update", key: "label", attrs: { set: { text: "hit" } } },
    { op: "update", key: "root", data: { set: { payload } } },
    { op: "remove", key: "b" },
  ];
  domain.emit({ targetKey: "b", name: "before", data: {} });
  domain.patch({ zIndex: -3, ops });
  domain.emit({ targetKey: "label", name: "after", data: {} });
  domain.update({ nodes: [{ key: "a", attrs: { set: { x: "5" } } }] });
  ops.length = 0;
  birth.data.nested.x = 99;
  payload.tick[0] = 42;
  await settle();
  assert.deepEqual(first.messages.slice(2).map(m => m.name ?? [m.type, m.baseRevision, m.revision]),
    ["before", ["render.patch", 1, 2], "after", ["render.patch", 2, 3]]);
  const patch = first.messages[3];
  assert.equal(patch.zIndex, -3);
  assert.equal(patch.ops.length, 5);
  assert.equal(patch.ops[0].node.data.nested.x, 1);
  assert.equal(patch.ops[0].node.children.length, 1, "wire insert precedes the move");
  assert.equal(patch.ops[3].data.set.payload.tick[0], 4);
  assert.deepEqual(before.children.map(n => n.key), ["static", "b", "a"]);
  assert.throws(() => domain.emit({ targetKey: "b", name: "stale", data: {} }), /Stale/);

  const second = peer();
  manager.setDataPeer(second);
  await settle();
  const baseline = second.messages[1];
  const after = baseline.roots[0];
  assert.equal(baseline.revision, 1);
  assert.equal(baseline.zIndex, -3);
  assert.equal(after.children[0], before.children[0]);
  assert.equal(after.data.retained, before.data.retained);
  assert.deepEqual(after.children.map(n => n.key), ["static", "fresh"]);
  assert.deepEqual(after.children[1].children.map(n => n.key), ["a", "label"]);
  assert.equal(after.children[1].children[0].attrs.x, "5");
  assert.equal(after.children[1].children[1].attrs.text, "hit");
  assert.ok(Object.isFrozen(after.children[1].children));
  assert.throws(() => domain.replace(state([node("b")])), /reused/);
  domain.patch({ ops: [], zIndex: 0 });
  await settle();
  assert.equal(second.messages[2].baseRevision, 1);
  assert.equal(second.messages[2].revision, 2);
});

test("invalid patch rolls back keys, index, queue and zIndex even after insert, move and removal", async () => {
  const manager = new RenderManager();
  const domain = manager.createDomain(state([node("p", [node("a"), node("b", [node("c")])])]));
  const current = peer();
  manager.setDataPeer(current);
  await settle();
  const before = manager.snapshotForQualification();
  const insert = { op: "insert", parentKey: "p", beforeKey: null, node: node("new") };
  const prefix = [insert, { op: "move", key: "a", parentKey: "new", beforeKey: null },
    { op: "remove", key: "b" }, { op: "update", key: "p", data: { set: { i: 4 } } }];
  for (const last of [
    { ...insert, node: node("c") }, { ...insert, node: node("nested", [node("a")]) },
    { op: "move", key: "p", parentKey: "a", beforeKey: null },
    { op: "move", key: "a", parentKey: "p", beforeKey: "c" },
    { op: "update", key: "p", data: { remove: ["absent"] } },
    { op: "remove", key: "c" },
  ]) assert.throws(() => domain.patch({ ops: [...prefix, last], zIndex: 7 }), TypeError);
  for (const invalid of [
    {}, { ops: [] }, { ops: new Array(1) }, { ops: [insert], revision: 1 },
    { ops: [insert], zIndex: undefined }, { ops: [], zIndex: 1.5 },
    { ops: [{ ...insert, beforeKey: undefined }] }, { ops: [{ ...insert, node: node("z", [node("z")]) }] },
    { ops: [{ op: "remove", key: "a", tag: "extra" }] }, { ops: [{ op: "unknown" }] },
    { ops: [{ op: "update", key: "a", data: { set: { n: Infinity } } }] },
    { ops: [{ get op() { assert.fail("must not invoke accessor"); } }] },
  ]) assert.throws(() => domain.patch(invalid), TypeError);
  assert.deepEqual(manager.snapshotForQualification(), before);
  assert.equal(current.messages.length, 2);
  domain.patch({ ops: prefix });
  assert.throws(() => domain.patch({ ops: [{ ...insert, node: node("c") }] }), /already used/);
  await settle();
  assert.equal(current.messages[2].revision, 2);
  domain.close();
  assert.throws(() => domain.patch({ ops: [insert] }), /closed/);
});

test("patch validates and detaches by index even when caller arrays override map and species", async () => {
  class CallerArray extends Array {
    map() { return [...this]; }
    static get [Symbol.species]() { assert.fail("caller species must not run"); }
  }
  const manager = new RenderManager();
  const domain = manager.createDomain(state([]));
  const current = peer();
  manager.setDataPeer(current);
  await settle();
  const birth = node("a", [], "sprite", {}, { nested: { x: 1 } });
  const insert = { op: "insert", parentKey: null, beforeKey: null, node: birth };
  assert.throws(() => domain.patch({ ops: new CallerArray({ ...insert, extra: 1 }) }), TypeError);
  assert.equal(current.messages.length, 2);
  const value = { n: 2 };
  const ops = new CallerArray(insert, { op: "update", key: "a", data: { set: { value } } });
  domain.patch({ ops });
  ops.length = 0;
  birth.data.nested.x = 99;
  value.n = 99;
  await settle();
  const sent = current.messages[2];
  assert.equal(sent.revision, 2);
  assert.equal(Object.getPrototypeOf(sent.ops), Array.prototype);
  assert.equal(sent.ops[0].node.data.nested.x, 1);
  assert.equal(sent.ops[1].data.set.value.n, 2);
  const committed = manager.snapshotForQualification().domains[0].state.roots[0];
  assert.equal(committed.data.nested.x, 1);
  assert.equal(committed.data.value.n, 2);
});

test("caller array hooks cannot skip updates or change delta removal membership", () => {
  class UntrustedList extends Array {
    static get [Symbol.species]() { assert.fail("caller species must not run"); }
    *[Symbol.iterator]() { /* empty iteration must not hide indexed values */ }
  }
  const manager = new RenderManager();
  const domain = manager.createDomain(state([node("a", [], "sprite", { x: "1" }, { n: 1 })]));
  const before = manager.snapshotForQualification();
  assert.throws(() => domain.update({ nodes: new UntrustedList({ key: "absent", data: { set: { n: 2 } } }) }), TypeError);
  assert.throws(() => domain.patch({ ops: [{ op: "update", key: "a", data: { remove: new UntrustedList("missing") } }] }), TypeError);
  assert.deepEqual(manager.snapshotForQualification(), before);
  domain.update({ nodes: new UntrustedList({ key: "a", attrs: { remove: new UntrustedList("x") } }) });
  domain.patch({ ops: new UntrustedList({ op: "update", key: "a", data: { remove: new UntrustedList("n") } }) });
  const result = manager.snapshotForQualification().domains[0].state.roots[0];
  assert.deepEqual(Object.keys(result.attrs), []);
  assert.deepEqual(Object.keys(result.data), []);
});

test("patch and update enforce nonempty, disjoint deltas with unique removals", () => {
  const manager = new RenderManager();
  const domain = manager.createDomain(state([node("a", [], "sprite", { x: "1" }, { x: 1 })]));
  const before = manager.snapshotForQualification();
  for (const field of ["attrs", "data"]) {
    for (const delta of [{ set: {}, remove: [] }, { remove: ["x", "x"] }, { set: { x: "2" }, remove: ["x"] }]) {
      const edit = { key: "a", [field]: delta };
      assert.throws(() => domain.update({ nodes: [edit] }), TypeError);
      assert.throws(() => domain.patch({ ops: [{ op: "update", ...edit }] }), TypeError);
    }
  }
  assert.deepEqual(manager.snapshotForQualification(), before);
});

test("before baseline a structural batch folds into a snapshot and cannot cross an event", async () => {
  const manager = new RenderManager();
  const domain = manager.createDomain(state([]));
  const current = peer();
  manager.setDataPeer(current);
  domain.patch({ ops: [{ op: "insert", node: node("first"), parentKey: null, beforeKey: null }] });
  domain.emit({ targetKey: "first", name: "visible", data: {} });
  domain.patch({ ops: [{ op: "remove", key: "first" }] });
  await settle();
  assert.deepEqual(current.messages.map(m => m.type), ["render.domains", "render.snapshot", "render.event", "render.snapshot"]);
  assert.equal(current.messages[1].roots[0].key, "first");
  assert.deepEqual(current.messages[3].roots, []);
  assert.equal(current.messages[3].revision, 2);
});
