import assert from "node:assert/strict";
import test from "node:test";
import { decodeForRole, encodeForRole } from "../../packages/data/dist/profile-codec.js";
import { RenderKeyHistory } from "../../packages/subsystem/dist/internal/shared/render-key-history.js";
import { connectedSender, domains, newStore, node, settle, state } from "./helpers/render-fixtures.mjs";

// Inspect storage, not just logical membership or noisy process heap sizes.
function footprint(history) {
  let runs = 0;
  for (const group of history.patterns.values()) {
    runs += group.runs.length + (group.columns?.length ?? 0);
    if (group.slots) for (const slot of group.slots.values()) runs += slot.length;
  }
  return { patterns: history.patterns.size, runs, literals: history.literals.size, references: history.references.size };
}

test("five recurring scenes stop growing history at both endpoints", async t => {
  // Synthetic workload with 1,238 retirements per lap. Static keys use the
  // visit counter, actors also have a continuous serial, some keys only
  // occur on three or four of the five stops.
  let serial = 0;
  function scene(epoch) {
    const map = (epoch - 1) % 5;
    const children = Array.from({ length: 199 }, (_, i) => node(`map:${map}:tile:${i}:e${epoch}`));
    for (let i = 0; i < [11, 17, 24, 28, 33][map]; i++) {
      const prefix = `unit:e${epoch}:v${++serial}`;
      children.push(node(prefix + ":host", [node(prefix + ":body")]));
    }
    children.push(node(`clip:all:${epoch}`));
    if (map < 3) children.push(node(`clip:a:${epoch}`));
    if (map < 4) children.push(node(`clip:b:${epoch}`));
    return state([node("viewport", [node(`scene:${map}:e${epoch}`, children)])]);
  }
  const { manager, domain, messages } = await connectedSender({ initialState: scene(1) });
  const [record] = manager.domains;
  const store = newStore();
  const receive = () => {
    const message = decodeForRole(encodeForRole(messages.pop(), "subsystem"), "renderer");
    assert.equal(store.onSnapshot(message).kind, "accepted");
  };
  receive();
  const histories = [record.consumedKeys, store.identities.get("d1").consumedKeys];
  const retired = new Set();
  let warm;
  for (let epoch = 1; epoch <= 100; epoch++) {
    for (const key of record.nodes.keys()) if (key !== "viewport") retired.add(key);
    domain.replace(scene(epoch + 1));
    await settle();
    receive();
    if (![25, 30, 50, 100].includes(epoch)) continue;
    assert.equal(retired.size, 1238 * epoch / 5);
    t.diagnostic(JSON.stringify({ laps: epoch / 5, retired: retired.size, endpoints: histories.map(footprint) }));
    assert.deepEqual(footprint(histories[0]), footprint(histories[1]));
    for (const history of histories) {
      const size = footprint(history);
      if (epoch >= 30) {
        warm ??= size;
        assert.deepEqual(size, warm);
      }
      assert.equal(size.literals, 0);
      assert.ok(size.runs < 80);
      for (const key of retired) assert.ok(history.has(key), key);
      for (const key of record.nodes.keys()) assert.ok(!history.has(key), key);
      assert.equal(history.has("map:0:tile:0:e2"), false);
      assert.equal(history.has("unit:e1:v12:body"), false);
    }
  }
  const old = "unit:e1:v1:body";
  const insert = key => ({ op: "insert", parentKey: null, beforeKey: null, node: node(key) });
  assert.throws(() => domain.replace(state([node(old)])), /reused/);
  assert.throws(() => domain.update({ nodes: [{ key: old, data: { set: { n: 1 } } }] }), /missing/);
  assert.throws(() => domain.emit({ targetKey: old, name: "hit", data: {} }), /Stale/);
  const gap = "unit:e1:v12:body";
  assert.throws(() => domain.patch({ ops: [
    insert(gap), { op: "remove", key: gap }, { op: "remove", key: "viewport" }, insert(old),
  ] }), /already used/);
  assert.ok(record.nodes.has("viewport"));
  domain.patch({ ops: [insert(gap), { op: "remove", key: gap }] });
  assert.throws(() => domain.patch({ ops: [insert(gap)] }), /already used/);
  await settle();
  const patch = decodeForRole(encodeForRole(messages.pop(), "subsystem"), "renderer");
  assert.equal(store.onPatch(patch).kind, "accepted");
  assert.ok(histories.every(history => history.has(gap)));
  domain.close();
  assert.deepEqual(footprint(record.consumedKeys), { patterns: 0, runs: 0, literals: 0, references: 0 });
  assert.equal(record.nodes.size + record.locations.size + record.state.roots.length, 0);
});

test("numbered labels after earlier counters do not retain one pattern per scene", async () => {
  const labels = ["idle7", "turn0", "glow3", "slideA1", "trail2", "blink4"];
  const keys = visit => [
    ...labels.map(label => `figure:v${visit}:part${visit === 0 ? 2 : 1}:pose:${label}`),
    // Two nonadjacent changing fields with a fixed prefix, infix and suffix.
    `set4:row${visit}:layer3:col${visit * 2}:type6:variant0`,
  ];
  const roots = visit => keys(visit).map(key => node(key));
  const { manager, domain, messages } = await connectedSender({ initialState: state(roots(0)) });
  const store = newStore();
  const receive = () => {
    const message = decodeForRole(encodeForRole(messages.pop(), "subsystem"), "renderer");
    assert.equal(store.onSnapshot(message).kind, "accepted");
  };
  receive();
  const [record] = manager.domains;
  const histories = [record.consumedKeys, store.identities.get("d1").consumedKeys];
  let warm;
  for (let visit = 1; visit <= 80; visit++) {
    domain.replace(state(roots(visit)));
    await settle();
    receive();
    for (const history of histories) {
      if (visit >= 8) {
        warm ??= footprint(history);
        assert.deepEqual(footprint(history), warm);
        assert.equal(warm.references, labels.length + 1);
        assert.equal(warm.literals, 0);
      }
      for (const key of keys(visit)) assert.equal(history.has(key), false, key);
    }
  }
  const old = keys(1)[0];
  const fresh = "unseen:8:tile0:label1";
  const insert = key => ({ op: "insert", parentKey: null, beforeKey: null, node: node(key) });
  const ops = [insert(fresh), { op: "remove", key: fresh }, insert(old)];
  assert.throws(() => domain.replace(state([node(fresh), node(old)])), /reused/);
  assert.throws(() => domain.patch({ ops }), /already used/);
  assert.throws(() => domain.emit({ targetKey: old, name: "hit", data: {} }), /Stale/);
  assert.equal(store.onPatch({
    type: "render.patch", domainId: "d1", baseRevision: 81, revision: 82, ops,
  }).kind, "protocol-fatal");
  assert.equal(store.isPresentationTargetCurrent("d1", old), false);
  assert.equal(store.isPresentationTargetCurrent("d1", keys(80)[0]), true);
  for (const history of histories) {
    for (let visit = 0; visit < 80; visit++) {
      for (const key of keys(visit)) assert.ok(history.has(key), key);
    }
    for (const key of [fresh, "figure:v1:part1:pose:idle8", "figure:v1:part2:pose:idle7",
      "set4:row10:layer3:col21:type6:variant0"]) assert.equal(history.has(key), false, key);
    assert.deepEqual(footprint(history), warm, "a rejected edit must not establish a reference");
  }
});

test("chosen counter positions distinguish literal zeroes and survive changing field widths", () => {
  const history = new RenderKeyHistory();
  const key = (x, y, z) => `0,1:α\0:${x}:${y}:${z}`;
  const seen = new Set([key(0, 0, 0)]);
  for (let n = 1; n <= 100; n++) seen.add(key(n, n, 0));
  history.consume(seen);
  for (let n = 1; n <= 100; n++) {
    for (const candidate of [key(n, n, 0), key(0, n, n), key(n, 0, n), key(n, n, "00")]) {
      assert.equal(history.has(candidate), seen.has(candidate), candidate);
    }
  }
  history.clear();
  assert.equal(history.references.size, 0);
  history.consume([key(0, 1, 1)]);
  assert.ok(!history.has(key(1, 1, 0)));
});

test("changing the position of a visit counter or the removal batch keeps exact membership", () => {
  const history = new RenderKeyHistory();
  const retired = new Set();
  for (let epoch = 1; epoch <= 80; epoch++) {
    const keys = [];
    for (let slot = 0; slot < 100; slot++) {
      keys.push(`visit:${epoch}:slot:${slot}`, `slot:${slot * 7}:visit:${epoch}`);
    }
    for (const key of keys) retired.add(key);
    if (epoch === 2) history.consume(keys.splice(0, 2));
    history.consume(keys.reverse());
  }
  for (const key of retired) assert.ok(history.has(key), key);
  assert.equal(history.has("visit:40:slot:100"), false);
  assert.equal(history.has("slot:6:visit:40"), false);
  assert.equal(history.has("slot:7:visit:81"), false);
  assert.equal(footprint(history).literals, 0);
  assert.ok(footprint(history).runs < 110);
});

test("consecutive serial blocks with a gap between laps stay compact without consuming the gap", () => {
  const history = new RenderKeyHistory();
  for (let lap = 0; lap < 60; lap++) {
    for (let stop = 0; stop < 5; stop++) {
      const key = n => `visit:${5 * lap + stop}:actor:${11 * lap + 2 * stop + n}`;
      history.consume([key(0), key(1)]);
      assert.ok(history.has(key(0)) && history.has(key(1)));
      assert.equal(history.has(key(2)), false);
    }
  }
  assert.deepEqual(footprint(history), { patterns: 1, runs: 5, literals: 0, references: 0 });
});

test("numeric compression agrees with exact strings across holes, shifts, overflow and opaque keys", () => {
  const history = new RenderKeyHistory();
  const seen = new Set();
  const candidates = new Set();
  const consume = keys => {
    for (const key of keys) seen.add(key);
    history.consume(keys);
  };
  consume(["plain", "A\0B:01", "a\n0", "😀1:0\n", "a:00:1:tail", "é", "v9007199254740993", "x" + "9".repeat(2000)]);
  for (const key of ["Plain", "A\0B:1", "a\n00", "😀0:1\n", "a:0:1:tail", "e\u0301", "v9007199254740992"]) candidates.add(key);
  for (let i = 0; i < 100; i++) {
    const epoch = Number.MAX_SAFE_INTEGER - 300 + 3 * i;
    const serial = 1000 - 7 * i;
    consume([0, 3, 1].map(n => `a${epoch}:v${serial + n}:leaf`));
    for (let n = -1; n <= 4; n++) candidates.add(`a${epoch}:v${serial + n}:leaf`);
    candidates.add(`a${epoch + 1}:v${serial}:leaf`);
    consume([`sparse:${i * i}`]);
    candidates.add(`sparse:${i * i + 2}`);
  }
  for (const key of [...seen, ...candidates]) assert.equal(history.has(key), seen.has(key), key);
  history.clear();
  for (const key of seen) assert.equal(history.has(key), false);
});

test("retired base-36 domain identities remain exact across carrier replacement", () => {
  const store = newStore(1, []);
  for (let i = 1; i <= 200; i++) {
    if (i !== 37) assert.equal(store.onDomains(domains("d" + i.toString(36))).kind, "accepted");
  }
  store.beginCarrier();
  assert.equal(store.onDomains(domains("d11", "d01", "dA", "d0", "dzzzzzzzzzzzz")).kind, "accepted");
  assert.equal(store.identities.size, 5);
  for (const retired of ["d1", "da", "dz", "d10", "d12", "d5k"]) {
    assert.equal(store.onDomains(domains(retired)).kind, "protocol-fatal");
  }
  assert.deepEqual(footprint(store.retiredDomainIds), { patterns: 1, runs: 2, literals: 0, references: 0 });
});
