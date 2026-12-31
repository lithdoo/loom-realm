import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { lstat, mkdir, open, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { addBytes, indexPath, packPath, packSize, pagePath, wire, presentationResources } from "../src/offline-format.mjs";

const hash = bytes => createHash("sha256").update(bytes).digest("hex");
const jsonFile = (path, bytes, sha256) => ({ path, mime: "application/json", bytes, sha256 });

export async function writePages(root, items) {
  const directory = await lstat(join(root, "indexes"));
  if (!directory.isDirectory() || directory.isSymbolicLink()) throw Error("Invalid PWA index directory");
  const pages = [];
  let lines = [], size = 0;
  async function flush() {
    if (!lines.length) return;
    const bytes = Buffer.from("[" + lines.join(",") + "]\n");
    const sha = hash(bytes);
    const path = pagePath(sha);
    const file = join(root, path);
    try { await writeFile(file, bytes, { flag: "wx" }); }
    catch (error) {
      if (error.code !== "EEXIST") throw error;
      const info = await lstat(file);
      if (!info.isFile() || info.size !== bytes.length || !(await readFile(file)).equals(bytes)) {
        throw Error("Invalid existing PWA index page");
      }
    }
    pages.push(jsonFile(path, bytes.length, sha));
    lines = [];
    size = 0;
  }
  for (const item of items) {
    const text = JSON.stringify(item);
    const bytes = Buffer.byteLength(text) + 1;
    if (size + bytes > 256 * 1024) await flush();
    lines.push(text);
    size += bytes;
  }
  await flush();
  return pages;
}

function* textPages(text) {
  for (let i = 0; i < text.length; i += 65536) yield text.slice(i, i + 65536);
}

export async function writeIndex(root, { gameEntryText, launchManifestText, presentation, packs, content, executables }) {
  await mkdir(join(root, "indexes"), { recursive: true });
  const directory = { version: 3 };
  for (const [key, rows] of Object.entries({ gameEntryText: textPages(gameEntryText),
    launchManifestText: textPages(launchManifestText), scripts: presentation.scripts, styles: presentation.styles,
    packs, content, executables })) directory[key] = await writePages(root, rows);
  const data = Buffer.from(wire(directory));
  await writeFile(join(root, indexPath), data);
  return jsonFile(indexPath, data.length, hash(data));
}

async function* chunks(entry, executable) {
  if (entry.file !== undefined) yield* createReadStream(entry.file);
  else if (entry.stream !== undefined) {
    const stream = typeof entry.stream === "function" ? entry.stream() : entry.stream;
    for await (const chunk of stream) {
      if (!(chunk instanceof Uint8Array)) throw new TypeError("Expected a stream of bytes");
      yield chunk;
    }
  } else if (executable) yield Buffer.from(entry.source);
  else if (entry.body instanceof Uint8Array) yield entry.body;
  else yield Buffer.from(entry.body, "base64");
}

// Only pack-sized byte buffers are retained. Larger objects are hashed and
// spooled directly to disk. The same digest is used for the singleton pack.
export async function buildPacks(root, payload, validator) {
  await mkdir(join(root, "packs"), { recursive: true });
  const packs = new Map(), content = [], executables = [];
  let packBytes = 0, logicalBytes = addBytes(Buffer.byteLength(payload.gameEntryText), Buffer.byteLength(payload.launchManifestText));
  let largestObjectBytes = 0, group, pending = [], used = 0;
  const buffer = Buffer.allocUnsafe(packSize);
  // Reuse one scratch buffer even for streams yielding tiny, mutable views.
  const scratch = Buffer.allocUnsafe(packSize);
  function remember(digest, size) {
    if (packs.has(digest)) return false;
    packBytes = addBytes(packBytes, size);
    packs.set(digest, { hash: digest, size });
    return true;
  }
  async function flush() {
    if (!pending.length) return;
    const data = buffer.subarray(0, used);
    const digest = hash(data);
    if (remember(digest, used)) await writeFile(join(root, packPath(digest)), data);
    for (const ref of pending) ref.pack = digest;
    pending = [];
    used = 0;
  }
  async function append(entry, fields, executable) {
    const sum = createHash("sha256");
    const temp = join(root, "packs", randomUUID() + ".tmp");
    let size = 0, file;
    try {
      for await (const chunk of chunks(entry, executable)) {
        if (!chunk.length) continue;
        size = addBytes(size, chunk.byteLength);
        sum.update(chunk);
        if (size > packSize && !file) {
          await flush();
          file = await open(temp, "wx");
          const buffered = size - chunk.byteLength;
          if (buffered) await file.writeFile(scratch.subarray(0, buffered));
        }
        if (file) await file.writeFile(chunk);
        else scratch.set(chunk, size - chunk.byteLength);
      }
      if (executable && !size) throw Error("Empty executable");
      logicalBytes = addBytes(logicalBytes, size);
      largestObjectBytes = Math.max(largestObjectBytes, size);
      const digest = sum.digest("hex");
      const ref = { ...fields, pack: digest, offset: 0, size, contentVersion: "sha256:" + digest };
      if (file) {
        await file.close();
        if (remember(digest, size)) await rename(temp, join(root, packPath(digest)));
        else await rm(temp);
      } else {
        if (used + size > packSize) await flush();
        ref.offset = used;
        used += scratch.copy(buffer, used, 0, size);
        pending.push(ref);
      }
      return ref;
    } catch (cause) {
      if (file) await file.close().catch(() => {});
      throw cause;
    }
  }
  for await (const e of payload.content) {
    validator.content(e, content.length);
    const { databasePath, kind, namespace, key, mime } = e;
    const next = JSON.stringify([databasePath, kind, namespace]);
    if (next !== group) await flush();
    group = next;
    content.push(await append(e, { databasePath, kind, namespace, key, mime }, false));
  }
  await flush();
  for await (const e of payload.executables) {
    validator.executable(e, executables.length);
    const { logicalModule, mime } = e;
    executables.push(await append(e, { logicalModule, mime }, true));
  }
  validator.finish();
  await flush();
  presentationResources(payload.presentation, content);
  const index = await writeIndex(root, { ...payload, packs: packs.values(), content, executables });
  return { index, packBytes, statistics: { logicalBytes, packBytes, largestObjectBytes,
    packCount: packs.size, contentCount: content.length, executableCount: executables.length } };
}
