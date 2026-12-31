import test from "node:test";
import assert from "node:assert/strict";
import { createMemoryCarrierPair } from "@loomrealm/foundation/testing";
import {
  connectRendererControlPeer,
  createMainRendererControlPeer,
  prepareRendererHelloResultV2,
} from "../dist/index.js";

const snapshot = (revision = 1) => Object.freeze({
  sessionId: "session",
  revision,
  runtimes: Object.freeze([{ subsystemKey: "game", state: "ready" }]),
  stack: Object.freeze([{ frameId: "f:1", subsystemKey: "game", lifecycle: "active", activationId: "a:1" }]),
  dataAuthorities: Object.freeze([]),
});

test("concrete peers perform one-shot hello and lazy initial handoff", async () => {
  const pair = createMemoryCarrierPair();
  const main = createMainRendererControlPeer({
    carrier: pair.left,
    acceptHello(peer, params, version) {
      assert.equal(params.rendererControlToken, "token");
      assert.equal(version, 2);
      const initial = snapshot();
      return { kind: "accepted", snapshot: initial, preparedHelloText: prepareRendererHelloResultV2(initial) };
    },
  });
  const connected = await connectRendererControlPeer({ carrier: pair.right, rendererControlToken: "token" });
  assert.equal(connected.kind, "connected");
  assert.equal(connected.snapshot.revision, 1);

  main.publish(snapshot(2));
  const iterator = connected.peer.states()[Symbol.asyncIterator]();
  assert.equal((await iterator.next()).value.revision, 2);
  await connected.peer.close();
});

test("protocol peer rejects unsupported version before authority acceptance", async () => {
  const pair = createMemoryCarrierPair();
  let calls = 0;
  createMainRendererControlPeer({ carrier: pair.left, acceptHello() { calls += 1; throw new Error("unreachable"); } });
  const outcome = await connectRendererControlPeer({ carrier: pair.right, rendererControlToken: "token", protocolVersions: [1] });
  assert.deepEqual(outcome, { kind: "rejected", code: "RENDERER_CONTROL_PROTOCOL_UNSUPPORTED" });
  assert.equal(calls, 0);
});

test("renderer peer fail-closes revision regression", async () => {
  const pair = createMemoryCarrierPair();
  const main = createMainRendererControlPeer({
    carrier: pair.left,
    acceptHello() { const value = snapshot(2); return { kind: "accepted", snapshot: value, preparedHelloText: prepareRendererHelloResultV2(value) }; },
  });
  const connected = await connectRendererControlPeer({ carrier: pair.right, rendererControlToken: "token" });
  assert.equal(connected.kind, "connected");
  main.publish(snapshot(2));
  const iterator = connected.peer.states()[Symbol.asyncIterator]();
  assert.equal((await iterator.next()).done, true);
  assert.equal((await connected.peer.terminal).kind, "protocol-fatal");
});

test("large identifiers and version offers pass through a fragmented hello in both directions", async () => {
  const pair = createMemoryCarrierPair();
  const key = "界".repeat(150_000);
  const state = {
    sessionId: key, revision: 1,
    runtimes: [{ subsystemKey: key, state: "ready" }],
    stack: [{ frameId: key, subsystemKey: key, lifecycle: "active", activationId: key }],
    dataAuthorities: [],
  };
  createMainRendererControlPeer({
    carrier: pair.left,
    acceptHello(_peer, params) {
      assert.equal(params.rendererControlToken, key);
      return { kind: "accepted", snapshot: state, preparedHelloText: prepareRendererHelloResultV2(state) };
    },
  });
  const connected = await connectRendererControlPeer({
    carrier: pair.right, rendererControlToken: key, protocolVersions: Array.from({ length: 20 }, (_, i) => i + 1),
  });
  assert.equal(connected.kind, "connected");
  assert.deepEqual(connected.snapshot, state);
  await connected.peer.close();
});
