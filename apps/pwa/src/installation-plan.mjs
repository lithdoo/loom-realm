// Build verification and the browser must agree on launchability before any Pack is installed.
import { parseGameEntryV1 } from "@loomrealm/game-package";
import {
  PwaLauncherError,
  validatePwaLogicalModule,
  parsePwaLaunchManifestV1,
} from "@loomrealm/game-launcher-pwa";
import { canonicalDatabasePath, contentLogicalSegment } from "@loomrealm/fsdb/names";
import { JsonStreamReader, parseJsonText } from "@loomrealm/wire";
import { addBytes, packSize, presentationResources } from "./offline-format.mjs";

const encoder = new TextEncoder();
const fatalDecoder = new TextDecoder("utf-8", { fatal: true });

function mimeTokenCharacter(value) {
  return /^[A-Za-z0-9!#$%&'*+.^_`|~-]$/.test(value);
}

export function validatedMime(value) {
  if (typeof value !== "string" || value.length === 0 || value !== value.trim()) throw new TypeError("Invalid PWA content MIME");
  let cursor = 0;
  const token = () => {
    const start = cursor;
    while (cursor < value.length && mimeTokenCharacter(value[cursor])) cursor += 1;
    if (cursor === start) throw new TypeError("Invalid PWA content MIME");
    return value.slice(start, cursor);
  };
  const whitespace = () => { while (value[cursor] === " " || value[cursor] === "\t") cursor += 1; };
  const type = token();
  if (value[cursor] !== "/") throw new TypeError("Invalid PWA content MIME");
  cursor += 1;
  const subtype = token();
  const parameters = new Set();
  while (cursor < value.length) {
    whitespace();
    if (cursor === value.length) break;
    if (value[cursor] !== ";") throw new TypeError("Invalid PWA content MIME");
    cursor += 1;
    whitespace();
    const name = token().toLowerCase();
    if (parameters.has(name)) throw new TypeError("Invalid PWA content MIME");
    parameters.add(name);
    whitespace();
    if (value[cursor] !== "=") throw new TypeError("Invalid PWA content MIME");
    cursor += 1;
    whitespace();
    if (value[cursor] === "\"") {
      cursor += 1;
      let closed = false;
      while (cursor < value.length) {
        const code = value.charCodeAt(cursor);
        if (value[cursor] === "\"") { cursor += 1; closed = true; break; }
        if (value[cursor] === "\\") {
          cursor += 1;
          if (cursor === value.length) throw new TypeError("Invalid PWA content MIME");
          const escaped = value.charCodeAt(cursor);
          if (!(escaped === 0x09 || (escaped >= 0x20 && escaped <= 0x7e) || (escaped >= 0x80 && escaped <= 0xff))) throw new TypeError("Invalid PWA content MIME");
          cursor += 1;
          continue;
        }
        if (!(code === 0x09 || code === 0x20 || code === 0x21 || (code >= 0x23 && code <= 0x5b) || (code >= 0x5d && code <= 0x7e) || (code >= 0x80 && code <= 0xff))) throw new TypeError("Invalid PWA content MIME");
        cursor += 1;
      }
      if (!closed) throw new TypeError("Invalid PWA content MIME");
    } else {
      token();
    }
  }
  return Object.freeze({ value, essence: `${type.toLowerCase()}/${subtype.toLowerCase()}` });
}

// Parse arbitrarily split UTF-8 and JSON Lines from either OPFS or Node.
/** @param {AbortSignal} [signal] */
export async function validateStructuredStream(kind, stream, signal = undefined) {
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let parser = new JsonStreamReader();
  let pending = false;
  function consume(text) {
    if (kind === "record") { parser.push(text); return; }
    let pos = 0;
    for (;;) {
      const end = text.indexOf("\n", pos);
      if (end === -1) break;
      parser.push(text.slice(pos, end));
      parser.finish();
      parser = new JsonStreamReader();
      pending = false;
      pos = end + 1;
    }
    if (pos < text.length) { parser.push(text.slice(pos)); pending = true; }
  }
  for await (const chunk of stream) {
    signal?.throwIfAborted();
    consume(decoder.decode(chunk, { stream: true }));
  }
  consume(decoder.decode());
  if (kind === "record" || pending) parser.finish();
}

export function validateStructuredContent(kind, bytes) {
  if (kind === "resource") return;
  let text;
  try { text = fatalDecoder.decode(bytes); }
  catch (cause) { throw new TypeError(`Invalid PWA ${kind} UTF-8`, { cause }); }
  if (kind === "record") {
    try { parseJsonText(text); }
    catch (cause) { throw new TypeError("Invalid PWA record JSON", { cause }); }
    return;
  }
  try {
    for (let pos = 0; pos < text.length;) {
      const end = text.indexOf("\n", pos);
      const raw = text.slice(pos, end === -1 ? text.length : end);
      pos = end === -1 ? text.length : end + 1;
      const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
      if (line.length === 0) throw new TypeError("Empty JSON Lines item");
      parseJsonText(line);
    }
  } catch (cause) {
    throw new TypeError("Invalid PWA group JSON Lines", { cause });
  }
}

function exact(value, fields, label) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw new TypeError(`Invalid ${label}`);
  const record = value;
  const keys = Object.keys(record).sort();
  const expected = [...fields].sort();
  if (keys.length !== expected.length || keys.some((key, index) => key !== expected[index])) throw new TypeError(`Invalid ${label}`);
}

function contentName(value) {
  if (typeof value !== "string") throw new TypeError("Invalid installation segment");
  try { return contentLogicalSegment(value); }
  catch { throw new TypeError("Invalid installation segment"); }
}

export function validateManifests(gameEntryText, launchManifestText) {
  const game = parseGameEntryV1(gameEntryText);
  const manifest = parsePwaLaunchManifestV1(launchManifestText);
  const gameKeys = new Set(game.subsystems.map(({ key }) => key));
  const bindings = new Set(manifest.subsystems.map(({ key }) => key));
  for (const key of gameKeys) if (!bindings.has(key)) throw new PwaLauncherError("PLATFORM_BINDING_MISSING");
  for (const { key } of manifest.subsystems) if (!gameKeys.has(key)) throw new PwaLauncherError("PLATFORM_BINDING_UNDECLARED");
  return { game, manifest };
}

/** @param {import("./installer.js").InstallationIndex} index */
export function planInstallation(index) {
  exact(index, ["version", "gameEntryText", "launchManifestText", "content", "executables", "presentation", "packs"], "PWA index");
  const { gameEntryText, launchManifestText, content, executables, packs } = index;
  if (index.version !== 3 || typeof gameEntryText !== "string" || typeof launchManifestText !== "string" ||
      !Array.isArray(content) ||
      !Array.isArray(executables) || !executables.length ||
      !Array.isArray(packs) || packs.length > content.length + executables.length) throw TypeError("Invalid PWA index");
  const { game, manifest } = validateManifests(gameEntryText, launchManifestText);
  /** @type {Map<string, {hash: string, size: number, refs: Array<typeof content[number] | typeof executables[number]>}>} */
  const byHash = new Map();
  let packBytes = 0;
  for (const pack of packs) {
    exact(pack, ["hash", "size"], "PWA pack");
    if (typeof pack.hash !== "string" || !/^[a-f0-9]{64}$/.test(pack.hash) || byHash.has(pack.hash) ||
        !Number.isSafeInteger(pack.size) || pack.size < 0) throw TypeError("Invalid PWA pack");
    byHash.set(pack.hash, { hash: pack.hash, size: pack.size, refs: [] });
    packBytes = addBytes(packBytes, pack.size);
  }
  let total = addBytes(encoder.encode(gameEntryText).length, encoder.encode(launchManifestText).length);
  const fields = ["pack", "offset", "size", "contentVersion", "mime"];
  function account(ref) {
    const pack = byHash.get(ref.pack);
    if (!pack || !Number.isSafeInteger(ref.offset) || ref.offset < 0 || !Number.isSafeInteger(ref.size) ||
        ref.size < 0 || addBytes(ref.offset, ref.size) > pack.size || typeof ref.contentVersion !== "string" ||
        !/^sha256:[a-f0-9]{64}$/.test(ref.contentVersion) ||
        pack.size > packSize && (ref.offset !== 0 || ref.size !== pack.size)) throw TypeError("Invalid PWA object range");
    pack.refs.push(ref);
    total = addBytes(total, ref.size);
  }
  const identities = new Set();
  const entries = content.map(entry => {
    exact(entry, [...fields, "kind", "databasePath", "namespace", "key"], "PWA content");
    if ((entry.kind !== "record" && entry.kind !== "group" && entry.kind !== "resource") ||
        typeof entry.databasePath !== "string" || typeof entry.key !== "string") throw TypeError("Invalid PWA content");
    const databasePath = canonicalDatabasePath(entry.databasePath);
    const namespace = contentName(entry.namespace);
    const key = entry.key.split("/").map(contentName).join("/");
    if (entry.kind !== "resource" && key.includes("/")) throw TypeError("Invalid PWA content key");
    const identity = [databasePath, entry.kind, namespace, key].join("\0");
    if (identities.has(identity)) throw TypeError("Duplicate PWA content identity");
    identities.add(identity);
    const mime = validatedMime(entry.mime);
    const expected = entry.kind === "record" ? "application/json" : entry.kind === "group" ? "application/x-ndjson" : undefined;
    if (expected && mime.essence !== expected) throw TypeError("Invalid PWA structured MIME");
    const ref = { ...entry, databasePath, namespace, key, mime: expected ? expected + "; charset=utf-8" : mime.value };
    account(ref);
    return ref;
  });
  presentationResources(index.presentation, entries);
  const modules = new Set();
  for (const entry of executables) {
    exact(entry, [...fields, "logicalModule"], "PWA executable");
    const name = validatePwaLogicalModule(entry.logicalModule);
    if (!entry.size || modules.has(name) || (entry.mime !== "text/javascript" && entry.mime !== "application/javascript")) throw TypeError("Invalid PWA executable");
    modules.add(name);
    account(entry);
  }
  if (manifest.subsystems.some(binding => !modules.has(binding.module))) throw TypeError("Missing PWA subsystem executable");
  for (const pack of byHash.values()) {
    if (!pack.refs.length) throw TypeError("Unused PWA pack");
    const sorted = pack.refs.sort((a, b) => a.offset - b.offset || a.size - b.size);
    let end = 0;
    for (const ref of sorted) {
      if (ref.offset > end) throw TypeError("Gap in PWA pack");
      end = Math.max(end, ref.offset + ref.size);
    }
    if (end !== pack.size) throw TypeError("Trailing bytes in PWA pack");
  }
  return { byHash, logicalBytes: total, packBytes, game, entries };
}
