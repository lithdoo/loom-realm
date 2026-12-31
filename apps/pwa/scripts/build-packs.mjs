import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { indexPath, indexLimit, packPath, packSize, wire } from "../src/offline-format.mjs";

const hash = bytes => createHash("sha256").update(bytes).digest("hex");

// Keep logical publication order independent of stable physical placement.
export async function buildPacks(root, payload) {
  await mkdir(join(root, "packs"), { recursive: true });
  const packs = new Map();
  const content = [], executables = [];
  let bytes = 0, chunks = [], refs = [];
  async function flush() {
    if (!refs.length) return;
    const data = Buffer.concat(chunks, bytes);
    const pack = hash(data);
    if (!packs.has(pack)) {
      await writeFile(join(root, packPath(pack)), data);
      packs.set(pack, { hash: pack, size: bytes });
    }
    for (const ref of refs) ref.pack = pack;
    bytes = 0;
    refs = [];
    chunks = [];
  }
  async function append(fields, data) {
    if (bytes + data.length > packSize) await flush();
    const ref = { ...fields, pack: "", offset: bytes, size: data.length, contentVersion: "sha256:" + hash(data) };
    refs.push(ref);
    chunks.push(data);
    bytes += data.length;
    return ref;
  }
  const entries = payload.content.map((e, i) => ({
    e, i, group: JSON.stringify([e.databasePath, e.kind, e.namespace]),
  }));
  const compare = (a, b) => a < b ? -1 : a > b ? 1 : 0;
  entries.sort((a, b) => compare(a.group, b.group) || compare(a.e.key, b.e.key));
  let previous;
  for (const { e, i, group } of entries) {
    if (group !== previous) await flush();
    previous = group;
    const { databasePath, kind, namespace, key, mime } = e;
    content[i] = await append({ databasePath, kind, namespace, key, mime }, Buffer.from(e.body, "base64"));
  }
  await flush();
  for (const { logicalModule, mime, source } of payload.executables) {
    executables.push(await append({ logicalModule, mime }, Buffer.from(source)));
  }
  await flush();
  const { gameEntryText, launchManifestText, presentation } = payload;
  const data = Buffer.from(wire({ version: 2, gameEntryText, launchManifestText, presentation,
    packs: [...packs.values()], content, executables }));
  if (data.length > indexLimit) throw Error("PWA index too large");
  await writeFile(join(root, indexPath), data);
  return { index: { path: indexPath, mime: "application/json", bytes: data.length, sha256: hash(data) },
    packBytes: [...packs.values()].reduce((sum, p) => sum + p.size, 0) };
}
