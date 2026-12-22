import assert from "node:assert/strict";
import test from "node:test";
import { pwaBundleId } from "../scripts/pwa-bundle-id.mjs";
import { verifyIdentity } from "../src/offline-format.mjs";

test("Node and browser V2 identities bind generation and exact index digest", async () => {
  const hash = "f".repeat(64);
  const bundleId = pwaBundleId("generation", hash);
  const launch = { bundleId, index: { sha256: hash } };
  await verifyIdentity("generation", launch);
  await assert.rejects(verifyIdentity("other", launch));
  launch.index.sha256 = "a".repeat(64);
  await assert.rejects(verifyIdentity("generation", launch));
  assert.throws(() => pwaBundleId("generation", {}));
});
