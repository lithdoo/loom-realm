import { createHash, randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { isIP } from "node:net";
import { finished } from "node:stream/promises";
import { stringifyJson, type JsonValue } from "@loomrealm/wire";
import {
  FsdbResolutionError,
  SourceUnavailableError,
  listFsdbEntries,
  openFsdb,
  openFsdbObject,
  type FsdbDatabase,
  type FsdbObjectIdentity,
} from "@loomrealm/fsdb";
import { canonicalDatabasePath, contentLogicalSegment } from "@loomrealm/fsdb/names";
import { type PreparedHostraGame } from "@loomrealm/game-launcher-hostra";
import {
  projectHostraPreparedInstallation,
  type HostraPreparedInstallation,
} from "@loomrealm/game-launcher-hostra/prepared-installation";
import type { DesktopRendererBootstrapEnvelope } from "./desktop-bootstrap.js";
import { createContentStage } from "./content-stage.js";

const CONTENT_READ_WINDOW = 64;
const SESSION_LEASE_MS = 60 * 60 * 1000;

export type DesktopContentPermission = "manifest" | "records" | "groups" | "resources";

interface ContentIndexEntry {
  readonly kind: "record" | "group" | "resource";
  readonly namespace: string;
  readonly key: string;
  readonly identity: FsdbObjectIdentity;
  inspect(signal: AbortSignal): Promise<ContentInspection>;
  readonly length: bigint;
  readonly mime: string;
}

interface ContentInspection {
  readonly contentVersion: string;
  readonly schemaValid: boolean;
}

export interface PreparedDesktopContentView {
  readonly installationId: string;
  readonly state: "open" | "closed";
  close(): Promise<void>;
}

interface PreparedDatabaseContent {
  readonly db: FsdbDatabase;
  readonly index: ReadonlyMap<string, ContentIndexEntry>;
}

interface PreparedDatabaseSlot {
  readonly open: Promise<FsdbDatabase>;
  readonly prepared: Promise<PreparedDatabaseContent>;
}

interface PreparedDesktopContentViewState {
  readonly installationId: string;
  readonly installationRoot: string;
  state: "open" | "closed";
  readonly manifestBytes: Uint8Array;
  readonly manifestVersion: string;
  readonly databases: Map<string, PreparedDatabaseSlot>;
  readonly ownedDatabases: Set<FsdbDatabase>;
  ensureSlot(databasePath: string): PreparedDatabaseSlot;
  close(): Promise<void>;
}

export interface DesktopContentGrant {
  readonly installationId: string;
  readonly token: string;
  readonly permissions: readonly DesktopContentPermission[];
  readonly expiresAtUnixMs: number;
}

export interface DesktopContentAccess {
  readonly origin: URL;
  readonly installationId: string;
  readonly token: string;
}

export interface DesktopContentServiceOptions {
  readonly view: PreparedDesktopContentView;
  readonly host?: string;
  readonly port?: number;
  readonly trustedShell?: {
    readonly entryScript: Uint8Array;
    readonly bootstrap: (signal: AbortSignal) => Promise<DesktopRendererBootstrapEnvelope>;
  };
}

export interface DesktopContentService {
  readonly server: Server;
  readonly origin: URL;
  readonly view: PreparedDesktopContentView;
  readonly shell: URL | null;
  createGrant(options: {
    readonly permissions: readonly DesktopContentPermission[];
    readonly expiresAtUnixMs: number;
  }): DesktopContentGrant;
  createSessionGrant(options: {
    readonly permissions: readonly DesktopContentPermission[];
    readonly lifetime: AbortSignal;
  }): DesktopContentGrant;
  revokeGrant(grant: DesktopContentGrant): void;
  access(grant: DesktopContentGrant): DesktopContentAccess;
  close(): Promise<void>;
}

interface TrustedShellRuntime {
  readonly entryScript: Uint8Array;
  readonly bootstrap: (signal: AbortSignal) => Promise<DesktopRendererBootstrapEnvelope>;
  readonly documentPath: string;
  readonly entryPath: string;
  readonly requests: Set<AbortController>;
}

function safeBootstrapJson(value: unknown): string {
  return stringifyJson(value as JsonValue).replace(/</gu, "\\u003c").replace(/\u2028/gu, "\\u2028").replace(/\u2029/gu, "\\u2029");
}

function serveTrustedShell(
  req: IncomingMessage,
  res: ServerResponse,
  shell: TrustedShellRuntime | undefined,
): boolean {
  if (shell === undefined) return false;
  // These are capabilities, so require the exact original request target.
  const pathname = req.url;
  if (pathname === shell.entryPath) {
    if (req.method !== "GET" && req.method !== "HEAD") { problem(res, "CONTENT_METHOD_NOT_ALLOWED", true); return true; }
    const body = Buffer.from(shell.entryScript);
    res.statusCode = 200;
    res.setHeader("Content-Type", "text/javascript; charset=utf-8");
    res.setHeader("Content-Length", body.byteLength);
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.end(req.method === "HEAD" ? undefined : body);
    return true;
  }
  if (pathname !== shell.documentPath) return false;
  if (req.method !== "GET") { problem(res, "CONTENT_METHOD_NOT_ALLOWED", "GET"); return true; }
  if (req.headers["sec-fetch-mode"] !== "navigate" || req.headers["sec-fetch-dest"] !== "document") {
    problem(res, "CONTENT_NOT_FOUND"); return true;
  }
  const controller = new AbortController();
  shell.requests.add(controller);
  const cancel = () => { if (!res.writableFinished) controller.abort(new Error("Desktop document request aborted")); };
  const stop = () => { if (!res.writableEnded) res.destroy(); };
  controller.signal.addEventListener("abort", stop, { once: true });
  req.once("aborted", cancel); res.once("close", cancel);
  void (async () => {
    const bootstrap = await shell.bootstrap(controller.signal);
    if (controller.signal.aborted) return;
    const body = Buffer.from(`<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'self' blob:; style-src 'self' blob: 'unsafe-inline'; img-src 'self' blob: data:; connect-src 'self' ws://127.0.0.1:*; object-src 'none'; base-uri 'none'; frame-src 'none'"><script id="__loomrealm_bootstrap" type="application/json">${safeBootstrapJson(bootstrap)}</script><script type="module" src="${shell.entryPath}"></script></head><body></body></html>`, "utf8");
    res.statusCode = 200;
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.setHeader("Content-Length", body.byteLength);
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.end(body);
    await finished(res, { cleanup: true });
  })().catch((cause) => {
    if (!controller.signal.aborted && !res.headersSent && !res.destroyed) problem(res, "CONTENT_UNAVAILABLE");
    controller.abort(cause);
  }).finally(() => {
    controller.signal.removeEventListener("abort", stop);
    shell.requests.delete(controller); req.off("aborted", cancel); res.off("close", cancel);
  });
  return true;
}

const views = new WeakMap<object, PreparedDesktopContentViewState>();

function asView(value: PreparedDesktopContentView): PreparedDesktopContentViewState {
  if ((typeof value !== "object" && typeof value !== "function") || value === null) {
    throw new TypeError("Invalid prepared Content view");
  }
  const state = views.get(value);
  if (!state) throw new TypeError("Invalid prepared Content view");
  return state;
}

function codePointCompare(a: string, b: string): number {
  const aa = [...a];
  const bb = [...b];
  for (let index = 0; index < Math.min(aa.length, bb.length); index++) {
    const difference = aa[index]!.codePointAt(0)! - bb[index]!.codePointAt(0)!;
    if (difference !== 0) return difference;
  }
  return aa.length - bb.length;
}

function canonicalJson(value: unknown): string {
  // Prepared input is immutable JSON. Traverse it without imposing the JS
  // call-stack depth on a product's initial payload.
  const stack: Array<string | { value: unknown }> = [{ value }];
  const parts: string[] = [];
  while (stack.length) {
    const task = stack.pop()!;
    if (typeof task === "string") { parts.push(task); continue; }
    const current = task.value;
    if (current === null || typeof current === "boolean" || typeof current === "number" || typeof current === "string") {
      parts.push(JSON.stringify(current));
      continue;
    }
    if (typeof current !== "object") throw new TypeError("Invalid public manifest");
    const array = Array.isArray(current);
    const keys = Object.keys(current);
    if (!array) keys.sort(codePointCompare);
    parts.push(array ? "[" : "{");
    stack.push(array ? "]" : "}");
    for (let index = keys.length - 1; index >= 0; index--) {
      const key = keys[index]!;
      const descriptor = Object.getOwnPropertyDescriptor(current, key);
      if (!descriptor || !("value" in descriptor)) throw new TypeError("Invalid public manifest");
      stack.push({ value: descriptor.value });
      if (!array) stack.push(JSON.stringify(key) + ":");
      if (index) stack.push(",");
    }
  }
  return parts.join("");
}

function publicManifest(installation: HostraPreparedInstallation): Uint8Array {
  const projection = {
    formatVersion: installation.formatVersion,
    initial: { subsystem: installation.initial.subsystemKey, input: installation.initial.input },
    subsystems: installation.subsystemKeys.map((key) => ({ key })),
  };
  return Buffer.from(canonicalJson(projection), "utf8");
}

function version(bytes: Uint8Array): string {
  return `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
}

async function inspectLease(db: FsdbDatabase, identity: FsdbObjectIdentity, kind: ContentIndexEntry["kind"], signal: AbortSignal): Promise<ContentInspection> {
  const lease = await openFsdbObject(db, identity, signal);
  if (!lease) throw new Error("Indexed FSDB entry disappeared");
  const { length } = lease.descriptor;
  const hash = createHash("sha256");
  // Bind schema validation to the exact bytes hashed into this view. A JSONL
  // group requires at most one unfinished record across chunks.
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let schemaValid = true;
  let pending = "";
  const validateRecord = (text: string) => {
    const value: unknown = JSON.parse(text);
    if (!value || typeof value !== "object" || Array.isArray(value)) schemaValid = false;
  };
  function validate(bytes?: Uint8Array) {
    if (!schemaValid || kind === "resource") return;
    try {
      const text = decoder.decode(bytes, { stream: bytes !== undefined });
      if (kind === "record") {
        pending += text;
        if (!bytes) validateRecord(pending);
        return;
      }
      const lines = text.split("\n");
      lines[0] = pending + lines[0];
      pending = lines.pop()!;
      if (bytes === undefined && pending) lines.push(pending);
      for (const line of lines) {
        if (line === "" && length === 1n) continue; // Empty group encoded as one LF.
        if (line.endsWith("\r")) { schemaValid = false; return; }
        validateRecord(line);
      }
    } catch { schemaValid = false; }
  }
  try {
    for await (const chunk of lease.stream.iterator({ destroyOnReturn: false })) {
      signal.throwIfAborted();
      hash.update(chunk as Uint8Array);
      validate(chunk as Uint8Array);
    }
    validate();
    return { contentVersion: `sha256:${hash.digest("hex")}`, schemaValid };
  } finally { await lease.close(); }
}

function indexKey(kind: string, namespace: string, key: string): string {
  return `${kind}\0${namespace}\0${key}`;
}

function buildDatabaseIndex(db: FsdbDatabase): ReadonlyMap<string, ContentIndexEntry> {
  const mutable = new Map<string, ContentIndexEntry>();
  for (const descriptor of listFsdbEntries(db)) {
    const fsdbKind = descriptor.identity.kind;
    const kind = fsdbKind === "group" ? "group" : fsdbKind === "resource" ? "resource" : "record";
    const namespace = `${fsdbKind}.${descriptor.identity.table}`;
    let inspected: ContentInspection | undefined;
    const entry: ContentIndexEntry = Object.freeze({
      kind,
      namespace,
      key: descriptor.identity.key,
      identity: descriptor.identity,
      async inspect(signal: AbortSignal) {
        // The FSDB index pins each source fingerprint. Bind a digest only for
        // requested entries, without sharing a caller's cancellation.
        if (inspected) return inspected;
        const result = await inspectLease(db, descriptor.identity, kind, signal);
        return inspected ??= result;
      },
      length: descriptor.length,
      mime: descriptor.contentType,
    });
    const lookup = indexKey(kind, namespace, entry.key);
    if (mutable.has(lookup)) throw new Error("Duplicate Content identity");
    mutable.set(lookup, entry);
  }
  return mutable;
}

export async function prepareDesktopContentView(
  prepared: PreparedHostraGame,
): Promise<PreparedDesktopContentView> {
  const installation = projectHostraPreparedInstallation(prepared);
  const manifestBytes = publicManifest(installation);
  const databases = new Map<string, PreparedDatabaseSlot>();
  const ownedDatabases = new Set<FsdbDatabase>();
  let closing: Promise<void> | undefined;
  const state: PreparedDesktopContentViewState = {
    installationId: randomBytes(24).toString("base64url"),
    installationRoot: installation.canonicalRoot,
    state: "open",
    manifestBytes,
    manifestVersion: version(manifestBytes),
    databases,
    ownedDatabases,
    ensureSlot(databasePath: string): PreparedDatabaseSlot {
      if (state.state !== "open") throw new Error("Content view is closed");
      const existing = databases.get(databasePath);
      if (existing) return existing;
      let slot!: PreparedDatabaseSlot;
      const open = openFsdb({ root: state.installationRoot, path: databasePath }).then((db) => {
        ownedDatabases.add(db);
        return db;
      }, (error: unknown) => {
        if (databases.get(databasePath) === slot) databases.delete(databasePath);
        throw error;
      });
      slot = {
        open,
        prepared: open.then((db) => ({ db, index: buildDatabaseIndex(db) })),
      };
      databases.set(databasePath, slot);
      return slot;
    },
    close() {
      state.state = "closed";
      closing ??= (async () => {
        await Promise.allSettled([...databases.values()].map((slot) => slot.prepared));
        await Promise.all([...ownedDatabases].map((db) => db.close()));
      })();
      return closing;
    },
  };
  const view: PreparedDesktopContentView = Object.freeze({
    get installationId() { return state.installationId; },
    get state() { return state.state; },
    close: () => state.close(),
  });
  views.set(view, state);
  return view;
}

function validPermission(value: unknown): value is DesktopContentPermission {
  return value === "manifest" || value === "records" || value === "groups" || value === "resources";
}

function contentSegment(raw: string): string {
  if (raw.length === 0) throw new TypeError("Invalid Content segment");
  let value: string;
  try { value = decodeURIComponent(raw); } catch { throw new TypeError("Invalid Content segment"); }
  try { return contentLogicalSegment(value); } catch { throw new TypeError("Invalid Content segment"); }
}

function databaseSegment(raw: string): string {
  if (raw.length === 0) throw new FsdbResolutionError("DATABASE_PATH_INVALID", "Invalid database path");
  let value: string;
  try { value = decodeURIComponent(raw); } catch { throw new TypeError("Invalid Content segment"); }
  if (/[\\/\0]|\p{Cc}|\p{Cs}/u.test(value)) throw new FsdbResolutionError("DATABASE_PATH_INVALID", "Invalid database path");
  return value;
}

type Route =
  | { readonly kind: "manifest"; readonly installationId: string; readonly permission: "manifest" }
  | { readonly kind: "record" | "group" | "resource"; readonly installationId: string; readonly databasePath: string; readonly namespace: string; readonly key: string; readonly permission: "records" | "groups" | "resources" };

function parseRoute(raw: string | undefined): Route | null {
  if (!raw || !raw.startsWith("/") || raw.startsWith("//") || raw.includes("#") || raw.includes("?")) throw new TypeError("Invalid Content target");
  const parts = raw.slice(1).split("/");
  if (parts[0] !== "_lr" || parts[1] !== "v1" || parts[2] !== "games") return null;
  if (parts.length < 5) throw new TypeError("Invalid Content target");
  const installationId = contentSegment(parts[3]!);
  if (parts[4] === "manifest" && parts.length === 5) return { kind: "manifest", installationId, permission: "manifest" };
  if (parts[4] !== "databases") throw new TypeError("Invalid Content target");
  const marker = parts.indexOf("$db", 5);
  if (marker < 0 || parts.indexOf("$db", marker + 1) !== -1) throw new TypeError("Invalid Content target");
  if (marker <= 5) throw new FsdbResolutionError("DATABASE_PATH_INVALID", "Invalid database path");
  let databasePath: string;
  try { databasePath = canonicalDatabasePath(parts.slice(5, marker).map(databaseSegment).join("/")); }
  catch (error) {
    if (error instanceof TypeError || error instanceof FsdbResolutionError) throw error;
    throw new FsdbResolutionError("DATABASE_PATH_INVALID", "Invalid database path");
  }
  const rest = parts.slice(marker + 1);
  const collection = rest[0];
  if (rest.length < 3 || (collection !== "records" && collection !== "groups" && collection !== "resources")) throw new TypeError("Invalid Content target");
  const namespace = contentSegment(rest[1]!);
  const keyParts = rest.slice(2).map(contentSegment);
  if (collection !== "resources" && keyParts.length !== 1) throw new TypeError("Invalid Content target");
  const kind = collection === "records" ? "record" : collection === "groups" ? "group" : "resource";
  return { kind, installationId, databasePath, namespace, key: keyParts.join("/"), permission: collection };
}

type ContentProblemCode =
  | "CONTENT_REQUEST_INVALID" | "CONTENT_AUTH_REQUIRED" | "CONTENT_PERMISSION_DENIED"
  | "INSTALLATION_NOT_FOUND" | "INSTALLATION_INCOMPLETE" | "CONTENT_NOT_FOUND"
  | "DATABASE_PATH_INVALID" | "DATABASE_PATH_AMBIGUOUS" | "DATABASE_INVALID" | "DATABASE_UNAVAILABLE"
  | "CONTENT_METHOD_NOT_ALLOWED" | "CONTENT_VERSION_MISMATCH"
  | "CONTENT_SCHEMA_INVALID" | "CONTENT_INTEGRITY_FAILED" | "RANGE_INVALID"
  | "CONTENT_UNAVAILABLE";

interface ContentProblemFact { readonly status: number; readonly title: string; }

const PROBLEMS: Readonly<Record<ContentProblemCode, ContentProblemFact>> = Object.freeze({
  CONTENT_REQUEST_INVALID: { status: 400, title: "Bad Request" },
  CONTENT_AUTH_REQUIRED: { status: 401, title: "Unauthorized" },
  CONTENT_PERMISSION_DENIED: { status: 403, title: "Forbidden" },
  INSTALLATION_NOT_FOUND: { status: 404, title: "Installation Not Found" },
  INSTALLATION_INCOMPLETE: { status: 409, title: "Installation Incomplete" },
  DATABASE_PATH_INVALID: { status: 400, title: "Invalid Database Path" },
  DATABASE_PATH_AMBIGUOUS: { status: 409, title: "Ambiguous Database Path" },
  DATABASE_INVALID: { status: 422, title: "Invalid Database" },
  DATABASE_UNAVAILABLE: { status: 503, title: "Database Unavailable" },
  CONTENT_NOT_FOUND: { status: 404, title: "Content Not Found" },
  CONTENT_METHOD_NOT_ALLOWED: { status: 405, title: "Method Not Allowed" },
  CONTENT_VERSION_MISMATCH: { status: 409, title: "Content Version Mismatch" },
  CONTENT_SCHEMA_INVALID: { status: 422, title: "Content Schema Invalid" },
  CONTENT_INTEGRITY_FAILED: { status: 422, title: "Content Integrity Failed" },
  RANGE_INVALID: { status: 416, title: "Range Not Satisfiable" },
  CONTENT_UNAVAILABLE: { status: 500, title: "Internal Server Error" },
});

function problem(res: ServerResponse, code: ContentProblemCode, allow: false | true | string = false): void {
  const fact = PROBLEMS[code];
  const body = Buffer.from(JSON.stringify({ type: `urn:loomrealm:content:${code.toLowerCase()}`, title: fact.title, status: fact.status, code }), "utf8");
  res.statusCode = fact.status;
  res.setHeader("Content-Type", "application/problem+json");
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("Content-Length", body.length);
  if (allow) res.setHeader("Allow", allow === true ? "GET, HEAD" : allow);
  res.end(body);
}

function databaseProblem(error: unknown): ContentProblemCode {
  if (error instanceof FsdbResolutionError) {
    if (error.code === "DATABASE_NOT_FOUND") return "CONTENT_NOT_FOUND";
    if (error.code === "DATABASE_PATH_INVALID") return "DATABASE_PATH_INVALID";
    if (error.code === "DATABASE_PATH_AMBIGUOUS") return "DATABASE_PATH_AMBIGUOUS";
    if (error.code === "DATABASE_INVALID") return "DATABASE_INVALID";
    return "DATABASE_UNAVAILABLE";
  }
  if (error instanceof SourceUnavailableError) return "DATABASE_UNAVAILABLE";
  return "CONTENT_UNAVAILABLE";
}

function bearer(req: IncomingMessage): string | null {
  const authorization = req.headers.authorization;
  if (typeof authorization !== "string") return null;
  const match = /^Bearer ([A-Za-z0-9_-]+)$/.exec(authorization);
  return match?.[1] ?? null;
}

function notModified(req: IncomingMessage, contentVersion: string): boolean {
  const value = req.headers["if-none-match"];
  if (value === undefined) return false;
  return value.split(",").some((candidate) => candidate.trim() === "*" || candidate.trim() === `"${contentVersion}"`);
}

function successHeaders(res: ServerResponse, mime: string, contentVersion: string, length: bigint | number): void {
  res.setHeader("Content-Type", mime);
  res.setHeader("Content-Length", length.toString());
  res.setHeader("X-Loom-Content-Version", contentVersion);
  res.setHeader("ETag", `"${contentVersion}"`);
  // The path contains an installation ID, not a grant. Always re-authorize
  // network reads across documents, even when the ETag is unchanged.
  res.setHeader("Cache-Control", "private, no-cache");
}

async function listen(server: Server, port: number, host: string): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const onError = (error: Error) => { server.off("listening", onListening); reject(error); };
    const onListening = () => { server.off("error", onError); resolve(); };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(port, host);
  });
}

export async function createDesktopContentService(options: DesktopContentServiceOptions): Promise<DesktopContentService> {
  if (options === null || typeof options !== "object") throw new TypeError("Invalid Content service options");
  const publicView = options.view;
  const view = asView(publicView);
  if (view.state !== "open") throw new TypeError("Content view is closed");
  const host = options.host ?? "127.0.0.1";
  if (host !== "127.0.0.1" && host !== "::1" && host !== "localhost") throw new TypeError("Content service must use loopback");
  const port = options.port ?? 0;
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new TypeError("Invalid Content service port");
  const trustedShellOptions = options.trustedShell;
  if (trustedShellOptions !== undefined && (trustedShellOptions === null || typeof trustedShellOptions !== "object" || !(trustedShellOptions.entryScript instanceof Uint8Array) || typeof trustedShellOptions.bootstrap !== "function")) {
    throw new TypeError("Invalid trusted Desktop shell");
  }
  const trustedShell: TrustedShellRuntime | undefined = trustedShellOptions === undefined ? undefined : {
    entryScript: trustedShellOptions.entryScript,
    bootstrap: trustedShellOptions.bootstrap,
    documentPath: `/_lr/window/${randomBytes(32).toString("base64url")}`,
    entryPath: `/_lr/static/${randomBytes(24).toString("base64url")}/renderer.js`,
    requests: new Set(),
  };
  const grants = new Map<string, { grant: DesktopContentGrant; requests: Set<AbortController>; revoke(): void }>();
  const pending = new Set<Promise<void>>();
  const waiting = new Set<() => void>();
  let closing: Promise<void> | undefined;
  let active = 0;

  function releaseRead(): void {
    // Hand this slot to the oldest live waiter before admitting new work.
    const next = waiting.values().next().value;
    if (next) next();
    else active--;
  }

  async function acquireRead(signal: AbortSignal): Promise<void> {
    signal.throwIfAborted();
    if (active < CONTENT_READ_WINDOW) {
      active++;
      return;
    }
    await new Promise<void>((resolve, reject) => {
      const ready = () => {
        waiting.delete(ready);
        signal.removeEventListener("abort", cancel);
        resolve();
      };
      const cancel = () => {
        waiting.delete(ready);
        reject(signal.reason);
      };
      waiting.add(ready);
      signal.addEventListener("abort", cancel, { once: true });
    });
  }

  function issue(permissions: readonly DesktopContentPermission[], expires: number, lifetime?: AbortSignal): DesktopContentGrant {
    if (closing || view.state !== "open" || !Array.isArray(permissions) || !permissions.length ||
        permissions.some((permission) => !validPermission(permission)) || !Number.isSafeInteger(expires) || expires <= 0) {
      throw new TypeError("Invalid Content grant");
    }
    const requests = new Set<AbortController>();
    const token = randomBytes(32).toString("base64url");
    const grant = Object.freeze({
      installationId: view.installationId,
      token,
      permissions: Object.freeze([...new Set(permissions)]),
      get expiresAtUnixMs() {
        // Only the host-owned live session can renew. Sleeping past a lease
        // requires no timer or new credential in the Runner or document.
        if (lifetime && !lifetime.aborted && grants.has(token) && view.state === "open") {
          expires = Math.max(expires, Date.now() + SESSION_LEASE_MS);
        }
        return expires;
      },
    });
    const revoke = () => {
      grants.delete(token);
      lifetime?.removeEventListener("abort", revoke);
      for (const request of requests) request.abort();
    };
    lifetime?.addEventListener("abort", revoke, { once: true });
    grants.set(token, { grant, requests, revoke });
    return grant;
  }

  const server = createServer((req, res) => {
    req.resume();
    if (closing) return res.destroy();
    if (serveTrustedShell(req, res, trustedShell)) return;
    const operation = (async () => {
      if (req.method !== "GET" && req.method !== "HEAD") return problem(res, "CONTENT_METHOD_NOT_ALLOWED", true);
      let route: Route | null;
      try { route = parseRoute(req.url); } catch (error) {
        return problem(res, error instanceof FsdbResolutionError ? databaseProblem(error) : "CONTENT_REQUEST_INVALID");
      }
      if (!route) return problem(res, "CONTENT_NOT_FOUND");
      const token = bearer(req);
      const binding = token ? grants.get(token) : undefined;
      if (!binding || binding.grant.expiresAtUnixMs <= Date.now()) return problem(res, "CONTENT_AUTH_REQUIRED");
      const { grant } = binding;
      if (route.installationId !== view.installationId || grant.installationId !== route.installationId) return problem(res, "INSTALLATION_NOT_FOUND");
      if (!grant.permissions.includes(route.permission)) return problem(res, "CONTENT_PERMISSION_DENIED");
      const controller = new AbortController();
      const cancel = () => controller.abort();
      req.once("aborted", cancel);
      res.once("close", cancel);
      binding.requests.add(controller);
      let admitted = false;
      try {
        await acquireRead(controller.signal);
        admitted = true;
        controller.signal.throwIfAborted();
        if (grant.expiresAtUnixMs <= Date.now()) return problem(res, "CONTENT_AUTH_REQUIRED");
        if (view.state !== "open") return problem(res, "INSTALLATION_INCOMPLETE");
        if (route.kind === "manifest") {
          successHeaders(res, "application/json; charset=utf-8", view.manifestVersion, view.manifestBytes.byteLength);
          if (notModified(req, view.manifestVersion)) { res.statusCode = 304; return res.end(); }
          res.statusCode = 200;
          return res.end(req.method === "HEAD" ? undefined : view.manifestBytes);
        }
        let prepared;
        try { prepared = await view.ensureSlot(route.databasePath).prepared; }
        catch (error) { return problem(res, databaseProblem(error)); }
        if (prepared.db.state !== "open") return problem(res, "DATABASE_UNAVAILABLE");
        const entry = prepared.index.get(indexKey(route.kind, route.namespace, route.key));
        if (!entry) return problem(res, "CONTENT_NOT_FOUND");
        controller.signal.throwIfAborted();
        let inspection;
        try { inspection = await entry.inspect(controller.signal); }
        catch (error) {
          controller.signal.throwIfAborted();
          return problem(res, databaseProblem(error));
        }
        const { contentVersion, schemaValid } = inspection;
        controller.signal.throwIfAborted();
        let lease;
        try { lease = await openFsdbObject(prepared.db, entry.identity, controller.signal); }
        catch (error) {
          controller.signal.throwIfAborted();
          return problem(res, databaseProblem(error));
        }
        if (!lease) return problem(res, prepared.db.state === "open" ? "CONTENT_NOT_FOUND" : "DATABASE_UNAVAILABLE");
        let stage: Awaited<ReturnType<typeof createContentStage>> | undefined;
        try {
          controller.signal.throwIfAborted();
          const unchanged = notModified(req, contentVersion);
          if (req.method !== "HEAD" && !unchanged) stage = await createContentStage(entry.length);
          const hash = createHash("sha256");
          let length = 0n;
          for await (const chunk of lease.stream.iterator({ destroyOnReturn: false })) {
            controller.signal.throwIfAborted();
            const bytes = chunk as Uint8Array;
            length += BigInt(bytes.length);
            if (length > entry.length) return problem(res, "CONTENT_INTEGRITY_FAILED");
            hash.update(bytes);
            if (stage) await stage.write(bytes);
          }
          const actual = `sha256:${hash.digest("hex")}`;
          if (actual !== contentVersion || length !== entry.length) return problem(res, "CONTENT_INTEGRITY_FAILED");
          if (!schemaValid) return problem(res, "CONTENT_SCHEMA_INVALID");
          // Release the source lease before waiting on an arbitrarily slow
          // HTTP reader. Only the verified stage is needed for delivery.
          await lease.close();
          controller.signal.throwIfAborted();
          if (grant.expiresAtUnixMs <= Date.now()) return problem(res, "CONTENT_AUTH_REQUIRED");
          successHeaders(res, entry.mime, contentVersion, length);
          res.statusCode = unchanged ? 304 : 200;
          if (stage) await stage.send(res, controller.signal);
          else res.end();
        } finally {
          try { await lease.close(); } finally { await stage?.close(); }
        }
      } finally {
        if (admitted) releaseRead();
        req.off("aborted", cancel);
        res.off("close", cancel);
        binding.requests.delete(controller);
        if (controller.signal.aborted && !res.writableEnded) res.destroy();
      }
    })().catch(() => {
      if (res.destroyed) return;
      if (!res.headersSent) problem(res, "CONTENT_UNAVAILABLE");
      else res.destroy();
    });
    const completed = operation.then(() => { pending.delete(completed); });
    pending.add(completed);
  });
  await listen(server, port, host);
  const address = server.address();
  if (!address || typeof address === "string") {
    server.close();
    throw new Error("Unsupported Content service address");
  }
  const origin = new URL(`http://${isIP(address.address) === 6 ? `[${address.address}]` : address.address}:${address.port}`);
  const service: DesktopContentService = Object.freeze({
    server,
    origin,
    view: publicView,
    shell: trustedShell === undefined ? null : new URL(trustedShell.documentPath, origin),
    createGrant(grantOptions: { readonly permissions: readonly DesktopContentPermission[]; readonly expiresAtUnixMs: number }): DesktopContentGrant {
      return issue(grantOptions.permissions, grantOptions.expiresAtUnixMs);
    },
    createSessionGrant(options: { readonly permissions: readonly DesktopContentPermission[]; readonly lifetime: AbortSignal }) {
      if (!(options.lifetime instanceof AbortSignal) || options.lifetime.aborted) throw new TypeError("Invalid Content lifetime");
      return issue(options.permissions, Date.now() + SESSION_LEASE_MS, options.lifetime);
    },
    access(grant: DesktopContentGrant): DesktopContentAccess {
      if (!grant || grants.get(grant.token)?.grant !== grant) throw new TypeError("Unknown Content grant");
      return Object.freeze({ origin: new URL(origin), installationId: grant.installationId, token: grant.token });
    },
    revokeGrant(grant: DesktopContentGrant): void {
      const binding = grants.get(grant?.token);
      if (binding && binding.grant === grant) binding.revoke();
    },
    close() {
      closing ??= (async () => {
        for (const binding of grants.values()) binding.revoke();
        if (trustedShell !== undefined) for (const request of trustedShell.requests) request.abort(new Error("Desktop Content service closed"));
        const stopped = new Promise<void>((resolve, reject) => {
          server.close((error) => {
            if (error && (error as NodeJS.ErrnoException).code !== "ERR_SERVER_NOT_RUNNING") reject(error);
            else resolve();
          });
          // Also retire sockets with an incomplete HTTP request. They have
          // no grant/controller yet and would otherwise delay shutdown.
          server.closeAllConnections();
        });
        try { await stopped; }
        finally {
          await Promise.allSettled(pending);
          await view.close();
        }
      })();
      return closing;
    },
  });
  return service;
}
