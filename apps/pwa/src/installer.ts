import { discardIfIdle, indexHash, maintenance as INSTALLATION_LOCK, revoke, scope, type InstallationSource } from "./offline-store.js";
import { parseGameEntryV1 } from "@loomrealm/game-package";
import {
  PwaLauncherError,
  indexPwaExecutableStreamV1,
  validatePwaLogicalModule,
  parsePwaLaunchManifestV1,
} from "@loomrealm/game-launcher-pwa";
import { canonicalDatabasePath, contentLogicalSegment } from "@loomrealm/fsdb/names";
import { parseJsonText } from "@loomrealm/wire";
import { serializePwaPublicManifestV1 } from "./content-manifest.js";
import { openPackStore, verifyRange, type Pack, type WritePack } from "./pack-store.js";
import { digest, packSize, presentationResources } from "./offline-format.mjs";
import { TransportFailure } from "./offline-shell.js";
import {
  getInstallation,
  latestInstallation,
  listInstallations,
  publishInstallation,
  stageInstallation,
  getInstallationMetadata,
  type InstallationMetadata,
  readInstallationObject,
  discardInstallation,
  retireInstallation,
  type PwaInstallationRecord,
  type StoredContentIndexEntry,
  type StoredObjectRef,
} from "./installation-store.js";

const encoder = new TextEncoder();
const fatalDecoder = new TextDecoder("utf-8", { fatal: true });
import { MAX_CONTENT_ENTRIES, MAX_EXECUTABLE_MODULES, MAX_OBJECT_BYTES, MAX_INSTALLATION_BYTES } from "./installation-limits.mjs";

function mimeTokenCharacter(value: string): boolean {
  return /^[A-Za-z0-9!#$%&'*+.^_`|~-]$/.test(value);
}

function validatedMime(value: unknown): { readonly value: string; readonly essence: string } {
  if (typeof value !== "string" || value.length === 0 || value !== value.trim()) throw new TypeError("Invalid PWA content MIME");
  let cursor = 0;
  const token = (): string => {
    const start = cursor;
    while (cursor < value.length && mimeTokenCharacter(value[cursor]!)) cursor += 1;
    if (cursor === start) throw new TypeError("Invalid PWA content MIME");
    return value.slice(start, cursor);
  };
  const whitespace = () => { while (value[cursor] === " " || value[cursor] === "\t") cursor += 1; };
  const type = token();
  if (value[cursor] !== "/") throw new TypeError("Invalid PWA content MIME");
  cursor += 1;
  const subtype = token();
  const parameters = new Set<string>();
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

function validateStructuredContent(kind: "record" | "group" | "resource", bytes: Uint8Array): void {
  if (kind === "resource") return;
  let text: string;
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

function exact(value: unknown, fields: readonly string[], label: string): void {
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw new TypeError(`Invalid ${label}`);
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  const expected = [...fields].sort();
  if (keys.length !== expected.length || keys.some((key, index) => key !== expected[index])) throw new TypeError(`Invalid ${label}`);
}

function contentName(value: unknown): string {
  if (typeof value !== "string") throw new TypeError("Invalid installation segment");
  try { return contentLogicalSegment(value); }
  catch { throw new TypeError("Invalid installation segment"); }
}

export interface InstallationStorageResult {
  readonly estimate: StorageEstimate;
  readonly persistence: "granted" | "denied" | "unavailable";
}

async function checkQuota(requiredBytes: number) {
  const estimate = await navigator.storage.estimate();
  const available = estimate.quota === undefined ? undefined : estimate.quota - (estimate.usage ?? 0);
  if (available !== undefined && requiredBytes > available) throw new DOMException("Insufficient installation quota", "QuotaExceededError");
  return estimate;
}

export async function inspectInstallationStorage(requiredBytes = 0): Promise<InstallationStorageResult> {
  const estimate = await checkQuota(requiredBytes);
  let persistence: InstallationStorageResult["persistence"] = "unavailable";
  if (typeof navigator.storage.persist === "function") {
    persistence = await navigator.storage.persist() ? "granted" : "denied";
  }
  return Object.freeze({ estimate, persistence });
}

type ContentRef = Exclude<StoredContentIndexEntry, { kind: "manifest" }>;
type ExecutableRef = StoredObjectRef & { logicalModule: string };

export interface InstallationIndex {
  version: 2;
  gameEntryText: string;
  launchManifestText: string;
  presentation: unknown;
  packs: Pack[];
  content: ContentRef[];
  executables: ExecutableRef[];
}

function planInstallation(index: InstallationIndex) {
  exact(index, ["version", "gameEntryText", "launchManifestText", "content", "executables", "presentation", "packs"], "PWA index");
  const { gameEntryText, launchManifestText, content, executables, packs } = index;
  if (index.version !== 2 || typeof gameEntryText !== "string" || typeof launchManifestText !== "string" ||
      !Array.isArray(content) || content.length > MAX_CONTENT_ENTRIES ||
      !Array.isArray(executables) || !executables.length || executables.length > MAX_EXECUTABLE_MODULES ||
      !Array.isArray(packs) || packs.length > content.length + executables.length) throw Error("Invalid PWA index");
  const game = parseGameEntryV1(gameEntryText);
  const publicManifestText = serializePwaPublicManifestV1(game);
  const manifest = parsePwaLaunchManifestV1(launchManifestText);
  const gameKeys = new Set(game.subsystems.map(({ key }) => key));
  for (const { key } of game.subsystems) if (!manifest.subsystems.some((binding) => binding.key === key)) throw new PwaLauncherError("PLATFORM_BINDING_MISSING");
  for (const { key } of manifest.subsystems) if (!gameKeys.has(key)) throw new PwaLauncherError("PLATFORM_BINDING_UNDECLARED");

  const byHash = new Map<string, Pack & { refs: (ContentRef | ExecutableRef)[] }>();
  let packBytes = 0;
  for (const pack of packs) {
    exact(pack, ["hash", "size"], "PWA pack");
    if (typeof pack.hash !== "string" || !/^[a-f0-9]{64}$/.test(pack.hash) || byHash.has(pack.hash) ||
        !Number.isSafeInteger(pack.size) || pack.size < 0 || pack.size > MAX_OBJECT_BYTES) throw Error("Invalid PWA pack");
    byHash.set(pack.hash, { hash: pack.hash, size: pack.size, refs: [] });
    packBytes += pack.size;
  }
  const gameBytes = encoder.encode(publicManifestText);
  const manifestBytes = encoder.encode(launchManifestText);
  let total = gameBytes.length + manifestBytes.length;
  if (gameBytes.length > MAX_OBJECT_BYTES || manifestBytes.length > MAX_OBJECT_BYTES ||
      encoder.encode(gameEntryText).length > MAX_OBJECT_BYTES || packBytes > MAX_INSTALLATION_BYTES) throw Error("PWA installation exceeds deployment limit");
  if (total > MAX_INSTALLATION_BYTES) throw Error("PWA installation exceeds deployment limit");
  const fields = ["pack", "offset", "size", "contentVersion", "mime"];
  function account(ref: ContentRef | ExecutableRef) {
    const pack = byHash.get(ref.pack);
    if (!pack || !Number.isSafeInteger(ref.offset) || ref.offset < 0 || !Number.isSafeInteger(ref.size) ||
        ref.size < 0 || ref.offset + ref.size > pack.size || typeof ref.contentVersion !== "string" ||
        !/^sha256:[a-f0-9]{64}$/.test(ref.contentVersion) ||
        pack.size > packSize && (ref.offset !== 0 || ref.size !== pack.size)) throw Error("Invalid PWA object range");
    pack.refs.push(ref);
    total += ref.size;
    if (total > MAX_INSTALLATION_BYTES) throw Error("PWA installation exceeds deployment limit");
  }
  const identities = new Set<string>();
  const entries = content.map(entry => {
    exact(entry, [...fields, "kind", "databasePath", "namespace", "key"], "PWA content");
    if ((entry.kind !== "record" && entry.kind !== "group" && entry.kind !== "resource") ||
        typeof entry.databasePath !== "string" || typeof entry.key !== "string") throw Error("Invalid PWA content");
    const databasePath = canonicalDatabasePath(entry.databasePath);
    const namespace = contentName(entry.namespace);
    const key = entry.key.split("/").map(contentName).join("/");
    if (entry.kind !== "resource" && key.includes("/")) throw Error("Invalid PWA content key");
    const identity = [databasePath, entry.kind, namespace, key].join("\0");
    if (identities.has(identity)) throw Error("Duplicate PWA content identity");
    identities.add(identity);
    const mime = validatedMime(entry.mime);
    const expected = entry.kind === "record" ? "application/json" : entry.kind === "group" ? "application/x-ndjson" : undefined;
    if (expected && mime.essence !== expected) throw Error("Invalid PWA structured MIME");
    const ref = { ...entry, databasePath, namespace, key, mime: expected ? expected + "; charset=utf-8" : mime.value };
    account(ref);
    return ref;
  });
  presentationResources(index.presentation, entries);
  const modules = new Set<string>();
  for (const entry of executables) {
    exact(entry, [...fields, "logicalModule"], "PWA executable");
    const name = validatePwaLogicalModule(entry.logicalModule);
    if (modules.has(name) || (entry.mime !== "text/javascript" && entry.mime !== "application/javascript")) throw Error("Invalid PWA executable");
    modules.add(name);
    account(entry);
  }
  if (manifest.subsystems.some(binding => !modules.has(binding.module))) throw Error("Missing PWA subsystem executable");
  for (const pack of byHash.values()) {
    if (!pack.refs.length) throw Error("Unused PWA pack");
    const sorted = pack.refs.sort((a, b) => a.offset - b.offset || a.size - b.size);
    let end = 0;
    for (const ref of sorted) {
      if (ref.offset > end) throw Error("Gap in PWA pack");
      end = Math.max(end, ref.offset + ref.size);
    }
    if (end !== pack.size) throw Error("Trailing bytes in PWA pack");
  }
  return { byHash, packBytes, gameBytes, manifestBytes, publicManifestText, entries };
}

interface InstallOptions {
  signal: AbortSignal;
  write: WritePack;
  source?: InstallationSource;
  target?: Pick<import("./offline-store.js").Launch, "bundleId" | "packBytes" | "index">;
  checkCurrent?: () => Promise<void>;
}

export async function installIndex(index: InstallationIndex, options: InstallOptions) {
  const { signal, source, target } = options;
  signal.throwIfAborted();
  const plan = planInstallation(index);
  if (target && target.packBytes !== plan.packBytes) throw Error("PWA pack size mismatch");
  return navigator.locks.request(INSTALLATION_LOCK, { mode: "shared", signal }, async () => {
    await options.checkCurrent?.();
    const records = await listInstallations();
    const saved = target && records.find(r => r.state === "staging" && r.resume?.scope === scope && r.resume.bundleId === target.bundleId);
    const previous = source && latestInstallation(records, scope, source.appId);
    const installationId = saved?.installationId ?? crypto.randomUUID();
    const staging: InstallationMetadata = saved ?? {
      installationId, generation: crypto.randomUUID(), rootId: installationId, state: "staging",
      createdAt: Date.now(), persistence: (await inspectInstallationStorage()).persistence,
      ...(target && { resume: { scope, bundleId: target.bundleId } }),
    };
    if (!saved) await stageInstallation(staging);
    let hasProgress = !!saved;
    try {
      await new Promise<void>(resolve => setTimeout(resolve, 0));
      signal.throwIfAborted();
      const store = await openPackStore(staging.rootId, previous?.rootId, signal);
      const missing = saved ? await store.missingBytes(index.packs) : plan.packBytes;
      hasProgress = missing < plan.packBytes;
      await checkQuota(missing + plan.gameBytes.length + plan.manifestBytes.length + (target ? target.index.bytes + packSize : 0));
      const stats = { downloaded: 0, resumed: 0, copied: 0, completed: 0, total: index.packs.length };
      for (const pack of plan.byHash.values()) {
        // Another tab may have accepted a newer release during a slow transfer.
        if (stats.completed) await options.checkCurrent?.();
        const stored = await store.ensure(pack, options.write);
        for (const ref of pack.refs) {
          signal.throwIfAborted();
          const bytes = await verifyRange(stored, ref);
          if ("kind" in ref && ref.kind !== "resource") {
            validateStructuredContent(ref.kind, bytes ?? new Uint8Array(await stored.file.arrayBuffer()));
          }
        }
        stats[stored.origin] += pack.size;
        hasProgress = true;
        stats.completed++;
        performance.mark("pwa-pack-ready", { detail: stats });
        performance.clearMarks("pwa-pack-ready");
      }
      async function* sources() {
        for (const entry of index.executables) {
          signal.throwIfAborted();
          const bytes = await readInstallationObject(staging.rootId, entry);
          if ("sha256:" + await digest(bytes) !== entry.contentVersion) throw Error("Executable changed");
          yield { logicalModule: entry.logicalModule, contentVersion: entry.contentVersion, source: fatalDecoder.decode(bytes) };
        }
      }
      const graph = await indexPwaExecutableStreamV1(sources());
      const executableIndex = graph.map((entry, i) => ({ ...index.executables[i]!, ...entry }));
      async function manifest(bytes: Uint8Array<ArrayBuffer>): Promise<StoredObjectRef> {
        const hash = await digest(bytes);
        await store.ensure({ hash, size: bytes.length }, (_, writer) => writer.write(bytes));
        return { pack: hash, offset: 0, contentVersion: "sha256:" + hash, size: bytes.length, mime: "application/json; charset=utf-8" };
      }
      const gameEntry = await manifest(plan.gameBytes);
      const launchManifest = await manifest(plan.manifestBytes);
      const { resume: _, ...meta } = staging;
      const publication: PwaInstallationRecord = {
        ...meta, state: "complete", gameEntryText: plan.publicManifestText, launchManifestText: index.launchManifestText,
        gameEntry, launchManifest, contentIndex: [{ kind: "manifest", ...gameEntry }, ...plan.entries], executableIndex,
      };
      const complete = source ? { ...publication, sourceV2: { ...source, indexHash: await indexHash(publication) } } : publication;
      await options.checkCurrent?.();
      signal.throwIfAborted();
      await publishInstallation(complete);
      return complete;
    } catch (cause) {
      // Published roots are immutable. Only the writer of this staging row may roll it back.
      const resumable = signal.aborted || cause instanceof TransportFailure ||
        cause instanceof DOMException && (cause.name === "TimeoutError" || cause.name === "QuotaExceededError");
      if (target && hasProgress && resumable) throw cause;
      try {
        await discardInstallation(staging);
      } catch (cleanup) {
        throw new AggregateError([cause, cleanup], "Installation cleanup deferred");
      }
      throw cause;
    }
  });
}

export async function reusableFixture(installationId: string | null | undefined): Promise<PwaInstallationRecord | null> {
  if (typeof installationId !== "string" || installationId.length === 0) return null;
  const existing = await getInstallation(installationId);
  if (existing?.state === "complete" && !existing.sourceV2 &&
      existing.contentIndex.every(e => e.kind === "manifest" || typeof e.databasePath === "string")) return existing;
  return null;
}

export async function uninstallPwaInstallation(installationId: string): Promise<void> {
  return navigator.locks.request(INSTALLATION_LOCK, () => removePwaInstallation(installationId));
}

async function removePwaInstallation(installationId: string): Promise<void> {
  const record = await getInstallationMetadata(installationId);
  if (!record) return;
  const owner = record.sourceV2?.scope ?? record.resume?.scope;
  if (owner && owner !== scope) throw Error("Installation belongs to another product");
  if (record.sourceV2) await revoke(installationId);
  if (!await retireInstallation(record, record.state)) return;
  await discardIfIdle(record, () => discardInstallation({ ...record, state: "invalid" }));
}
