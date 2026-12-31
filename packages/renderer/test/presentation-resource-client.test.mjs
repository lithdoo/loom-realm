import assert from "node:assert/strict";
import test from "node:test";
import {
  createPresentationResourceClient,
  PresentationResourceError,
} from "../dist/internal/presentation-resource-client.js";
import { RendererResourceError } from "../dist/internal/resource-client.js";

const version = `sha256:${"b".repeat(64)}`;

test("presentation resource façade maps errors and returns caller-owned bytes", async () => {
  const source = new Uint8Array([1, 2, 3]);
  const lifetime = new AbortController();
  const client = createPresentationResourceClient({
    async resource(databasePath, namespace, key, expected) {
      assert.deepEqual([databasePath, namespace, key, expected], ["content", "images", "icons/a.png", version]);
      return { bytes: source, mime: "image/png", contentVersion: version };
    },
  }, lifetime.signal);
  const first = await client.resource("content", "images", "icons/a.png", version);
  first.bytes[0] = 9;
  const second = await client.resource("content", "images", "icons/a.png", version);
  assert.deepEqual([...second.bytes], [1, 2, 3]);
  assert.notEqual(first.bytes, source);

  for (const [internal, external] of [
    ["not-found", "CONTENT_NOT_FOUND"],
    ["conflict", "CONTENT_CONFLICT"],
    ["invalid", "CONTENT_INVALID"],
    ["unavailable", "CONTENT_UNAVAILABLE"],
    ["cancelled", "CONTENT_CANCELLED"],
  ]) {
    const failing = createPresentationResourceClient({ async resource() { throw new RendererResourceError(internal); } }, lifetime.signal);
    await assert.rejects(failing.resource("content", "images", "icons/a.png", version), (error) => error.code === external);
  }
  await assert.rejects(client.resource("GameData/", "images", "icons/a.png", version), (error) => error.code === "CONTENT_INVALID");
  const seen = [];
  const permissive = createPresentationResourceClient({
    async resource(databasePath, namespace, key, expected) {
      seen.push([databasePath, namespace, key, expected]);
      return { bytes: source, mime: "image/png", contentVersion: version };
    },
  }, lifetime.signal);
  await permissive.resource("GameData", "CON", "icons/a*.png", version);
  await permissive.resource("ModData", "CON", "icons/a*.png", version);
  assert.deepEqual(seen, [
    ["GameData", "CON", "icons/a*.png", version],
    ["ModData", "CON", "icons/a*.png", version],
  ]);
});

test("presentation resource lifetime and caller cancellation both close reads", async () => {
  for (const owner of ["caller", "lifetime"]) {
    const lifetime = new AbortController();
    const caller = new AbortController();
    const client = createPresentationResourceClient({
      resource(databasePath, namespace, key, expected, signal) {
        return new Promise((resolve, reject) => signal.addEventListener("abort", () => reject(new RendererResourceError("cancelled")), { once: true }));
      },
    }, lifetime.signal);
    const pending = client.resource("content", "images", "icons/a.png", version, { signal: caller.signal });
    (owner === "caller" ? caller : lifetime).abort();
    await assert.rejects(pending, (error) => error instanceof PresentationResourceError && error.code === "CONTENT_CANCELLED");
  }
});

test("an uncooperative resource provider cannot delay cancellation or return stale bytes", async () => {
  for (const owner of ["caller", "lifetime"]) {
    const lifetime = new AbortController();
    const caller = new AbortController();
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    const client = createPresentationResourceClient({ resource: () => gate }, lifetime.signal);
    const pending = client.resource("content", "images", "icons/a.png", version, { signal: caller.signal });
    (owner === "caller" ? caller : lifetime).abort();
    await assert.rejects(pending, { code: "CONTENT_CANCELLED" });
    release({ bytes: new Uint8Array([1]), mime: "image/png", contentVersion: version });
  }
});

test("the façade requires an exact non-coerced version in both directions", async () => {
  const client = createPresentationResourceClient({
    async resource() { return { bytes: new Uint8Array([1]), mime: "image/png", contentVersion: "stale" }; },
  }, new AbortController().signal);
  await assert.rejects(client.resource("content", "images", "icons/a.png", [version]), { code: "CONTENT_INVALID" });
  await assert.rejects(client.resource("content", "images", "icons/a.png", version), { code: "CONTENT_CONFLICT" });
});

test("post-teardown well-formed reads cancel before the private client is called", async () => {
  const lifetime = new AbortController();
  let calls = 0;
  const client = createPresentationResourceClient({ async resource() { calls += 1; throw new Error(); } }, lifetime.signal);
  lifetime.abort();
  await assert.rejects(client.resource("content", "images", "icons/a.png", version), (error) => error.code === "CONTENT_CANCELLED");
  assert.equal(calls, 0);
});

test("malformed signal-like input is rejected before the private client is called", async () => {
  const lifetime = new AbortController();
  let calls = 0;
  const client = createPresentationResourceClient({ async resource() { calls += 1; throw new Error(); } }, lifetime.signal);
  const malformed = { aborted: false, addEventListener() {} };
  await assert.rejects(
    client.resource("content", "images", "icons/a.png", version, { signal: malformed }),
    (error) => error instanceof PresentationResourceError && error.code === "CONTENT_INVALID",
  );
  assert.equal(calls, 0);
});
