import assert from "node:assert/strict";
import test from "node:test";
import WebSocket from "ws";
import { LoopbackRendererControlBinding } from "../dist/loopback-renderer-control.js";

function connect(endpoint) {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(endpoint);
    socket.once("open", () => resolve(socket)); socket.once("error", reject);
  });
}

test("Control rendezvous converges in both arrival orders with one-shot endpoints", async () => {
  for (const order of ["acquire-first", "document-first"]) {
    const binding = new LoopbackRendererControlBinding();
    const acquireAbort = new AbortController();
    const documentAbort = new AbortController();
    let acquired;
    let document;
    if (order === "acquire-first") {
      acquired = binding.binding.acquire(`token-${order}`, acquireAbort.signal);
      document = binding.beginDocument(documentAbort.signal);
    } else {
      document = binding.beginDocument(documentAbort.signal);
      acquired = binding.binding.acquire(`token-${order}`, acquireAbort.signal);
    }
    const candidate = await document;
    const socket = await connect(candidate.controlEndpoint);
    const carrier = await acquired;
    await carrier.send("hello");
    assert.equal(await new Promise((resolve) => socket.once("message", (raw) => resolve(raw.toString()))), "hello");
    await assert.rejects(connect(candidate.controlEndpoint));
    assert.equal(candidate.lifetime.aborted, false);
    socket.close();
    await carrier.closed;
    assert.equal(candidate.lifetime.aborted, true);
    candidate.retire(); binding.close();
  }
});

test("Control rendezvous cancellation does not consume the opposite side", async () => {
  const binding = new LoopbackRendererControlBinding();
  const firstDocument = new AbortController();
  const abandoned = binding.beginDocument(firstDocument.signal);
  firstDocument.abort(new Error("abandoned document"));
  await assert.rejects(abandoned, /abandoned document/u);
  const acquired = binding.binding.acquire("fresh-token", new AbortController().signal);
  const candidate = await binding.beginDocument(new AbortController().signal);
  const socket = await connect(candidate.controlEndpoint);
  assert.ok(await acquired);
  socket.close(); binding.close();
});

test("abort between endpoint creation and renderer connection revokes the pending document", { timeout: 3000 }, async (t) => {
  const binding = new LoopbackRendererControlBinding();
  t.after(() => binding.close());
  const controller = new AbortController();
  const pending = binding.binding.acquire("token", controller.signal);
  const candidate = await binding.beginDocument(new AbortController().signal);
  controller.abort(new Error("acquire abandoned"));
  await assert.rejects(pending, /acquire abandoned/);
  assert.equal(candidate.lifetime.aborted, true);
  await assert.rejects(connect(candidate.controlEndpoint));
});

test("navigation supersession while opening an endpoint hands it to the newest document only", { timeout: 3000 }, async (t) => {
  const binding = new LoopbackRendererControlBinding();
  t.after(() => binding.close());
  const acquired = binding.binding.acquire("token", new AbortController().signal);
  const superseded = binding.beginDocument(new AbortController().signal);
  const current = binding.beginDocument(new AbortController().signal);
  await assert.rejects(superseded, /superseded/);
  const candidate = await current;
  const socket = await connect(candidate.controlEndpoint);
  assert.ok(await acquired);
  socket.close();
});
