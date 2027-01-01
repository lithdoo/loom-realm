import test from "node:test";
import assert from "node:assert/strict";
import { RendererRenderStore } from "../dist/internal/render-store.js";

const node = (key, children = [], tag = "sprite", attrs = {}, data = {}) => ({
  key,
  tag,
  attrs,
  data,
  children,
});
const domains = (...ids) => ({ type: "render.domains", domains: ids });
const snapshot = (domainId, revision, roots, zIndex = 0) => ({
  type: "render.snapshot",
  domainId,
  revision,
  zIndex,
  roots,
});

test("Registry and Snapshot establish one atomic current replica", () => {
  const store = new RendererRenderStore(1);
  store.beginCarrier();
  assert.deepEqual(store.onDomains(domains("d1")), { kind: "accepted" });
  assert.deepEqual(store.onSnapshot(snapshot("d1", 7, [node("root")], 3)), { kind: "accepted" });
  const view = store.snapshotForQualification();
  assert.equal(view.currentCarrier, true);
  assert.equal(view.domains[0].revision, 7);
  assert.equal(view.domains[0].zIndex, 3);
  assert.equal(view.domains[0].roots[0].key, "root");
});

test("production presentation reads only narrow current Store facts", () => {
  const store = new RendererRenderStore(3);
  store.beginCarrier();
  store.onDomains(domains("d1"));
  store.onSnapshot(snapshot("d1", 7, [node("root")], 3));
  store.onEvent({ type: "render.event", domainId: "d1", targetKey: "root", name: "pulse", data: {} });
  const facts = store.readPresentationFacts();
  assert.deepEqual(Object.keys(facts).sort(), ["currentCarrier", "domains", "generation", "registrySeen"]);
  assert.deepEqual(Object.keys(facts.domains[0]).sort(), ["baselined", "domainId", "roots", "zIndex"]);
  assert.equal("events" in facts, false);
  assert.equal("logicalOrder" in facts, false);
  assert.equal("stalePresentationCache" in facts, false);
  assert.ok(Object.isFrozen(facts));
  assert.ok(Object.isFrozen(facts.domains));
});

test("presentation target currentness requires a current fully-baselined live target", () => {
  const store = new RendererRenderStore(3);
  assert.equal(store.isPresentationTargetCurrent("d1", "root"), false);
  store.beginCarrier();
  assert.equal(store.isPresentationTargetCurrent("d1", "root"), false);
  store.onDomains(domains("d1", "d2"));
  store.onSnapshot(snapshot("d1", 1, [node("root")]));
  assert.equal(store.isPresentationTargetCurrent("d1", "root"), false, "partial rebaseline");
  store.onSnapshot(snapshot("d2", 1, [node("other")]));
  assert.equal(store.isPresentationTargetCurrent("d1", "root"), true);
  assert.equal(store.isPresentationTargetCurrent("missing", "root"), false);
  assert.equal(store.isPresentationTargetCurrent("d1", "missing"), false);
  store.retireCarrier();
  assert.equal(store.isPresentationTargetCurrent("d1", "root"), false);
  store.beginCarrier();
  store.onDomains(domains("d1", "d2"));
  store.onSnapshot(snapshot("d1", 2, [node("root")]));
  assert.equal(store.isPresentationTargetCurrent("d1", "root"), false);
  store.onSnapshot(snapshot("d2", 2, [node("other")]));
  assert.equal(store.isPresentationTargetCurrent("d1", "root"), true);
});

test("Patch applies insert, move, update and remove in order with one final commit", () => {
  const store = new RendererRenderStore(1);
  store.beginCarrier();
  store.onDomains(domains("d1"));
  store.onSnapshot(snapshot("d1", 1, [node("a", [node("b")])]));
  const disposition = store.onPatch({
    type: "render.patch",
    domainId: "d1",
    baseRevision: 1,
    revision: 2,
    zIndex: 9,
    ops: [
      { op: "insert", parentKey: null, beforeKey: null, node: node("c") },
      { op: "move", key: "b", parentKey: null, beforeKey: "c" },
      { op: "update", key: "a", attrs: { set: { x: "4" } }, data: { set: { hp: 10 } } },
      { op: "remove", key: "c" },
    ],
  });
  assert.deepEqual(disposition, { kind: "accepted" });
  const view = store.snapshotForQualification().domains[0];
  assert.equal(view.revision, 2);
  assert.equal(view.zIndex, 9);
  assert.deepEqual(view.roots.map(({ key }) => key), ["a", "b"]);
  assert.equal(view.roots[0].attrs.x, "4");
  assert.equal(view.roots[0].data.hp, 10);
});

test("failed Patch leaves the committed replica unchanged", () => {
  const store = new RendererRenderStore(1);
  store.beginCarrier();
  store.onDomains(domains("d1"));
  store.onSnapshot(snapshot("d1", 1, [node("a", [node("b")])], 4));
  const before = JSON.stringify(store.snapshotForQualification().domains[0]);
  const disposition = store.onPatch({
    type: "render.patch",
    domainId: "d1",
    baseRevision: 1,
    revision: 2,
    ops: [
      { op: "update", key: "a", attrs: { set: { x: "changed" } } },
      { op: "move", key: "a", parentKey: "b", beforeKey: null },
    ],
  });
  assert.equal(disposition.kind, "protocol-fatal");
  assert.equal(JSON.stringify(store.snapshotForQualification().domains[0]), before);
});
const percentile = (values, fraction) => [...values].sort((left, right) => left - right)[Math.max(0, Math.ceil(values.length * fraction) - 1)];

test("unexpected local candidate mechanics failure propagates without committing", () => {
  const store = new RendererRenderStore(1);
  store.beginCarrier();
  store.onDomains(domains("d1"));
  store.onSnapshot(snapshot("d1", 1, [node("root", [], "sprite", {}, { n: 1 })]));
  const before = JSON.stringify(store.snapshotForQualification().domains[0]);
  const hostile = new Proxy({}, {
    ownKeys() {
      throw new Error("local candidate mechanics failed");
    },
  });
  assert.throws(() => store.onPatch({
    type: "render.patch",
    domainId: "d1",
    baseRevision: 1,
    revision: 2,
    ops: [{ op: "update", key: "root", data: { set: { hostile } } }],
  }), /local candidate mechanics failed/);
  assert.equal(JSON.stringify(store.snapshotForQualification().domains[0]), before);
});

test("node and Domain one-shot identity survives same-generation carrier replacement", () => {
  const store = new RendererRenderStore(1);
  store.beginCarrier();
  store.onDomains(domains("d1"));
  store.onSnapshot(snapshot("d1", 1, [node("a")]));
  store.retireCarrier();
  assert.equal(store.snapshotForQualification().stalePresentationCache, true);
  store.beginCarrier();
  store.onDomains(domains("d1"));
  assert.deepEqual(store.onSnapshot(snapshot("d1", 9, [node("a")])), { kind: "accepted" });
  assert.equal(store.onSnapshot(snapshot("d1", 10, [])).kind, "accepted");
  assert.equal(store.onSnapshot(snapshot("d1", 11, [node("a")])).kind, "protocol-fatal");

  store.beginCarrier();
  store.onDomains(domains());
  assert.equal(store.onDomains(domains("d1")).kind, "protocol-fatal");
});

test("strided removals survive rebaseline and failed edits without consuming gaps or routing stale events", () => {
  const store = new RendererRenderStore(1);
  const removed = Array.from({ length: 8 }, (_, i) => `zone:e${2 + i * 5}`);
  const patch = (baseRevision, ops) => store.onPatch({
    type: "render.patch", domainId: "d1", baseRevision, revision: baseRevision + 1, ops,
  }).kind;
  const insert = key => ({ op: "insert", parentKey: null, beforeKey: null, node: node(key) });
  store.beginCarrier();
  store.onDomains(domains("d1"));
  assert.equal(store.onSnapshot(snapshot("d1", 1, [
    node(removed[0], [node(removed[1])]), ...removed.slice(2).map(key => node(key)), node("anchor"),
  ])).kind, "accepted");
  assert.equal(patch(1, [{ op: "remove", key: "zone:e2" }]), "accepted");
  assert.equal(store.onSnapshot(snapshot("d1", 3, [node("anchor")])).kind, "accepted");

  store.retireCarrier();
  store.beginCarrier();
  store.onDomains(domains("d1"));
  assert.equal(store.onSnapshot(snapshot("d1", 1, [node("anchor")])).kind, "accepted");
  const before = store.snapshotForQualification();
  assert.equal(store.onSnapshot(snapshot("d1", 2, [node("zone:e8"), node("zone:e7")])).kind, "protocol-fatal");
  assert.equal(patch(1, [
    { op: "remove", key: "anchor" }, insert("zone:e8"), { op: "remove", key: "zone:e8" }, insert("zone:e12"),
  ]), "protocol-fatal");
  assert.equal(patch(1, [{ op: "update", key: "zone:e7", data: { set: { n: 1 } } }]), "protocol-fatal");
  assert.deepEqual(store.snapshotForQualification(), before);
  assert.equal(store.isPresentationTargetCurrent("d1", "anchor"), true);
  assert.equal(store.isPresentationTargetCurrent("d1", "zone:e8"), false);
  assert.equal(store.onSnapshot(snapshot("d1", 2, [node("anchor"), node("zone:e8")])).kind, "accepted");

  const delivered = [];
  for (const key of removed) {
    assert.equal(patch(2, [insert(key)]), "protocol-fatal");
    assert.equal(store.isPresentationTargetCurrent("d1", key), false);
  }
  for (const targetKey of [...removed, "zone:e8"]) {
    const event = { type: "render.event", domainId: "d1", targetKey, name: "hit", data: {} };
    assert.equal(store.onEvent(event, message => delivered.push(message.targetKey)).kind, "accepted");
  }
  assert.deepEqual(delivered, ["zone:e8"]);
});

test("retiring a Domain releases its node history and preserves the Domain reuse fence", () => {
  const store = new RendererRenderStore(1);
  store.beginCarrier();
  store.onDomains(domains("d1", "d2"));
  store.onSnapshot(snapshot("d1", 1, [node("old"), node("live")]));
  store.onSnapshot(snapshot("d1", 2, [node("live")]));
  store.onSnapshot(snapshot("d2", 1, [node("old")]));
  assert.equal(store.identities.has("d1"), true);
  assert.equal(store.onDomains(domains("d2")).kind, "accepted");
  assert.equal(store.identities.has("d1"), false);
  assert.equal(store.onDomains(domains("d1", "d2")).kind, "protocol-fatal");
  assert.equal(store.isPresentationTargetCurrent("d1", "live"), false);
  assert.equal(store.isPresentationTargetCurrent("d2", "old"), true);
});

test("well-formed stale Events are accepted and dropped", () => {
  const store = new RendererRenderStore(1);
  const delivered = [];
  const observe = (event) => delivered.push(event);
  store.beginCarrier();
  assert.deepEqual(store.onEvent({ type: "render.event", domainId: "missing", targetKey: "x", name: "hit", data: {} }, observe), { kind: "accepted" });
  store.onDomains(domains("d1"));
  store.onEvent({ type: "render.event", domainId: "d1", targetKey: "x", name: "hit", data: {} }, observe);
  store.onSnapshot(snapshot("d1", 1, [node("x")]));
  store.onEvent({ type: "render.event", domainId: "d1", targetKey: "stale", name: "hit", data: {} }, observe);
  store.onEvent({ type: "render.event", domainId: "d1", targetKey: "x", name: "hit", data: { n: 1 } }, observe);
  assert.deepEqual(delivered.map(({ name, data }) => ({ name, data })), [{ name: "hit", data: { n: 1 } }]);
  assert.equal("events" in store.snapshotForQualification(), false);
});

test("continuity violations are protocol-fatal", () => {
  const store = new RendererRenderStore(1);
  store.beginCarrier();
  assert.equal(store.onSnapshot(snapshot("d1", 1, [])).kind, "protocol-fatal");
  store.onDomains(domains("d1"));
  assert.equal(store.onPatch({ type: "render.patch", domainId: "d1", baseRevision: 1, revision: 2, ops: [] }).kind, "protocol-fatal");
  store.onSnapshot(snapshot("d1", 1, [node("x")]));
  assert.equal(store.onPatch({ type: "render.patch", domainId: "d1", baseRevision: 0, revision: 1, ops: [] }).kind, "protocol-fatal");
  assert.equal(store.onSnapshot(snapshot("d1", 3, [node("x")])).kind, "protocol-fatal");
});

test("logical stacking uses zIndex then UTF-8 lexical domain identity", () => {
  const store = new RendererRenderStore(1);
  store.beginCarrier();
  store.onDomains(domains("z", "😀", "\uE000", "a"));
  store.onSnapshot(snapshot("z", 1, [node("z")], 2));
  store.onSnapshot(snapshot("😀", 1, [node("emoji")], 1));
  store.onSnapshot(snapshot("\uE000", 1, [node("private")], 1));
  store.onSnapshot(snapshot("a", 1, [node("a")], 1));
  assert.deepEqual(store.snapshotForQualification().logicalOrder, ["a", "\uE000", "😀", "z"]);
});

test("fresh generation creates a fresh Domain and Node identity universe", () => {
  const oldStore = new RendererRenderStore(1);
  oldStore.beginCarrier();
  oldStore.onDomains(domains("d1"));
  oldStore.onSnapshot(snapshot("d1", 1, [node("same")]));
  oldStore.onDomains(domains());
  assert.equal(oldStore.onDomains(domains("d1")).kind, "protocol-fatal");

  const freshStore = new RendererRenderStore(2);
  freshStore.beginCarrier();
  assert.deepEqual(freshStore.onDomains(domains("d1")), { kind: "accepted" });
  assert.deepEqual(freshStore.onSnapshot(snapshot("d1", 1, [node("same")])), { kind: "accepted" });
});

test("update-only Patch shares untouched large data and clones the path once", () => {
  const store = new RendererRenderStore(1);
  store.beginCarrier();
  store.onDomains(domains("d1"));
  const keep = { blob: "x".repeat(64) };
  store.onSnapshot(snapshot("d1", 1, [node("root", [node("leaf")], "sprite", { x: "1" }, { keep, n: 1 })]));
  const before = store.snapshotForQualification().domains[0].roots[0];
  assert.deepEqual(store.onPatch({
    type: "render.patch",
    domainId: "d1",
    baseRevision: 1,
    revision: 2,
    ops: [
      { op: "update", key: "root", data: { set: { n: 2 } } },
      { op: "update", key: "root", attrs: { set: { x: "9" } } },
    ],
  }), { kind: "accepted" });
  const after = store.snapshotForQualification().domains[0].roots[0];
  assert.notEqual(after, before);
  assert.equal(after.children[0], before.children[0]);
  assert.equal(after.data.keep, before.data.keep);
  assert.equal(after.data.n, 2);
  assert.equal(after.attrs.x, "9");
  assert.equal(store.snapshotForQualification().domains[0].revision, 2);
});

test("large indexed Store separates update-only path cost from structural candidate cost", () => {
  const store = new RendererRenderStore(1);
  store.beginCarrier();
  store.onDomains(domains("d1"));
  const large = { values: Array.from({ length: 20_000 }, (_, index) => index) };
  const children = Array.from({ length: 4_096 }, (_, index) => node(`leaf-${index}`, [], "sprite", {}, { value: index }));
  const snapshotStart = performance.now();
  store.onSnapshot(snapshot("d1", 1, [node("root", children, "group", {}, { large })]));
  const snapshotMs = performance.now() - snapshotStart;
  const baselineRoot = store.snapshotForQualification().domains[0].roots[0];
  const retainedLarge = baselineRoot.data.large;
  const retainedFirstChild = baselineRoot.children[0];
  const updateOnly = [];
  for (let revision = 2; revision <= 201; revision += 1) {
    const start = performance.now();
    const disposition = store.onPatch({
      type: "render.patch",
      domainId: "d1",
      baseRevision: revision - 1,
      revision,
      ops: [{ op: "update", key: "leaf-4095", data: { set: { value: revision } } }],
    });
    updateOnly.push(performance.now() - start);
    assert.deepEqual(disposition, { kind: "accepted" });
  }
  const afterUpdates = store.snapshotForQualification().domains[0];
  assert.equal(afterUpdates.roots[0].data.large, retainedLarge);
  assert.equal(afterUpdates.roots[0].children[0], retainedFirstChild);
  const structuralStart = performance.now();
  assert.deepEqual(store.onPatch({
    type: "render.patch",
    domainId: "d1",
    baseRevision: 201,
    revision: 202,
    ops: [{ op: "insert", parentKey: "root", beforeKey: null, node: node("inserted") }],
  }), { kind: "accepted" });
  const structuralMs = performance.now() - structuralStart;
  const report = {
    totalNodes: 4_097,
    changedNodes: 1,
    unchangedNodes: 4_096,
    targetToRootPathNodes: 2,
    samples: updateOnly.length,
    snapshotMs,
    updateOnlyMs: {
      p50: percentile(updateOnly, 0.5),
      p95: percentile(updateOnly, 0.95),
      p99: percentile(updateOnly, 0.99),
      max: Math.max(...updateOnly),
    },
    structuralPatchMs: structuralMs,
    unchangedLargeDataIdentityReused: afterUpdates.roots[0].data.large === retainedLarge,
  };
  process.stdout.write(`RENDERER_STORE_BENCH ${JSON.stringify(report)}\n`);
  assert.equal(report.unchangedLargeDataIdentityReused, true);
  const afterInsert = store.snapshotForQualification().domains[0].roots[0];
  assert.equal(afterInsert.data.large, retainedLarge);
  assert.equal(afterInsert.children[0], retainedFirstChild);
  assert.equal(afterInsert.children.at(-2), afterUpdates.roots[0].children.at(-1));
  assert.equal(afterInsert.children.at(-1).key, "inserted");
});

test("zIndex-only Patch reuses roots identity", () => {
  const store = new RendererRenderStore(1);
  store.beginCarrier();
  store.onDomains(domains("d1"));
  store.onSnapshot(snapshot("d1", 1, [node("root")], 1));
  const before = store.snapshotForQualification().domains[0].roots;
  assert.deepEqual(store.onPatch({
    type: "render.patch",
    domainId: "d1",
    baseRevision: 1,
    revision: 2,
    zIndex: 4,
    ops: [],
  }), { kind: "accepted" });
  const view = store.snapshotForQualification().domains[0];
  assert.equal(view.zIndex, 4);
  assert.equal(view.roots, before);
});

test("update-only Patch exceeds historical data size and preserves ordered operations", () => {
  const store = new RendererRenderStore(1);
  store.beginCarrier();
  store.onDomains(domains("d1"));
  store.onSnapshot(snapshot("d1", 1, [node("root", [], "sprite", {}, { n: 1 })]));
  const tooBig = { value: "x".repeat(262_144) };
  const disposition = store.onPatch({
    type: "render.patch",
    domainId: "d1",
    baseRevision: 1,
    revision: 2,
    ops: [
      { op: "update", key: "root", data: { set: { value: tooBig.value } } },
      { op: "update", key: "root", data: { remove: ["value"] } },
    ],
  });
  assert.equal(disposition.kind, "accepted");
  const current = store.snapshotForQualification().domains[0];
  assert.equal(current.revision, 2);
  assert.equal(current.roots[0].data.value, undefined);
});

test("mixed patch retries from the same revision without leaking index edits, identities or mutable inputs", () => {
  const store = new RendererRenderStore(1);
  store.beginCarrier();
  store.onDomains(domains("d"));
  store.onSnapshot(snapshot("d", 1, [node("p", [node("a"), node("b", [node("c")]), node("d")],
    "group", {}, { keep: { nested: true } })], 3));
  const read = () => store.snapshotForQualification().domains[0];
  const before = read();
  const fresh = node("fresh", [node("inner")], "group", {}, { value: [1] });
  const value = { n: 1 };
  const ops = [
    { op: "insert", parentKey: "p", beforeKey: "b", node: fresh },
    { op: "move", key: "a", parentKey: "fresh", beforeKey: "inner" },
    { op: "move", key: "c", parentKey: null, beforeKey: "p" },
    { op: "remove", key: "b" },
    { op: "update", key: "p", data: { set: { value } } },
    { op: "update", key: "inner", attrs: { set: { x: "2" } } },
    { op: "update", key: "inner", attrs: { remove: ["x"] } },
  ];
  const message = { type: "render.patch", domainId: "d", baseRevision: 1, revision: 2, zIndex: 5, ops };
  for (const last of [
    { op: "move", key: "p", parentKey: "inner", beforeKey: null },
    { op: "insert", parentKey: null, beforeKey: null, node: node("b") },
    { op: "update", key: "inner", attrs: { remove: ["x"] } },
  ]) {
    assert.equal(store.onPatch({ ...message, ops: [...ops, last] }).kind, "protocol-fatal");
    assert.deepEqual(read(), before);
    assert.equal(read().roots, before.roots);
    assert.equal(store.isPresentationTargetCurrent("d", "b"), true);
    assert.equal(store.isPresentationTargetCurrent("d", "fresh"), false);
  }
  assert.equal(store.onPatch(message).kind, "accepted");
  fresh.data.value[0] = 9;
  value.n = 9;
  const { roots: [c, p], zIndex, revision } = read();
  assert.equal(zIndex, 5);
  assert.equal(revision, 2);
  assert.equal(c, before.roots[0].children[1].children[0]);
  assert.deepEqual(p.children.map(n => n.key), ["fresh", "d"]);
  assert.equal(p.children[0].children[0], before.roots[0].children[0]);
  assert.equal(p.children[1], before.roots[0].children[2]);
  assert.equal(p.data.keep, before.roots[0].data.keep);
  assert.equal(p.data.value.n, 1);
  assert.equal(p.children[0].data.value[0], 1);
  assert.ok(Object.isFrozen(p.children[0].data.value));
  assert.ok(Object.isFrozen(p.children[0].children));
  assert.equal(store.isPresentationTargetCurrent("d", "b"), false);
  assert.equal(store.onPatch({ ...message, baseRevision: 2, revision: 3, ops: [
    { op: "update", key: "a", attrs: { set: { step: "3" } } },
    { op: "update", key: "d", attrs: { set: { step: "3" } } },
  ] }).kind, "accepted");
  assert.equal(read().roots[1].children[0].children[0].attrs.step, "3");
  assert.equal(read().roots[1].children[1].attrs.step, "3");
  assert.equal(p.children[1].attrs.step, undefined);
});
