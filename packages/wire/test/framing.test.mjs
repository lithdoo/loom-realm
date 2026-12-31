import { test } from "node:test";
import assert from "node:assert/strict";
import { createFramedCarrier, createFramedJsonChannel, JsonStreamReader, parseJsonText } from "../dist/index.js";

test("incremental JSON matches parseJsonText across arbitrary chunk boundaries", () => {
  const streamed = (source, visitor) => {
    const reader = new JsonStreamReader(visitor);
    for (let i = 0; i < source.length; i++) reader.push(source[i]);
    return reader.finish();
  };
  const scalar = (text) => { if (!text.isWellFormed()) throw new TypeError("Unicode"); };
  for (const text of [
    ' { "x" : 1e400 , "x": "\\uD800", "x" : [ -0.01e+3, true, null, "😀" ] } \n',
    ' {"__proto__":0,"__proto__":1,"a": [ {}, [ ] ] } ',
    ' "\\ud800" ',
  ]) {
    assert.deepEqual(streamed(text), parseJsonText(text));
  }
  for (const text of ['{"a":"\\ud800"}', '{"\\udfff":1}', '1e400', '[1,]', '[]{}', '[:]', '[[', '"bad']) {
    assert.throws(() => streamed(text, scalar));
    assert.throws(() => parseJsonText(text, scalar));
  }
  let value = streamed("[".repeat(12000) + "true" + "]".repeat(12000));
  for (let i = 0; i < 12000; i++) value = value[0];
  assert.equal(value, true);
});

function pair(wrap) {
  let close;
  const closed = new Promise((resolve) => { close = resolve; });
  const queues = [[], []];
  const signals = [];
  return queues.map((inbox, i) => wrap({
    closed,
    async close() { close(); for (const wake of signals) wake?.(); },
    async send(text) {
      queues[1 - i].push(text);
      signals[1 - i]?.();
    },
    async *messages() {
      for (;;) {
        if (!inbox.length) await new Promise((resolve) => { signals[i] = resolve; });
        if (!inbox.length) return;
        yield inbox.shift();
      }
    },
  }));
}

test("physical termination interrupts a stuck write, queued sends and a pending read", async () => {
  for (const size of [12, 200_000]) {
    let terminate;
    let entered;
    const started = new Promise((resolve) => { entered = resolve; });
    const raw = {
      closed: new Promise((resolve) => { terminate = resolve; }),
      send() { entered(); return new Promise(() => {}); },
      async *messages() { await new Promise(() => {}); },
      async close() { terminate({ kind: "closed" }); },
    };
    const endpoint = createFramedCarrier(raw);
    const first = endpoint.send("x".repeat(size));
    const second = endpoint.send("queued");
    const read = endpoint.messages()[Symbol.asyncIterator]().next();
    await started;
    terminate({ kind: "lost" });
    await Promise.all([assert.rejects(first), assert.rejects(second)]);
    assert.equal((await read).done, true);
    await assert.rejects(endpoint.send("after"));
  }
});

test("the last accepted inbound unit is drained before an orderly peer close", async () => {
  const [a, b] = pair(createFramedCarrier);
  const value = "x".repeat(300_000);
  await a.send(value);
  await a.close();
  const reader = b.messages()[Symbol.asyncIterator]();
  assert.equal((await reader.next()).value, value);
  assert.equal((await reader.next()).done, true);
});

test("bidirectional fragmented writes complete before either consumer reads", async () => {
  const [a, b] = pair(createFramedCarrier);
  const left = "x".repeat(131071) + "😀".repeat(100000);
  const right = "\x1eLR1:reserved text";
  await Promise.all([a.send(left), b.send(left), b.send(right)]);
  const first = a.messages()[Symbol.asyncIterator]();
  const second = b.messages()[Symbol.asyncIterator]();
  assert.equal((await first.next()).value, left);
  assert.equal((await first.next()).value, right);
  assert.equal((await second.next()).value, left);
  await assert.rejects(a.messages()[Symbol.asyncIterator]().next(), /reader/u);
  await a.close();
});

test("streamed JSON preserves scalar boundaries, escaping and own __proto__ data", async () => {
  const [a, b] = pair(createFramedJsonChannel);
  const source = {
    ["__proto__"]: ["\\".repeat(140000), "\n\t\"😀".repeat(35000)],
    other: [{}, [], false, true, null, -1e25, -0.0001, { "": "done" }],
  };
  await a.send(source);
  const { value } = await b.messages()[Symbol.asyncIterator]().next();
  assert.deepEqual(value, source);
  assert.equal(Object.getPrototypeOf(value), Object.prototype);
  await a.close();
});
