import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdtemp, mkdir, rm, truncate, writeFile } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { prepareHostraGame } from "@loomrealm/game-launcher-hostra";
import { createBoundContentClient } from "@loomrealm/subsystem/host";
import { createDesktopContentService, prepareDesktopContentView } from "../dist/index.js";

const runnerPolicy = Object.freeze({ helloDeadlineMs: 5_000, frameDeadlineMs: 5_000, terminalCleanupDeadlineMs: 1_000, terminationGraceMs: 100 });

async function fixture(resourceBytes = Buffer.from([0, 255, 1, 2]), { rootMarker = "[FSDB]", structMarker = "[struct]" } = {}) {
  const parent = await mkdtemp(join(tmpdir(), "desktop-content-"));
  const installationRoot = join(parent, "game");
  const subsystems = join(installationRoot, "subsystems");
  const fsdbRoot = join(installationRoot, `${rootMarker}内容`);
  const struct = join(fsdbRoot, `${structMarker}角色`);
  const extend = join(fsdbRoot, "[extend]角色");
  const group = join(fsdbRoot, "[group]队伍");
  const mapStruct = join(fsdbRoot, "[struct]地图");
  const tileGroup = join(fsdbRoot, "[group]Tile");
  const backGroup = join(fsdbRoot, "[group]Back");
  const objGroup = join(fsdbRoot, "[group]Obj");
  const portalGroup = join(fsdbRoot, "[group]Portal");
  const footholdGroup = join(fsdbRoot, "[group]Foothold");
  const resource = join(fsdbRoot, "[resource]图像");
  await Promise.all([
    mkdir(subsystems, { recursive: true }),
    mkdir(struct, { recursive: true }), mkdir(extend, { recursive: true }),
    mkdir(group, { recursive: true }), mkdir(join(resource, "ui", "icons"), { recursive: true }),
    mkdir(mapStruct, { recursive: true }), mkdir(tileGroup, { recursive: true }),
    mkdir(backGroup, { recursive: true }), mkdir(objGroup, { recursive: true }),
    mkdir(portalGroup, { recursive: true }), mkdir(footholdGroup, { recursive: true }),
  ]);
  await Promise.all([
    writeFile(join(installationRoot, "game.json"), JSON.stringify({
      subsystems: [{ key: "world" }], formatVersion: 1,
      initial: { input: { z: 1, a: 2 }, subsystem: "world" },
    }, null, 2)),
    writeFile(join(installationRoot, "launch.hostra.json"), JSON.stringify({ formatVersion: 1, subsystems: [{ key: "world", module: "subsystems/world.mjs" }] })),
    writeFile(join(subsystems, "world.mjs"), "export default () => ({ frame() {} });"),
    writeFile(join(struct, ".info.meta"), '{"type":"object"}'),
    writeFile(join(struct, "hero.json"), '{"name":"Hero"}'),
    writeFile(join(extend, ".info.meta"), '{"type":"object"}'),
    writeFile(join(extend, ".extend.meta"), '{"field":"hero","struct":"角色"}\n'),
    writeFile(join(extend, "hero.json"), '{"hp":10}'),
    writeFile(join(group, ".info.meta"), '{"type":"object"}'),
    writeFile(join(group, ".desc.meta"), "队伍"),
    writeFile(join(group, "party.jsonl"), '{"hero":"hero"}\n'),
    writeFile(join(mapStruct, ".info.meta"), '{"type":"object"}'),
    writeFile(join(mapStruct, "100000000.json"), '{"name":"家","tilesetId":1}'),
    writeFile(join(tileGroup, ".info.meta"), '{"type":"object"}'),
    writeFile(join(tileGroup, ".desc.meta"), "Tile"),
    writeFile(join(tileGroup, "100000000.jsonl"), '{"x":1,"y":1,"tile":14}\n{"x":2,"y":1,"tile":15}\n'),
    writeFile(join(backGroup, ".info.meta"), '{"type":"object"}'),
    writeFile(join(backGroup, ".desc.meta"), "Back"),
    writeFile(join(backGroup, "100000000.jsonl"), '{"x":1,"y":0,"back":7}\n'),
    writeFile(join(objGroup, ".info.meta"), '{"type":"object"}'),
    writeFile(join(objGroup, ".desc.meta"), "Obj"),
    writeFile(join(objGroup, "100000000.jsonl"), '\n'),
    writeFile(join(portalGroup, ".info.meta"), '{"type":"object"}'),
    writeFile(join(portalGroup, ".desc.meta"), "Portal"),
    writeFile(join(portalGroup, "100000000.jsonl"), '{"x":3,"y":8,"target":"100000001"}\n'),
    writeFile(join(footholdGroup, ".info.meta"), '{"type":"object"}'),
    writeFile(join(footholdGroup, ".desc.meta"), "Foothold"),
    writeFile(join(footholdGroup, "100000000.jsonl"), '{"x":0,"y":8}\n{"x":1,"y":8}\n'),
    writeFile(join(resource, ".desc.meta"), "图像"),
    writeFile(join(resource, "ui", "icons", "potion.png"), resourceBytes),
  ]);
  const prepared = await prepareHostraGame({ source: { installationRoot }, runnerPolicy });
  return { parent, installationRoot, fsdbRoot, struct, resource, resourceBytes, prepared, async cleanup() { await rm(parent, { recursive: true, force: true }); } };
}

function hash(bytes) {
  return `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
}

function pathFor(access, suffix) {
  const routed = suffix === "/manifest" ? suffix : `/databases/${encodeURIComponent("内容")}/$db${suffix}`;
  return new URL(`/_lr/v1/games/${encodeURIComponent(access.installationId)}${routed}`, access.origin);
}

function request(access, suffix, init = {}) {
  return fetch(pathFor(access, suffix), {
    ...init,
    headers: { Authorization: `Bearer ${access.token}`, ...init.headers },
  });
}

function shellRequest(url, { method = "GET", headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const req = httpRequest(url, { method, headers }, (res) => {
      const chunks = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.once("end", () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString("utf8") }));
    });
    req.once("error", reject);
    req.end();
  });
}

async function assertProblem(response, status, code) {
  assert.equal(response.status, status);
  assert.equal(response.headers.get("content-type"), "application/problem+json");
  assert.deepEqual(await response.json(), {
    type: `urn:loomrealm:content:${code.toLowerCase()}`,
    title: {
      CONTENT_AUTH_REQUIRED: "Unauthorized",
      CONTENT_PERMISSION_DENIED: "Forbidden",
      CONTENT_REQUEST_INVALID: "Bad Request",
      CONTENT_NOT_FOUND: "Content Not Found",
      INSTALLATION_NOT_FOUND: "Installation Not Found",
      CONTENT_METHOD_NOT_ALLOWED: "Method Not Allowed",
      INSTALLATION_INCOMPLETE: "Installation Incomplete",
      DATABASE_UNAVAILABLE: "Database Unavailable",
      DATABASE_PATH_INVALID: "Invalid Database Path",
      DATABASE_INVALID: "Invalid Database",
      DATABASE_PATH_AMBIGUOUS: "Ambiguous Database Path",
      CONTENT_SCHEMA_INVALID: "Content Schema Invalid",
    }[code],
    status,
    code,
  });
}

test("prepared content discovery accepts mixed-case FSDB and table markers", async (t) => {
  const f = await fixture(undefined, { rootMarker: "[fSdB]", structMarker: "[STRUCT]" });
  t.after(() => f.cleanup());
  const view = await prepareDesktopContentView(f.prepared);
  const service = await createDesktopContentService({ view }); t.after(() => service.close());
  const access = service.access(service.createGrant({
    permissions: ["records"], expiresAtUnixMs: Date.now() + 60_000,
  }));
  const record = await request(access, "/records/struct.%E8%A7%92%E8%89%B2/hero");
  assert.equal(record.status, 200);
  assert.deepEqual(await record.json(), { name: "Hero" });
});

test("prepared view serves deterministic manifest and the complete logical FSDB projection", async (t) => {
  const f = await fixture(); t.after(() => f.cleanup());
  await writeFile(join(f.installationRoot, "game.json"), JSON.stringify({
    formatVersion: 1,
    initial: { subsystem: "changed-after-prepare", input: null },
    subsystems: [{ key: "changed-after-prepare" }],
  }));
  const view = await prepareDesktopContentView(f.prepared);
  assert.deepEqual(Object.keys(view).sort(), ["close", "installationId", "state"]);
  assert.equal("db" in view, false);
  assert.equal("index" in view, false);
  const service = await createDesktopContentService({ view }); t.after(() => service.close());
  const grant = service.createGrant({
    permissions: ["manifest", "records", "groups", "resources"],
    expiresAtUnixMs: Date.now() + 60_000,
  });
  const access = service.access(grant);

  const manifest = await request(access, "/manifest");
  assert.equal(manifest.status, 200);
  const manifestBytes = Buffer.from(await manifest.arrayBuffer());
  assert.equal(manifestBytes.toString(), '{"formatVersion":1,"initial":{"input":{"a":2,"z":1},"subsystem":"world"},"subsystems":[{"key":"world"}]}');
  assert.equal(manifest.headers.get("x-loom-content-version"), hash(manifestBytes));
  assert.equal(manifest.headers.get("etag"), `"${hash(manifestBytes)}"`);

  const struct = await request(access, "/records/struct.%E8%A7%92%E8%89%B2/hero");
  assert.deepEqual(await struct.json(), { name: "Hero" });
  const extend = await request(access, "/records/extend.%E8%A7%92%E8%89%B2/hero");
  assert.deepEqual(await extend.json(), { hp: 10 });
  const group = await request(access, "/groups/group.%E9%98%9F%E4%BC%8D/party");
  assert.equal(await group.text(), '{"hero":"hero"}\n');
  assert.match(group.headers.get("content-type"), /^application\/x-ndjson/);
  const resource = await request(access, "/resources/resource.%E5%9B%BE%E5%83%8F/ui/icons/potion");
  assert.deepEqual(Buffer.from(await resource.arrayBuffer()), f.resourceBytes);
  assert.equal(resource.headers.get("content-type"), "image/png");
  assert.equal(resource.headers.get("x-loom-content-version"), hash(f.resourceBytes));
});

test("deep prepared input preserves canonical manifest bytes without recursive serialization", async (t) => {
  const f = await fixture(); t.after(() => f.cleanup());
  const nested = "[".repeat(12_000) + '{"a":1,"z":2}' + "]".repeat(12_000);
  const expected = '{"formatVersion":1,"initial":{"input":' + nested + ',"subsystem":"world"},"subsystems":[{"key":"world"}]}';
  await writeFile(join(f.installationRoot, "game.json"), expected);
  const prepared = await prepareHostraGame({ source: { installationRoot: f.installationRoot }, runnerPolicy });
  const service = await createDesktopContentService({ view: await prepareDesktopContentView(prepared) });
  t.after(() => service.close());
  const access = service.access(service.createGrant({ permissions: ["manifest"], expiresAtUnixMs: Date.now() + 60_000 }));
  assert.ok((await (await request(access, "/manifest")).text()) === expected);
});

test("bound Subsystem ContentClient reads records, groups, and resources from the real service", async (t) => {
  const f = await fixture(); t.after(() => f.cleanup());
  const view = await prepareDesktopContentView(f.prepared);
  const service = await createDesktopContentService({ view }); t.after(() => service.close());
  const grant = service.createGrant({
    permissions: ["records", "groups", "resources"],
    expiresAtUnixMs: Date.now() + 60_000,
  });
  const access = service.access(grant);
  const lifetime = new AbortController(); t.after(() => lifetime.abort());
  const content = createBoundContentClient({ origin: access.origin, installationId: access.installationId, token: access.token }, lifetime.signal);

  const hero = await content.record("内容", "struct.角色", "hero");
  assert.deepEqual(hero.value, { name: "Hero" });

  const party = await content.group("内容", "group.队伍", "party");
  const groupBytes = Buffer.from('{"hero":"hero"}\n', "utf8");
  assert.deepEqual(party.rows, [{ hero: "hero" }]);
  assert.equal(party.contentVersion, hash(groupBytes));

  const map = await content.record("内容", "struct.地图", "100000000");
  assert.deepEqual(map.value, { name: "家", tilesetId: 1 });
  const tileBytes = Buffer.from('{"x":1,"y":1,"tile":14}\n{"x":2,"y":1,"tile":15}\n', "utf8");
  const tiles = await content.group("内容", "group.Tile", "100000000");
  assert.deepEqual(tiles.rows, [{ x: 1, y: 1, tile: 14 }, { x: 2, y: 1, tile: 15 }]);
  assert.equal(tiles.contentVersion, hash(tileBytes));
  assert.deepEqual((await content.group("内容", "group.Back", "100000000")).rows, [{ x: 1, y: 0, back: 7 }]);
  assert.deepEqual((await content.group("内容", "group.Obj", "100000000")).rows, []);
  assert.deepEqual((await content.group("内容", "group.Portal", "100000000")).rows, [{ x: 3, y: 8, target: "100000001" }]);
  assert.deepEqual((await content.group("内容", "group.Foothold", "100000000")).rows.length, 2);

  const potion = await content.resource("内容", "resource.图像", "ui/icons/potion");
  assert.deepEqual([...potion.bytes], [...f.resourceBytes]);
  assert.equal(potion.mime, "image/png");

  await assert.rejects(content.group("内容", "group.队伍", "missing"), (error) => error.code === "CONTENT_NOT_FOUND");
  const denied = service.access(service.createGrant({ permissions: ["records"], expiresAtUnixMs: Date.now() + 60_000 }));
  const deniedLifetime = new AbortController(); t.after(() => deniedLifetime.abort());
  const deniedClient = createBoundContentClient({ origin: denied.origin, installationId: denied.installationId, token: denied.token }, deniedLifetime.signal);
  await assert.rejects(deniedClient.group("内容", "group.队伍", "party"), (error) => error.code === "CONTENT_UNAVAILABLE");

  lifetime.abort();
  await assert.rejects(content.group("内容", "group.队伍", "party"), (error) => error.code === "CONTENT_CANCELLED");
});

test("trusted shell mints a document lifetime only for a real GET navigation", async (t) => {
  const f = await fixture(); t.after(() => f.cleanup());
  const view = await prepareDesktopContentView(f.prepared);
  let bootstrapCount = 0;
  const service = await createDesktopContentService({
    view,
    trustedShell: {
      entryScript: Buffer.from("export {};"),
      async bootstrap() {
        bootstrapCount += 1;
        return {
          channel: "loomrealm.desktop.renderer-bootstrap/1",
          rendererControlToken: "control-token",
          rendererIdentity: "renderer-identity",
          controlEndpoint: "ws://127.0.0.1:1",
          dataSettlementEndpoint: "ws://127.0.0.1:2",
          content: { origin: service.origin.href, installationId: view.installationId, token: "content-token" },
          presentation: {},
        };
      },
    },
  });
  t.after(() => service.close());
  const navigationHeaders = { "Sec-Fetch-Mode": "navigate", "Sec-Fetch-Dest": "document" };

  const head = await shellRequest(service.shell, { method: "HEAD", headers: navigationHeaders });
  assert.equal(head.status, 405);
  assert.equal(head.headers.allow, "GET");
  assert.equal(bootstrapCount, 0);

  const nonNavigation = await fetch(service.shell);
  assert.equal(nonNavigation.status, 404);
  assert.equal(bootstrapCount, 0);
  const query = await shellRequest(new URL("?a=b", service.shell), { headers: navigationHeaders });
  assert.equal(query.status, 400);
  assert.equal(bootstrapCount, 0);

  const get = await shellRequest(service.shell, { headers: navigationHeaders });
  assert.equal(get.status, 200);
  assert.match(get.body, /loomrealm\.desktop\.renderer-bootstrap\/1/u);
  assert.equal(bootstrapCount, 1);
});

test("invalid bootstrap output aborts its document and leaves the listener usable", async (t) => {
  const f = await fixture(); t.after(() => f.cleanup());
  const signals = [];
  const service = await createDesktopContentService({
    view: await prepareDesktopContentView(f.prepared),
    trustedShell: {
      entryScript: new Uint8Array(),
      bootstrap(signal) {
        signals.push(signal);
        if (signals.length === 1) throw new Error("injected startup error");
        return { cannotSerialize: 1n };
      },
    },
  });
  t.after(() => service.close());
  for (let i = 0; i < 2; i++) {
    const result = await shellRequest(service.shell, { headers: { "sec-fetch-mode": "navigate", "sec-fetch-dest": "document" } });
    assert.equal(result.status, 500);
    assert.equal(signals[i].aborted, true);
  }
});

test("service shutdown also retires partial HTTP requests and an externally closed listener", { timeout: 5000 }, async (t) => {
  const f = await fixture(); t.after(() => f.cleanup());
  for (const external of [false, true]) {
    const service = await createDesktopContentService({ view: await prepareDesktopContentView(f.prepared) });
    t.after(() => service.close());
    if (external) await new Promise((resolve) => service.server.close(resolve));
    else {
      const socket = connect(Number(service.origin.port), "127.0.0.1");
      t.after(() => socket.destroy());
      await new Promise((resolve, reject) => {
        socket.once("error", reject);
        socket.once("connect", () => socket.write("GET / HTTP/1.1\r\nHost: localhost\r\n", resolve));
      });
    }
    await service.close();
    assert.equal(service.view.state, "closed");
  }
});

test("closing the service aborts pending navigation and releases its HTTP connection", { timeout: 5000 }, async (t) => {
  const f = await fixture(); t.after(() => f.cleanup());
  let started;
  const connected = new Promise((resolve) => { started = resolve; });
  const service = await createDesktopContentService({
    view: await prepareDesktopContentView(f.prepared),
    trustedShell: {
      entryScript: new Uint8Array(),
      bootstrap(signal) {
        started();
        return new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
      },
    },
  });
  t.after(() => service.close());
  const navigation = assert.rejects(shellRequest(service.shell, {
    headers: { "sec-fetch-mode": "navigate", "sec-fetch-dest": "document" },
  }));
  await connected;
  await service.close();
  await navigation;
  assert.equal(service.view.state, "closed");
});

test("authorization, route validation, method, HEAD, cache, and confidentiality semantics are closed", async (t) => {
  const f = await fixture(); t.after(() => f.cleanup());
  const view = await prepareDesktopContentView(f.prepared);
  const service = await createDesktopContentService({ view }); t.after(() => service.close());
  const grant = service.createGrant({ permissions: ["records"], expiresAtUnixMs: Date.now() + 60_000 });
  const access = service.access(grant);
  await assertProblem(await fetch(pathFor(access, "/records/struct.%E8%A7%92%E8%89%B2/hero")), 401, "CONTENT_AUTH_REQUIRED");
  await assertProblem(await request(access, "/resources/resource.%E5%9B%BE%E5%83%8F/ui/icons/potion"), 403, "CONTENT_PERMISSION_DENIED");
  await assertProblem(await request(access, "/records/struct.%E8%A7%92%E8%89%B2/%2e%2e"), 400, "CONTENT_REQUEST_INVALID");
  await assertProblem(await request(access, "/records/struct.%E8%A7%92%E8%89%B2/missing"), 404, "CONTENT_NOT_FOUND");
  const wrongInstallation = new URL(pathFor(access, "/manifest"));
  wrongInstallation.pathname = wrongInstallation.pathname.replace(access.installationId, "unknown-installation");
  await assertProblem(await fetch(wrongInstallation, { headers: { Authorization: `Bearer ${access.token}` } }), 404, "INSTALLATION_NOT_FOUND");
  const method = await request(access, "/records/struct.%E8%A7%92%E8%89%B2/hero", { method: "POST" });
  const methodBody = method.clone();
  await assertProblem(methodBody, 405, "CONTENT_METHOD_NOT_ALLOWED");
  assert.equal(method.headers.get("allow"), "GET, HEAD");

  const first = await request(access, "/records/struct.%E8%A7%92%E8%89%B2/hero");
  const etag = first.headers.get("etag");
  const head = await request(access, "/records/struct.%E8%A7%92%E8%89%B2/hero", { method: "HEAD" });
  assert.equal(head.status, 200); assert.equal(await head.text(), ""); assert.equal(head.headers.get("etag"), etag);
  const cached = await request(access, "/records/struct.%E8%A7%92%E8%89%B2/hero", { headers: { "If-None-Match": etag } });
  assert.equal(cached.status, 304); assert.equal(await cached.text(), "");

  const expired = service.access(service.createGrant({ permissions: ["manifest"], expiresAtUnixMs: 1 }));
  await assertProblem(await request(expired, "/manifest"), 401, "CONTENT_AUTH_REQUIRED");
  const error = await request(access, "/records/struct.%E8%A7%92%E8%89%B2/missing");
  const problem = await error.text();
  assert.equal(error.headers.get("content-type"), "application/problem+json");
  assert.equal(problem.includes(access.token), false);
  assert.equal(problem.includes(f.parent), false);
});

test("verified delivery crosses 64 MiB and cancellation does not poison the view", async (t) => {
  const f = await fixture(); t.after(() => f.cleanup());
  const size = 64 * 1024 * 1024 + 1;
  await truncate(join(f.resource, "ui", "icons", "potion.png"), size);
  const service = await createDesktopContentService({ view: await prepareDesktopContentView(f.prepared) });
  t.after(() => service.close());
  const access = service.access(service.createGrant({ permissions: ["resources"], expiresAtUnixMs: Date.now() + 60_000 }));
  const route = "/resources/resource.%E5%9B%BE%E5%83%8F/ui/icons/potion";
  const partial = await request(access, route);
  assert.equal(partial.status, 200);
  await partial.body.cancel();
  const response = await request(access, route);
  assert.equal(response.status, 200);
  assert.equal(Number(response.headers.get("content-length")), size);
  const checksum = createHash("sha256");
  let length = 0;
  for await (const chunk of response.body) { checksum.update(chunk); length += chunk.length; }
  assert.equal(length, size);
  assert.equal(response.headers.get("x-loom-content-version"), "sha256:" + checksum.digest("hex"));
});

test("session leases survive sleep, remain scoped and cannot revive retired tokens", async (t) => {
  const f = await fixture(); t.after(() => f.cleanup());
  const service = await createDesktopContentService({ view: await prepareDesktopContentView(f.prepared) });
  t.after(() => service.close());
  const owner = new AbortController();
  const live = service.createSessionGrant({ permissions: ["manifest"], lifetime: owner.signal });
  const old = service.createSessionGrant({ permissions: ["manifest"], lifetime: owner.signal });
  const activeAccess = service.access(live);
  const retiredAccess = service.access(old);
  service.revokeGrant(old);
  const now = Date.now();
  t.mock.method(Date, "now", () => now + 48 * 60 * 60 * 1000);
  assert.equal((await request(activeAccess, "/manifest")).status, 200);
  assert.ok(live.expiresAtUnixMs > Date.now());
  await assertProblem(await request(activeAccess, "/records/struct.%E8%A7%92%E8%89%B2/hero"), 403, "CONTENT_PERMISSION_DENIED");
  await assertProblem(await request(retiredAccess, "/manifest"), 401, "CONTENT_AUTH_REQUIRED");
  owner.abort();
  await assertProblem(await request(activeAccess, "/manifest"), 401, "CONTENT_AUTH_REQUIRED");
  assert.throws(() => service.access(live));
  assert.throws(() => service.createSessionGrant({ permissions: ["manifest"], lifetime: owner.signal }));
});

test("group schema is validated across UTF-8 chunk boundaries and before HEAD", async (t) => {
  const f = await fixture(); t.after(() => f.cleanup());
  const group = join(f.fsdbRoot, "[group]Tile");
  const line = JSON.stringify({ value: "a".repeat(65524) + "每" });
  await writeFile(join(group, "large.jsonl"), line + "\n" + line + "\n");
  await writeFile(join(group, "bad.jsonl"), line + "\n\n" + line);
  const service = await createDesktopContentService({ view: await prepareDesktopContentView(f.prepared) });
  t.after(() => service.close());
  const access = service.access(service.createGrant({ permissions: ["groups"], expiresAtUnixMs: Date.now() + 60_000 }));
  assert.equal(await (await request(access, "/groups/group.Tile/large")).text(), line + "\n" + line + "\n");
  assert.equal((await request(access, "/groups/group.Tile/bad", { method: "HEAD" })).status, 422);
  await assertProblem(await request(access, "/groups/group.Tile/bad"), 422, "CONTENT_SCHEMA_INVALID");
});

test("source drift maps to bounded Content failures", async (t) => {
  const drift = await fixture(); t.after(() => drift.cleanup());
  const driftView = await prepareDesktopContentView(drift.prepared);
  const service = await createDesktopContentService({ view: driftView }); t.after(() => service.close());
  const access = service.access(service.createGrant({ permissions: ["records"], expiresAtUnixMs: Date.now() + 60_000 }));
  const original = await request(access, "/records/struct.%E8%A7%92%E8%89%B2/hero");
  assert.equal(original.status, 200);
  await original.arrayBuffer();
  await writeFile(join(drift.struct, "hero.json"), '{"changed":true}');
  await assertProblem(await request(access, "/records/struct.%E8%A7%92%E8%89%B2/hero"), 503, "DATABASE_UNAVAILABLE");
  await assertProblem(await request(access, "/records/struct.%E8%A7%92%E8%89%B2/hero"), 503, "DATABASE_UNAVAILABLE");
});

test("concurrent authorized reads wait for resources and return complete bodies", async (t) => {
  const f = await fixture(); t.after(() => f.cleanup());
  const view = await prepareDesktopContentView(f.prepared);
  const service = await createDesktopContentService({ view }); t.after(() => service.close());
  const access = service.access(service.createGrant({ permissions: ["resources"], expiresAtUnixMs: Date.now() + 60_000 }));
  const suffix = "/resources/resource.%E5%9B%BE%E5%83%8F/ui/icons/potion";
  await Promise.all(Array.from({ length: 70 }, async () => {
    const response = await request(access, suffix);
    assert.equal(response.status, 200);
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), f.resourceBytes);
  }));
});

// Dispatch in one turn to fill the read window deterministically. Actual TCP
// clients can reorder requests or limit simultaneous connections themselves.
function dispatch(service, access, suffix = "/manifest") {
  const req = Object.assign(new EventEmitter(), {
    method: "GET", url: pathFor(access, suffix).pathname, resume() {},
    headers: { authorization: "Bearer " + access.token },
  });
  const completed = new Promise((resolve) => {
    const res = Object.assign(new EventEmitter(), {
      setHeader() {},
      destroy() { this.destroyed = true; resolve("cancelled"); },
      end() { this.writableEnded = true; resolve(this.statusCode); },
    });
    service.server.emit("request", req, res);
  });
  return { completed, cancel: () => req.emit("aborted") };
}

test("waiting Content reads preserve FIFO, drop cancellations and recheck expiry", { timeout: 5000 }, async (t) => {
  const f = await fixture(); t.after(() => f.cleanup());
  const service = await createDesktopContentService({ view: await prepareDesktopContentView(f.prepared) });
  t.after(() => service.close());
  const now = Date.now();
  const grant = (expiresAtUnixMs = now + 60_000) => service.createGrant({ permissions: ["manifest", "records"], expiresAtUnixMs });
  const active = service.access(grant());
  const revoked = grant();
  const order = [];
  const readers = Array.from({ length: 64 }, () =>
    dispatch(service, active, "/records/struct.%E8%A7%92%E8%89%B2/hero").completed.then((status) => {
      assert.equal(status, 200);
      order.push("record");
    }));
  const first = dispatch(service, active);
  const dropped = dispatch(service, active);
  const stale = dispatch(service, service.access(revoked));
  const expires = dispatch(service, service.access(grant(now + 1000)));
  const last = dispatch(service, active);
  t.mock.method(Date, "now", () => now + 2000);
  dropped.cancel();
  service.revokeGrant(revoked);
  const results = await Promise.all([first, dropped, stale, expires, last].map(({ completed }, index) =>
    completed.then((status) => { if (status !== "cancelled") order.push(index); return status; })));
  await Promise.all(readers);
  assert.deepEqual(results, [200, "cancelled", "cancelled", 401, 200]);
  assert.equal(order[0], "record");
  assert.deepEqual(order.filter((value) => typeof value === "number"), [0, 3, 4]);
});

test("closing Content releases both readers and pending waiters", { timeout: 5000 }, async (t) => {
  const f = await fixture(); t.after(() => f.cleanup());
  const service = await createDesktopContentService({ view: await prepareDesktopContentView(f.prepared) });
  t.after(() => service.close());
  const access = service.access(service.createSessionGrant({ permissions: ["manifest"], lifetime: new AbortController().signal }));
  const requests = Array.from({ length: 70 }, () => dispatch(service, access).completed);
  await service.close();
  assert.ok((await Promise.all(requests)).every((status) => status === "cancelled"));
  assert.equal(service.view.state, "closed");
});

test("a fixed grant expiring during verification cannot receive the verified body", async (t) => {
  const f = await fixture(); t.after(() => f.cleanup());
  const service = await createDesktopContentService({ view: await prepareDesktopContentView(f.prepared) });
  t.after(() => service.close());
  const now = Date.now();
  const access = service.access(service.createGrant({ permissions: ["records"], expiresAtUnixMs: now + 60_000 }));
  const read = dispatch(service, access, "/records/struct.%E8%A7%92%E8%89%B2/hero");
  await Promise.resolve(); // past admission, still waiting for the FSDB open
  t.mock.method(Date, "now", () => now + 60_001);
  assert.equal(await read.completed, 401);
});
