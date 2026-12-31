import assert from "node:assert/strict";
import test from "node:test";
import { WebProjector } from "../dist/internal/web-projector.js";
import { RendererRenderStore } from "../dist/internal/render-store.js";

class FakeElement {
  constructor() {
    this.parentNode = null;
    this.children = [];
    this.attributes = new Map();
  }

  get nextSibling() {
    if (this.parentNode === null) return null;
    const index = this.parentNode.children.indexOf(this);
    return this.parentNode.children[index + 1] ?? null;
  }

  insertBefore(child, before) {
    child.remove();
    const index = before === null ? this.children.length : this.children.indexOf(before);
    if (index < 0) throw new Error("unknown sibling");
    this.children.splice(index, 0, child);
    child.parentNode = this;
  }

  remove() {
    if (this.parentNode === null) return;
    const index = this.parentNode.children.indexOf(this);
    if (index >= 0) this.parentNode.children.splice(index, 1);
    this.parentNode = null;
  }

  getAttribute(name) {
    return this.attributes.has(name) ? this.attributes.get(name) : null;
  }

  setAttribute(name, value) {
    this.attributeWrites = (this.attributeWrites ?? 0) + 1;
    this.attributes.set(name, String(value));
  }

  removeAttribute(name) {
    this.attributeRemovals = (this.attributeRemovals ?? 0) + 1;
    this.attributes.delete(name);
  }
}

class EventElement extends FakeElement {
  receiveRenderContext(context) {
    this.context = context;
    this.contextCalls = (this.contextCalls ?? 0) + 1;
    context.emitCustomEvent("during-context", { ignored: true });
  }

  receiveRenderEvent(event) {
    this.renderEvents = [...(this.renderEvents ?? []), event];
    if (event.name === "throw") throw new Error("receiver failed");
  }
}

class NoReceiverElement extends FakeElement {}

function fakeDocument() {
  const definitions = new Map([
    ["lr-event", EventElement],
    ["lr-no-receiver", NoReceiverElement],
  ]);
  return {
    body: new FakeElement(),
    defaultView: { customElements: { get: (tag) => definitions.get(tag) } },
    createElement(tag) {
      const Constructor = definitions.get(tag) ?? FakeElement;
      return new Constructor();
    },
  };
}

const node = (key, tag = "lr-event") => ({ key, tag, attrs: {}, data: {}, children: [] });
const view = (roots) => ({
  sessionId: "S",
  subsystems: [{
    subsystemKey: "owner",
    generation: 4,
    eligible: true,
    domains: [{ domainId: "domain", zIndex: 0, roots }],
  }],
});

test("WebProjector provides stable per-node contexts with exact-live event provenance", () => {
  const document = fakeDocument();
  const projector = new WebProjector({
    document,
    resourceClient: { async resource() { throw new Error("unused"); } },
  });
  let current = view([node("A"), node("B")]);
  const source = { read: () => current };
  const firstEvents = [];
  const firstCallback = (event) => firstEvents.push(event);
  projector.reevaluate(source, firstCallback);

  const [a, b] = document.body.children;
  assert.notEqual(a.context, b.context);
  assert.equal(a.context.resources, b.context.resources);
  assert.equal(a.contextCalls, 1);
  assert.equal(b.contextCalls, 1);
  assert.equal(firstEvents.length, 0, "emission during receiveRenderContext is dropped");

  projector.reevaluate(source, firstCallback);
  assert.equal(document.body.children[0], a);
  assert.equal(document.body.children[0].context, a.context);
  assert.equal(a.contextCalls, 1);

  a.context.emitCustomEvent("a-event", { value: "A" });
  b.context.emitCustomEvent("b-event");
  b.context.emitCustomEvent("undefined-event", undefined);
  b.context.emitCustomEvent("null-event", null);
  a.context.emitCustomEvent("broadcast-event", { value: 1 }, { broadcast: true, channel: "keyboard.state" });
  assert.deepEqual(firstEvents.map(({ targetKey, name, data }) => ({ targetKey, name, data })), [
    { targetKey: "A", name: "a-event", data: { value: "A" } },
    { targetKey: "B", name: "b-event", data: {} },
    { targetKey: "B", name: "undefined-event", data: {} },
    { targetKey: "B", name: "null-event", data: null },
    { targetKey: "A", name: "broadcast-event", data: { value: 1 } },
  ]);
  assert.deepEqual(firstEvents.at(-1).options, { broadcast: true, channel: "keyboard.state" });
  assert.equal(firstEvents[1].data, firstEvents[2].data);
  assert.equal(Object.isFrozen(firstEvents[1].data), true);
  assert.ok(firstEvents.every(({ sessionId, subsystemKey, generation, domainId }) =>
    sessionId === "S" && subsystemKey === "owner" && generation === 4 && domainId === "domain"));

  current = view([node("B")]);
  projector.reevaluate(source, firstCallback);
  a.context.emitCustomEvent("removed", { invalid: 1n });
  assert.equal(firstEvents.length, 5);

  current = view([node("A"), node("B")]);
  projector.reevaluate(source, firstCallback);
  const freshA = document.body.children[0];
  assert.notEqual(freshA, a);
  a.context.emitCustomEvent("expired-record", {});
  freshA.context.emitCustomEvent("fresh-record", {});
  assert.equal(firstEvents.at(-1).name, "fresh-record");
  assert.equal(firstEvents.length, 6);

  const secondEvents = [];
  const secondCallback = (event) => secondEvents.push(event);
  projector.reevaluate(source, secondCallback);
  freshA.context.emitCustomEvent("new-attachment", {});
  assert.equal(firstEvents.length, 6);
  assert.equal(secondEvents.length, 1);

  projector.teardown();
  freshA.context.emitCustomEvent("after-teardown", { invalid: 1n });
  assert.equal(secondEvents.length, 1);
  assert.equal(document.body.children.length, 0);
});

test("structural failure permanently makes existing node contexts inert", () => {
  const document = fakeDocument();
  const failures = [];
  const events = [];
  const projector = new WebProjector({
    document,
    resourceClient: { async resource() { throw new Error("unused"); } },
    reportFailure: (cause) => failures.push(cause),
  });
  let current = view([node("A")]);
  const source = { read: () => current };
  projector.reevaluate(source, (event) => events.push(event));
  const context = document.body.children[0].context;
  current = view([node("A"), node("bad", "lr-unregistered")]);
  projector.reevaluate(source, (event) => events.push(event));
  assert.equal(projector.structuralFailed(), true);
  assert.equal(failures.length, 1);
  context.emitCustomEvent("after-failure", { invalid: 1n });
  assert.equal(events.length, 0);
});

test("WebProjector synchronously delivers detached Render Events only to the exact live receiver", () => {
  const document = fakeDocument();
  const failures = [];
  const projector = new WebProjector({
    document,
    resourceClient: { async resource() { throw new Error("unused"); } },
    reportFailure: (cause) => failures.push(cause),
  });
  let current = view([node("A"), node("plain", "lr-no-receiver")]);
  projector.reevaluate({ read: () => current }, () => {});
  const receiver = document.body.children[0];
  const event = Object.freeze({
    sessionId: "S",
    subsystemKey: "owner",
    generation: 4,
    domainId: "domain",
    targetKey: "A",
    name: "pulse",
    data: Object.freeze({ nested: Object.freeze({ value: 1 }) }),
  });
  projector.deliverRenderEvent(event);
  assert.equal(receiver.renderEvents.length, 1);
  assert.deepEqual(Object.keys(receiver.renderEvents[0]).sort(), ["data", "name"]);
  assert.equal(Object.isFrozen(receiver.renderEvents[0]), true);
  assert.equal(receiver.renderEvents[0].data, event.data);

  for (const stale of [
    { sessionId: "old" },
    { subsystemKey: "other" },
    { generation: 5 },
    { domainId: "other" },
    { targetKey: "missing" },
  ]) projector.deliverRenderEvent({ ...event, ...stale });
  projector.deliverRenderEvent({ ...event, targetKey: "plain" });
  assert.equal(receiver.renderEvents.length, 1);

  assert.throws(() => projector.deliverRenderEvent({ ...event, name: "throw" }), /receiver failed/);
  assert.equal(failures.length, 1);
  assert.equal(projector.structuralFailed(), false, "receiver throw is not structural failure");
  projector.deliverRenderEvent({ ...event, name: "after-throw" });
  assert.equal(receiver.renderEvents.at(-1).name, "after-throw");

  current = {
    ...view([node("A")]),
    subsystems: [{ ...view([]).subsystems[0], generation: 5, domains: [{ domainId: "domain", zIndex: 0, roots: [node("A")] }] }],
  };
  projector.reevaluate({ read: () => current }, () => {});
  const freshReceiver = document.body.children[0];
  assert.notEqual(freshReceiver, receiver);
  projector.deliverRenderEvent({ ...event, name: "old-generation" });
  assert.equal(freshReceiver.renderEvents, undefined);
  projector.deliverRenderEvent({ ...event, generation: 5, name: "fresh-generation" });
  assert.equal(freshReceiver.renderEvents[0].name, "fresh-generation");

  projector.teardown();
  projector.deliverRenderEvent({ ...event, generation: 5, name: "ended" });
  assert.equal(freshReceiver.renderEvents.length, 1);
});

test("structurally failed WebProjector drops forward Render Events without reviving old elements", () => {
  const document = fakeDocument();
  const projector = new WebProjector({
    document,
    resourceClient: { async resource() { throw new Error("unused"); } },
  });
  let current = view([node("A")]);
  const source = { read: () => current };
  projector.reevaluate(source, () => {});
  const receiver = document.body.children[0];
  current = view([node("A"), node("bad", "lr-unregistered")]);
  projector.reevaluate(source, () => {});
  projector.deliverRenderEvent({
    sessionId: "S", subsystemKey: "owner", generation: 4, domainId: "domain",
    targetKey: "A", name: "after-failure", data: {},
  });
  assert.equal(receiver.renderEvents, undefined);
});

test("WebProjector does not rewrite an attribute whose string is unchanged", () => {
  const document = fakeDocument();
  const projector = new WebProjector({
    document,
    resourceClient: { async resource() { throw new Error("unused"); } },
  });
  const root = node("A");
  root.attrs = { "stack-rank": "2", visible: "true" };
  let current = view([root]);
  const source = { read: () => current };
  projector.reevaluate(source, () => {});
  const element = document.body.children[0];
  assert.equal(element.attributeWrites, 2);
  assert.equal(element.getAttribute("stack-rank"), "2");
  element.attributeWrites = 0;
  element.attributeRemovals = 0;
  projector.reevaluate(source, () => {});
  assert.equal(element.attributeWrites, 0);
  assert.equal(element.attributeRemovals, 0);
  current = view([{ ...root, attrs: { "stack-rank": "4", visible: "true" } }]);
  projector.reevaluate(source, () => {});
  assert.equal(element.attributeWrites, 1);
  assert.equal(element.getAttribute("stack-rank"), "4");
  assert.equal(element.getAttribute("visible"), "true");
  element.attributeWrites = 0;
  current = view([{ ...root, attrs: { visible: "true" } }]);
  projector.reevaluate(source, () => {});
  assert.equal(element.attributeRemovals, 1);
  assert.equal(element.getAttribute("stack-rank"), null);
  assert.equal(element.attributeWrites, 0);
  projector.teardown();
});

class DataElement extends EventElement {
  receiveRenderData(data) {
    this.dataCalls = (this.dataCalls ?? 0) + 1;
    this.data = data;
    if (data.fail) throw new Error("data receiver failed");
  }
}

test("deep committed trees and JSON can mount, compare and patch without recursive walks", () => {
  const document = fakeDocument();
  document.createElement = () => new DataElement();
  const failures = [];
  const projector = new WebProjector({
    document,
    resourceClient: { async resource() { throw new Error("unused"); } },
    reportFailure: (cause) => failures.push(cause),
  });
  const store = new RendererRenderStore(4);
  store.beginCarrier();
  assert.equal(store.onDomains({ type: "render.domains", domains: ["domain"] }).kind, "accepted");
  const project = () => {
    const source = { read: () => view(store.readPresentationFacts().domains[0].roots) };
    projector.reevaluate(source, () => {});
    assert.deepEqual(failures, []);
  };
  let data = { value: 1 };
  for (let i = 0; i < 10_000; i++) data = { inner: [data] };
  let root = { ...node("leaf"), data };
  for (let i = 0; i < 5_000; i++) root = { ...node("n" + i), children: [root] };
  assert.equal(store.onSnapshot({ type: "render.snapshot", domainId: "domain", revision: 1, zIndex: 0, roots: [root] }).kind, "accepted");
  project();
  let leaf = document.body.children[0];
  while (leaf.children.length) leaf = leaf.children[0];
  assert.equal(store.onPatch({
    type: "render.patch", domainId: "domain", baseRevision: 1, revision: 2,
    ops: [{ op: "update", key: "leaf", attrs: { set: { check: "patched" } }, data: { set: data } }],
  }).kind, "accepted");
  project();
  assert.equal(leaf.getAttribute("check"), "patched");
  assert.equal(leaf.dataCalls, 1);
  projector.teardown();
});

function storeProjectorHarness(t, data = { nested: { list: [1, { a: 2, b: 3 }] } }) {
  const document = fakeDocument();
  document.createElement = () => new DataElement();
  const failures = [];
  const projector = new WebProjector({
    document,
    resourceClient: { async resource() { throw new Error("unused"); } },
    reportFailure: (cause) => failures.push(cause),
  });
  const store = new RendererRenderStore(4);
  store.beginCarrier();
  assert.equal(store.onDomains({ type: "render.domains", domains: ["domain", "other"] }).kind, "accepted");
  for (const domainId of ["domain", "other"]) {
    assert.equal(store.onSnapshot({
      type: "render.snapshot", domainId, revision: 1, zIndex: 0,
      roots: [{ ...node("A"), data }, node("B")],
    }).kind, "accepted");
  }
  let generation = 4;
  const source = { read: () => ({
    sessionId: "S", subsystems: [{
      subsystemKey: "owner", generation, eligible: true,
      domains: store.readPresentationFacts().domains,
    }],
  }) };
  const reevaluate = () => projector.reevaluate(source, () => {});
  const revisions = { domain: 1, other: 1 };
  const patch = (ops, domainId = "domain") => {
    const baseRevision = revisions[domainId]++;
    assert.equal(store.onPatch({
      type: "render.patch", domainId, baseRevision, revision: baseRevision + 1, ops,
    }).kind, "accepted");
  };
  const currentData = () => store.readPresentationFacts().domains[0].roots.find(n => n.key === "A").data;
  // Observe real comparisons only during projection, excluding Store cloning/freezing.
  // No production instrumentation or public test API is needed.
  const traversals = () => {
    const dataObjects = new Set();
    const visit = n => { dataObjects.add(n.data); n.children.forEach(visit); };
    store.readPresentationFacts().domains.forEach(d => d.roots.forEach(visit));
    const keys = Object.keys;
    let count = 0;
    const spy = t.mock.method(Object, "keys", value => {
      if (dataObjects.has(value)) count++;
      return keys(value);
    });
    try { reevaluate(); } finally { spy.mock.restore(); }
    return count;
  };
  const attrsFastPath = () => {
    const before = currentData();
    for (let i = 0; i < 4; i++) {
      patch([{ op: "update", key: "A", attrs: { set: { x: String(i) } } }]);
      assert.equal(currentData(), before);
      assert.equal(traversals(), 0, "attrs-only projection must not enumerate unchanged data");
    }
  };
  reevaluate();
  t.after(() => projector.teardown());
  return { document, projector, store, failures, patch, reevaluate, currentData, traversals, attrsFastPath,
    nextGeneration: () => { generation++; reevaluate(); } };
}

for (const operation of ["insert", "remove", "move"]) {
  test(`Store + Projector converge unchanged data after ${operation}`, t => {
    const h = storeProjectorHarness(t);
    const a = h.document.body.children[0];
    const context = a.context;
    const before = h.currentData();
    h.attrsFastPath();
    const ops = {
      insert: { op: "insert", parentKey: null, beforeKey: null, node: node("C") },
      remove: { op: "remove", key: "B" },
      move: { op: "move", key: "B", parentKey: "A", beforeKey: null },
    };
    h.patch([ops[operation]]);
    assert.equal(h.currentData(), before);
    assert.equal(h.traversals(), 0, "structural change must not enumerate unchanged data");
    h.attrsFastPath();
    assert.equal(h.document.body.children[0], a);
    assert.equal(a.context, context);
    assert.equal(a.contextCalls, 1);
    assert.equal(a.dataCalls, 1);
    assert.deepEqual(h.failures, []);
  });
}

test("equal new data references converge; real nested set/delete deliver once", t => {
  const h = storeProjectorHarness(t);
  const a = h.document.body.children[0];
  const otherDomainA = h.document.body.children[2];
  h.attrsFastPath();
  const before = h.currentData();
  h.patch([{ op: "update", key: "A", data: { set: { nested: { list: [1, { b: 3, a: 2 }] } } } }]);
  assert.notEqual(h.currentData(), before);
  assert.ok(h.traversals() > 0);
  assert.equal(a.dataCalls, 1);
  h.attrsFastPath();
  h.patch([{ op: "update", key: "A", data: { set: { nested: { list: [1, { a: 9 }] } } } }]);
  h.reevaluate();
  assert.equal(a.dataCalls, 2);
  assert.deepEqual(JSON.parse(JSON.stringify(a.data.nested.list)), [1, { a: 9 }]);
  h.attrsFastPath();
  h.patch([{ op: "update", key: "A", data: { remove: ["nested"] } }]);
  h.reevaluate();
  assert.equal(a.dataCalls, 3);
  assert.equal("nested" in a.data, false);
  h.attrsFastPath();
  assert.equal(otherDomainA.dataCalls, 1);
  assert.deepEqual(h.failures, []);
});

test("data delivery and comparison caches are isolated by node, domain and generation", t => {
  const h = storeProjectorHarness(t);
  const old = h.document.body.children[0];
  h.patch([{ op: "remove", key: "A" }]);
  h.reevaluate();
  assert.equal(old.parentNode, null);
  h.patch([{ op: "insert", parentKey: null, beforeKey: "B", node: { ...node("fresh"), data: old.data } }]);
  h.reevaluate();
  const fresh = h.document.body.children[0];
  assert.notEqual(fresh, old);
  assert.notEqual(fresh.context, old.context);
  assert.equal(fresh.dataCalls, 1);
  const previous = [...h.document.body.children];
  h.nextGeneration();
  h.document.body.children.forEach((element, i) => {
    assert.notEqual(element, previous[i]);
    assert.notEqual(element.context, previous[i].context);
    assert.equal(element.dataCalls, 1);
  });
  h.projector.teardown();
  h.reevaluate();
  assert.equal(h.document.body.children.length, 0);
  assert.deepEqual(h.failures, []);
});

test("throwing data receivers retain attempted-once semantics while references converge", t => {
  const h = storeProjectorHarness(t, { fail: true, nested: { list: [1, 2] } });
  const a = h.document.body.children[0];
  assert.equal(h.failures.length, 2);
  h.attrsFastPath();
  h.patch([{ op: "insert", parentKey: null, beforeKey: null, node: node("C") }]);
  h.reevaluate();
  h.attrsFastPath();
  assert.equal(a.dataCalls, 1);
  assert.equal(h.failures.length, 2);
  h.patch([{ op: "update", key: "A", data: { set: { nested: { list: [3] } } } }]);
  h.reevaluate();
  assert.equal(a.dataCalls, 2);
  assert.equal(h.failures.length, 3);
  h.attrsFastPath();
  assert.equal(a.dataCalls, 2);
  assert.equal(h.projector.structuralFailed(), false);
  assert.ok(h.failures.every(e => e.message === "data receiver failed"));
});

test("immutable updates skip unrelated DOM branches and preserve nested and skipped patches", t => {
  const h = storeProjectorHarness(t);
  h.patch([{ op: "move", key: "B", parentKey: "A", beforeKey: null }]);
  // Give the unrelated branch a managed attribute so a full traversal would read it.
  h.patch([{ op: "update", key: "A", attrs: { set: { fixed: "1" } } }], "other");
  h.reevaluate();
  const [parent, other] = h.document.body.children;
  const [child] = parent.children;
  assert.equal(other.getAttribute("fixed"), "1");
  const unrelated = t.mock.method(other, "getAttribute");
  const placement = t.mock.method(parent, "insertBefore");
  h.patch([{ op: "update", key: "B", attrs: { set: { phase: "2" } } }]);
  h.patch([{ op: "update", key: "A", attrs: { set: { x: "42" } } }]);
  h.reevaluate();
  assert.equal(child.getAttribute("phase"), "2");
  assert.equal(parent.getAttribute("x"), "42");
  assert.equal(unrelated.mock.callCount(), 0);
  assert.equal(placement.mock.callCount(), 0);
  h.patch([{ op: "update", key: "B", attrs: { remove: ["phase"] } }]);
  h.reevaluate();
  assert.equal(child.getAttribute("phase"), null);
  assert.deepEqual(h.failures, []);
});

test("a frozen array from a custom source does not guarantee immutable descendants", t => {
  const document = fakeDocument();
  const projector = new WebProjector({
    document,
    resourceClient: { async resource() { throw new Error("unused"); } },
  });
  t.after(() => projector.teardown());
  const shared = { ...node("B"), attrs: { x: "before" } };
  const project = value => projector.reevaluate({
    read: () => view(Object.freeze([{ ...node("A"), attrs: { x: value } }, shared])),
  }, () => {});
  project("1");
  const [a, b] = document.body.children;
  shared.attrs.x = "after";
  project("2");
  assert.equal(a.getAttribute("x"), "2");
  assert.equal(b.getAttribute("x"), "after");
  assert.equal(document.body.children[1], b);
});

test("a custom source can reuse mutable domain records around immutable Store roots", t => {
  const h = storeProjectorHarness(t);
  const domains = h.store.readPresentationFacts().domains;
  const wrapper = { ...domains[0] };
  const project = () => h.projector.reevaluate({ read() {
    const current = view([]);
    current.subsystems[0].domains = [wrapper, h.store.readPresentationFacts().domains[1]];
    return current;
  } }, () => {});
  project();
  const [first, , other] = h.document.body.children;
  h.patch([{ op: "update", key: "A", attrs: { set: { x: "new" } } }], "other");
  wrapper.zIndex = 10;
  // A fresh outer envelope must not hide mutations of a previously used domain.
  project();
  assert.ok(h.document.body.children[0] === other);
  assert.ok(h.document.body.children[2] === first);
  assert.equal(other.getAttribute("x"), "new");
  assert.deepEqual(h.failures, []);
});

test("a reentrant projection must not cache the interrupted view as fully projected", t => {
  const h = storeProjectorHarness(t);
  const [first, second] = h.document.body.children;
  h.patch([{ op: "update", key: "A", data: { set: { tick: 1 } } }]);
  const outer = h.store.readPresentationFacts().domains;
  const project = domains => {
    const current = view([]);
    current.subsystems[0].domains = domains;
    h.projector.reevaluate({ read: () => current }, () => {});
  };
  first.receiveRenderData = () => {
    h.patch([{ op: "update", key: "B", attrs: { set: { nested: "yes" } } }]);
    h.reevaluate();
  };
  project(outer);
  assert.equal(second.getAttribute("nested"), "yes");
  h.patch([{ op: "update", key: "A", attrs: { set: { x: "new" } } }], "other");
  project([outer[0], h.store.readPresentationFacts().domains[1]]);
  assert.equal(second.getAttribute("nested"), null);
  assert.deepEqual(h.failures, []);
});

test("subclass members cannot intercept projection or be overwritten by retained state", t => {
  class Derived extends WebProjector {
    projected = "owned by subclass";
    deliver() { throw new Error("unexpected call to subclass deliver"); }
    applyUpdates() { throw new Error("unexpected call to subclass applyUpdates"); }
  }
  const document = fakeDocument();
  const failures = [];
  const projector = new Derived({
    document,
    resourceClient: { async resource() { throw new Error("unused"); } },
    reportFailure: error => failures.push(error),
  });
  t.after(() => projector.teardown());
  for (const x of ["1", "2"]) {
    projector.reevaluate({ read: () => view([{ ...node("A"), attrs: { x } }]) }, () => {});
    assert.deepEqual(failures, []);
    assert.equal(document.body.children[0].getAttribute("x"), x);
    assert.equal(projector.projected, "owned by subclass");
  }
  projector.teardown();
  assert.equal(projector.projected, "owned by subclass");
});

test("local structure skips static branches and preserves live elements across skipped mixed revisions", t => {
  const h = storeProjectorHarness(t);
  const [a, b, otherA] = h.document.body.children;
  const insert = (key, parentKey) => ({ op: "insert", parentKey, beforeKey: null, node: node(key) });
  h.patch([
    insert("static", "A"), insert("branch", "A"), insert("leaf", "branch"), insert("gone", "B"),
    { op: "update", key: "static", attrs: { set: { fixed: "yes" } } },
    { op: "update", key: "leaf", attrs: { set: { x: "1" } } },
  ]);
  h.reevaluate();
  const [fixed, branch] = a.children;
  const [leaf] = branch.children;
  const [gone] = b.children;
  const leafContext = leaf.context;
  const read = t.mock.method(fixed, "getAttribute");
  const delivery = [];
  leaf.receiveRenderData = data => delivery.push(["leaf", data.n]);
  b.receiveRenderData = data => delivery.push(["B", data.n]);
  h.patch([
    { op: "move", key: "leaf", parentKey: "B", beforeKey: "gone" },
    { op: "remove", key: "gone" },
    { op: "move", key: "branch", parentKey: "leaf", beforeKey: null },
    { op: "update", key: "leaf", attrs: { set: { x: "2" } }, data: { set: { n: 2 } } },
  ]);
  h.patch([insert("later", "B"), { op: "update", key: "B", data: { set: { n: 3 } } }]);
  h.patch([{ op: "update", key: "A", attrs: { set: { other: "4" } } }], "other");
  h.reevaluate();
  assert.equal(read.mock.callCount(), 0);
  assert.equal(b.children[0], leaf);
  assert.equal(leaf.children[0], branch);
  assert.equal(leaf.context, leafContext);
  assert.equal(leaf.getAttribute("x"), "2");
  assert.equal(gone.parentNode, null);
  assert.equal(otherA.getAttribute("other"), "4");
  assert.deepEqual(delivery, [["leaf", 2], ["B", 3]]);
  assert.deepEqual(h.failures, []);
});

function wideScene(t) {
  const harness = storeProjectorHarness(t);
  harness.patch(Array.from({ length: 320 }, (_, i) => ({
    op: "insert", parentKey: "A", beforeKey: null,
    node: { ...node("v" + i), attrs: {
      x: "0", y: "0", frame: "1", elapsed: "2", dir: "l", alpha: "255", rank: "2", visible: "true",
    } },
  })));
  harness.reevaluate();
  return { ...harness, parent: harness.document.body.children[0] };
}

test("an elapsed-only Store update repairs externally changed alpha in the same task", t => {
  const { patch, reevaluate, parent, failures } = wideScene(t);
  const child = parent.children[0];
  child.setAttribute("alpha", "0");
  const before = child.attributeWrites;
  patch([{ op: "update", key: "v0", attrs: { set: { elapsed: "3" } } }]);
  reevaluate();
  assert.equal(child.getAttribute("elapsed"), "3");
  assert.equal(child.getAttribute("alpha"), "255");
  assert.equal(child.attributeWrites - before, 2);
  assert.deepEqual(failures, []);
});

test("tail append repairs externally swapped early siblings in the same task", t => {
  const { patch, reevaluate, parent, failures } = wideScene(t);
  const original = parent.children.slice();
  parent.insertBefore(original[1], original[0]);
  patch([{ op: "insert", parentKey: "A", beforeKey: null, node: node("tail") }]);
  reevaluate();
  assert.equal(parent.children.length, 321);
  original.forEach((child, i) => assert.equal(parent.children[i], child));
  assert.deepEqual(failures, []);
});

test("wide list summaries require the exact predecessor and never survive a rejected patch", t => {
  const { patch, reevaluate, parent, failures, store } = wideScene(t);
  const update = (i, x) => ({ op: "update", key: "v" + i, attrs: { set: { x } } });
  const first = store.readPresentationFacts().domains[0].roots;
  patch([update(319, "last"), update(5, "first"), update(5, "again")]);
  patch([update(140, "middle")]);
  reevaluate();
  assert.equal(parent.children[5].getAttribute("x"), "again");
  assert.equal(parent.children[140].getAttribute("x"), "middle");
  assert.equal(parent.children[319].getAttribute("x"), "last");
  assert.equal(first[0].children[5].attrs.x, "0");
  const { revision, roots } = store.snapshotForQualification().domains[0];
  const failed = store.onPatch({
    type: "render.patch", domainId: "domain", baseRevision: revision, revision: revision + 1,
    ops: [update(0, "bad"), { op: "update", key: "v319", attrs: { remove: ["missing"] } }],
  });
  assert.equal(failed.kind, "protocol-fatal");
  assert.equal(store.snapshotForQualification().domains[0].roots, roots);
  patch([update(319, "right"), update(0, "left")]);
  reevaluate();
  assert.equal(parent.children[0].getAttribute("x"), "left");
  assert.equal(parent.children[319].getAttribute("x"), "right");
  assert.deepEqual(failures, []);
});
