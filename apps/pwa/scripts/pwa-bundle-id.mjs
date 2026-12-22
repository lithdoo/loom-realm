import { createHash } from "node:crypto";
import { bundlePrefix } from "../src/offline-format.mjs";

export function pwaBundleId(generation, indexHash) {
  if (!generation || !/^[a-f0-9]{64}$/.test(indexHash)) throw Error("Invalid PWA installation identity");
  return bundlePrefix + createHash("sha256").update(generation + "\0" + indexHash).digest("hex");
}
