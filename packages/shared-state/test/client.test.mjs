import { eventLog } from "../fixtures/event-log.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import {
  SharedStateError,
  createInMemorySharedStateBinding,
  createSharedStateAuthority,
  createSharedStateClient,
  prepareSharedStateDefinition,
} from "../dist/index.js";

const target = { namespace: "n", key: "k" };
const transaction = { conditions: [{ key: target, version: 0 }], writes: [{ type: "put", key: target, value: 1 }] };
const fails = (code) => (error) => error instanceof SharedStateError && error.code === code;
const deferred = () => { let resolve, reject; const promise = new Promise((a, b) => { resolve = a; reject = b; }); return { promise, resolve, reject }; };

test("logical client fails fast unbound, survives rebind, and terminals with Runtime", async () => {
  const authority = createSharedStateAuthority(prepareSharedStateDefinition([]));
  const client = createSharedStateClient();
  await assert.rejects(client.read([target]), fails("BINDING_UNAVAILABLE"));
  const identity = client;
  const first = createInMemorySharedStateBinding(authority);
  client.attach(first);
  assert.equal((await client.read([target])).records[0].version, 0);
  client.detach();
  await assert.rejects(client.read([target]), fails("BINDING_UNAVAILABLE"));
  client.attach(createInMemorySharedStateBinding(authority));
  assert.equal(client, identity);
  await client.commit(transaction);
  client.terminate();
  await assert.rejects(client.read([target]), fails("TERMINAL"));
});

test("binding generation fences late read and maps dispatched lost commit to OUTCOME_UNKNOWN without replay", async () => {
  const readResult = deferred();
  const commitResult = deferred();
  const terminalA = deferred();
  let commitsA = 0;
  const bindingA = Object.freeze({
    read: () => readResult.promise,
    readInitial: () => Promise.reject(new Error()),
    list: () => Promise.reject(new Error()),
    scan: () => Promise.reject(new Error()),
    commit: () => { commitsA += 1; return { dispatched: Promise.resolve(), result: commitResult.promise }; },
    subscribe: () => Promise.reject(new Error()),
    terminal: terminalA.promise,
    close() {},
  });
  const authorityB = createSharedStateAuthority(prepareSharedStateDefinition([]));
  const client = createSharedStateClient(bindingA);
  const oldRead = client.read([target]);
  const oldCommit = client.commit(transaction);
  await Promise.resolve();
  terminalA.resolve();
  await Promise.resolve();
  client.attach(createInMemorySharedStateBinding(authorityB));
  readResult.resolve({ revision: 99, records: [{ key: target, value: "old", version: 99 }] });
  commitResult.resolve({ revision: 99, records: [{ key: target, version: 99 }] });
  await assert.rejects(oldRead, fails("BINDING_UNAVAILABLE"));
  await assert.rejects(oldCommit, fails("OUTCOME_UNKNOWN"));
  assert.equal(commitsA, 1);
  assert.equal((await client.read([target])).records[0].version, 0);
});

test("commit lost before dispatch is known no-commit and is never retried", async () => {
  const terminalBinding = deferred();
  let attempts = 0;
  const binding = Object.freeze({
    read: () => Promise.reject(new Error()),
    readInitial: () => Promise.reject(new Error()),
    list: () => Promise.reject(new Error()),
    scan: () => Promise.reject(new Error()),
    commit: () => {
      attempts += 1;
      return { dispatched: Promise.reject(new Error("not accepted")), result: Promise.reject(new Error("not accepted")) };
    },
    subscribe: () => Promise.reject(new Error()),
    terminal: terminalBinding.promise,
    close() {},
  });
  const client = createSharedStateClient(binding);
  await assert.rejects(client.commit(transaction), fails("BINDING_UNAVAILABLE"));
  assert.equal(attempts, 1);
  terminalBinding.resolve();
});

test("late old-binding subscription events cannot cross a rebind generation", async () => {
  const terminalA = deferred();
  let oldListener;
  const bindingA = Object.freeze({
    read: () => Promise.reject(new Error()),
    readInitial: () => Promise.reject(new Error()),
    list: () => Promise.reject(new Error()),
    scan: () => Promise.reject(new Error()),
    commit: () => ({ dispatched: Promise.reject(new Error()), result: Promise.reject(new Error()) }),
    subscribe: async (_keys, listener) => { oldListener = listener; return Object.freeze({ close() {} }); },
    terminal: terminalA.promise,
    close() {},
  });
  const authorityB = createSharedStateAuthority(prepareSharedStateDefinition([]));
  const client = createSharedStateClient(bindingA);
  const events = [];
  await client.subscribe([target], (event) => events.push(event));
  terminalA.resolve();
  await Promise.resolve();
  client.attach(createInMemorySharedStateBinding(authorityB));
  oldListener({ type: "change", revision: 99, records: [{ key: target, value: "stale", version: 99 }] });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(events, [{ type: "terminal", reason: "binding-terminal" }]);
});

test("old subscriptions terminal on binding loss and fresh subscribe gets a fresh baseline", async () => {
  const authority = createSharedStateAuthority(prepareSharedStateDefinition([]));
  const first = createInMemorySharedStateBinding(authority);
  const client = createSharedStateClient(first);
  const old = eventLog();
  await client.subscribe([target], old.record);
  await old.waitFor(() => old.events[0]?.type === "baseline", "original baseline");
  first.close();
  await old.waitFor(() => old.events.at(-1)?.type === "terminal", "old subscription termination");
  assert.equal(old.events.at(-1).reason, "binding-terminal");
  client.attach(createInMemorySharedStateBinding(authority));
  const fresh = eventLog();
  await client.subscribe([target], fresh.record);
  await fresh.waitFor(() => fresh.events.length === 1, "new baseline");
  assert.deepEqual(fresh.events.map((event) => event.type), ["baseline"]);
});

test("binding loss fences stalled calls without transport cooperation and closes late handles", async () => {
  const never = new Promise(() => {});
  const subscription = deferred();
  const terminal = deferred();
  const client = createSharedStateClient({
    read: () => never, readInitial: () => never, list: () => never, scan: () => never,
    commit: () => ({ dispatched: Promise.resolve(), result: never }),
    subscribe: () => subscription.promise,
    terminal: terminal.promise, close() {},
  });
  const read = client.read([target]);
  const commit = client.commit(transaction);
  const subscribing = client.subscribe([target], () => {});
  terminal.resolve();
  await Promise.all([
    assert.rejects(read, fails("BINDING_UNAVAILABLE")),
    assert.rejects(commit, fails("OUTCOME_UNKNOWN")),
    assert.rejects(subscribing, fails("BINDING_UNAVAILABLE")),
  ]);
  let closed = 0;
  subscription.resolve({ close() { closed++; } });
  await Promise.resolve();
  assert.equal(closed, 1);
});
