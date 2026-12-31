import test from "node:test";
import assert from "node:assert/strict";
import {
  SharedStateError,
  prepareSharedStateDefinition,
} from "../dist/index.js";
import {
  compareSharedStateKeys,
  jsonValueMetrics,
  validateSharedStateKey,
  validateTransaction,
} from "../dist/testing.js";

const fails = (code) => (error) => error instanceof SharedStateError && error.code === code;

test("identity grammar uses exact Unicode scalar strings without byte budgets", () => {
  assert.deepEqual(validateSharedStateKey({ namespace: " A ", key: "é" }), { namespace: " A ", key: "é" });
  assert.throws(() => validateSharedStateKey({ namespace: "", key: "x" }), fails("INVALID_REQUEST"));
  assert.throws(() => validateSharedStateKey({ namespace: "a/b", key: "x" }), fails("INVALID_REQUEST"));
  assert.throws(() => validateSharedStateKey({ namespace: "a", key: "\u0000" }), fails("INVALID_REQUEST"));
  assert.throws(() => validateSharedStateKey({ namespace: "a", key: "\ud800" }), fails("INVALID_REQUEST"));
  validateSharedStateKey({ namespace: "é".repeat(32), key: "x" });
  validateSharedStateKey({ namespace: "é".repeat(33), key: "x" });
  validateSharedStateKey({ namespace: "n", key: "😀".repeat(64) });
  validateSharedStateKey({ namespace: "n", key: "😀".repeat(65) });
});

test("canonical order is unsigned UTF-8 and does not normalize", () => {
  const keys = [
    { namespace: "ä", key: "a" },
    { namespace: "z", key: "a" },
    { namespace: "e\u0301", key: "a" },
    { namespace: "é", key: "a" },
  ].sort(compareSharedStateKeys);
  assert.deepEqual(keys.map((entry) => entry.namespace), ["e\u0301", "z", "ä", "é"]);
});

test("JSON size and depth are metrics only", () => {
  assert.deepEqual(jsonValueMetrics(null), { encodedBytes: 4, depth: 0 });
  assert.deepEqual(jsonValueMetrics([]), { encodedBytes: 2, depth: 1 });
  assert.deepEqual(jsonValueMetrics({ a: "😀" }), { encodedBytes: Buffer.byteLength(JSON.stringify({ a: "😀" })), depth: 1 });
  let value = null;
  for (let index = 0; index < 64; index += 1) value = [value];
  assert.equal(jsonValueMetrics(value).depth, 64);
  validateTransaction({ conditions: [{ key: { namespace: "n", key: "k" }, version: 0 }], writes: [{ type: "put", key: { namespace: "n", key: "k" }, value }] });
  value = [value];
  validateTransaction({ conditions: [{ key: { namespace: "n", key: "k" }, version: 0 }], writes: [{ type: "put", key: { namespace: "n", key: "k" }, value }] });
  const exact = "x".repeat(256 * 1024);
  validateTransaction({ conditions: [{ key: { namespace: "n", key: "k" }, version: 0 }], writes: [{ type: "put", key: { namespace: "n", key: "k" }, value: exact }] });
  validateTransaction({ conditions: [{ key: { namespace: "n", key: "k" }, version: 0 }], writes: [{ type: "put", key: { namespace: "n", key: "k" }, value: `${exact}x` }] });
});

test("prepared definitions are detached, frozen and unique", () => {
  const source = { nested: [1] };
  const prepared = prepareSharedStateDefinition([{ namespace: "n", key: "k", value: source }]);
  source.nested[0] = 2;
  assert.deepEqual(prepared.records[0].value, { nested: [1] });
  assert(Object.isFrozen(prepared));
  assert(Object.isFrozen(prepared.records[0].value));
  assert.throws(() => prepareSharedStateDefinition([
    { namespace: "n", key: "k", value: null },
    { namespace: "n", key: "k", value: null },
  ]), fails("INVALID_REQUEST"));
});

test("prepared records may exceed both former count and total byte ceilings", () => {
  const records = Array.from({ length: 4097 }, (_, index) => ({
    namespace: "count", key: String(index), value: index === 0 ? "x".repeat(8 * 1024 * 1024) : null,
  }));
  assert.equal(prepareSharedStateDefinition(records).records.length, records.length);
});

test("transaction structural admission precedes OCC", () => {
  assert.throws(() => validateTransaction({ conditions: [], writes: [] }), fails("INVALID_REQUEST"));
  assert.throws(() => validateTransaction({
    conditions: [{ key: { namespace: "n", key: "a" }, version: 0 }],
    writes: [{ type: "put", key: { namespace: "n", key: "b" }, value: 1 }],
  }), fails("INVALID_REQUEST"));
  assert.throws(() => validateTransaction({
    conditions: [
      { key: { namespace: "n", key: "a" }, version: 0 },
      { key: { namespace: "n", key: "a" }, version: 0 },
    ],
    writes: [{ type: "put", key: { namespace: "n", key: "a" }, value: 1 }],
  }), fails("INVALID_REQUEST"));
});

test("a transaction may exceed 2 MiB", () => {
  const value = "x".repeat(256 * 1024);
  const conditions = Array.from({ length: 9 }, (_, index) => ({
    key: { namespace: "payload", key: String(index) }, version: 0,
  }));
  const writes = conditions.map(({ key }) => ({ type: "put", key, value }));
  validateTransaction({ conditions: conditions.slice(0, 8), writes: writes.slice(0, 8) });
  assert.equal(validateTransaction({ conditions, writes }).writes.length, 9);
});
