import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { WebSocketServer } from "ws";
import { startDesktopProduct } from "../dist/product-composition.js";

async function frameworkInstallation(t) {
  const root = await mkdtemp(join(tmpdir(), "loomrealm-desktop-product-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, "subsystems"));
  await mkdir(join(root, "[FSDB]fixture"));
  await writeFile(join(root, "game.json"), JSON.stringify({
    formatVersion: 1,
    initial: { subsystem: "root", input: null },
    subsystems: [{ key: "root" }],
  }));
  await writeFile(join(root, "launch.hostra.json"), JSON.stringify({
    formatVersion: 1,
    subsystems: [{ key: "root", module: "subsystems/root.mjs" }],
  }));
  await writeFile(join(root, "presentation.json"), JSON.stringify({ formatVersion: 1, styles: [], scripts: [] }));
  await writeFile(join(root, "subsystems", "root.mjs"), "export default () => ({ async frame() { return new Promise(() => {}); } });\n");
  return root;
}

async function fakeHostra(openFailure = false, intercept = () => false) {
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await new Promise((resolve, reject) => { server.once("listening", resolve); server.once("error", reject); });
  const clients = new Set();
  const windows = [];
  server.on("connection", (socket) => {
    clients.add(socket); socket.once("close", () => clients.delete(socket));
    socket.on("message", (raw) => {
      const request = JSON.parse(raw.toString());
      if (request.method === "openWindow") windows.push(request.params);
      if (intercept(request)) return;
      if (request.method === "openWindow" && openFailure) {
        socket.send(JSON.stringify({ jsonrpc: "2.0", id: request.id, error: { code: -32602, message: "injected openWindow failure" } }));
      } else {
        const result = request.method === "openWindow" ? request.params.id : true;
        socket.send(JSON.stringify({ jsonrpc: "2.0", id: request.id, result }));
      }
    });
  });
  const address = server.address();
  return {
    port: address.port,
    windows,
    terminateRpc() { for (const client of clients) client.terminate(); },
    close() { for (const client of clients) client.terminate(); return new Promise((resolve) => server.close(resolve)); },
  };
}

async function withRpcEnvironment(port, operation) {
  const oldPort = process.env.HOSTRA_RPC_PORT;
  const oldToken = process.env.HOSTRA_RPC_TOKEN;
  process.env.HOSTRA_RPC_PORT = String(port);
  process.env.HOSTRA_RPC_TOKEN = "lifecycle-test-token";
  try { return await operation(); }
  finally {
    if (oldPort === undefined) delete process.env.HOSTRA_RPC_PORT; else process.env.HOSTRA_RPC_PORT = oldPort;
    if (oldToken === undefined) delete process.env.HOSTRA_RPC_TOKEN; else process.env.HOSTRA_RPC_TOKEN = oldToken;
  }
}

test("programmatic product close uses the one cleanup funnel", async (t) => {
  const hostra = await fakeHostra();
  const installationRoot = await frameworkInstallation(t);
  const observed = [];
  try {
    const product = await withRpcEnvironment(hostra.port, () => startDesktopProduct({ installationRoot, observe: (event) => observed.push(event) }));
    assert.deepEqual(Object.keys(hostra.windows[0]).sort(), ["id", "loadUrl"]);
    await product.close();
    await product.closed;
    for (const type of ["termination-began", "main-settled", "renderer-control-closed", "data-broker-closed", "content-closed", "product-closed"]) {
      assert.equal(observed.some((event) => event.type === type), true, type);
    }
    const stages = observed.filter((event) => event.type === "startup-stage").map((event) => event.stage);
    assert.ok(stages.indexOf("prepare") < stages.indexOf("shared-state"));
    assert.ok(stages.indexOf("shared-state") < stages.indexOf("main"));
  } finally { await hostra.close(); }
});

test("product controls window appearance and deadlines while the host owns authority", async (t) => {
  const hostra = await fakeHostra();
  const installationRoot = await frameworkInstallation(t);
  try {
    const window = { title: "Example", width: 1440, height: 900, loadUrl: "external", id: "external", devTool: true };
    const product = await withRpcEnvironment(hostra.port, () => startDesktopProduct({
      installationRoot,
      window,
      deadlines: { frameDeadlineMs: 600_000, terminationGraceMs: 700, terminationDeadlineMs: 800 },
    }));
    await product.close();
    const [opened] = hostra.windows;
    assert.equal(opened.title, window.title);
    assert.equal(opened.width, 1440);
    assert.equal(opened.height, 900);
    assert.match(opened.loadUrl, /^http:\/\/127\.0\.0\.1:\d+\/_lr\/window\//u);
    assert.notEqual(opened.id, "external");
    assert.equal(opened.devTool, undefined);
    await assert.rejects(startDesktopProduct({ installationRoot, window: { fullscreen: true } }), /does not support/);
    await assert.rejects(startDesktopProduct({ installationRoot, window: { icon: "icon.png" } }), /does not support/);
    await assert.rejects(startDesktopProduct({ installationRoot, deadlines: { terminationGraceMs: 500 } }), /termination grace/);
    await assert.rejects(startDesktopProduct({ installationRoot, deadlines: { terminationDeadlineMs: 1000 } }), /Hostra forced shutdown/);
  } finally { await hostra.close(); }
});

test("Hostra RPC terminal is product-terminal", async (t) => {
  const hostra = await fakeHostra();
  const installationRoot = await frameworkInstallation(t);
  const observed = [];
  try {
    const product = await withRpcEnvironment(hostra.port, () => startDesktopProduct({ installationRoot, observe: (event) => observed.push(event) }));
    hostra.terminateRpc();
    await product.closed;
    assert.equal(observed.some((event) => event.type === "termination-began"), true);
    assert.equal(observed.some((event) => event.type === "product-closed"), true);
  } finally { await hostra.close(); }
});

test("shutdown during a stalled window open cancels startup and requests cleanup once", { timeout: 5000 }, async (t) => {
  const lifetime = new AbortController();
  const reason = new Error("startup cancelled");
  const closing = [];
  const hostra = await fakeHostra(false, (request) => {
    if (request.method === "openWindow") lifetime.abort(reason);
    if (request.method === "closeWindow") closing.push(request.params.windowId);
    return true; // simulate a host that accepts the write but never replies
  });
  t.after(() => hostra.close());
  const installationRoot = await frameworkInstallation(t);
  await assert.rejects(withRpcEnvironment(hostra.port, () => startDesktopProduct({
    installationRoot, signal: lifetime.signal,
  })), (error) => error === reason);
  assert.deepEqual(closing, [hostra.windows[0].id]);
});

test("openWindow failure preserves the cause and closes partial resources", async (t) => {
  const hostra = await fakeHostra(true);
  const installationRoot = await frameworkInstallation(t);
  const observed = [];
  try {
    await assert.rejects(
      withRpcEnvironment(hostra.port, () => startDesktopProduct({ installationRoot, observe: (event) => observed.push(event) })),
      /injected openWindow failure/u,
    );
    assert.equal(observed.some((event) => event.type === "product-closed"), true);
    assert.equal(observed.some((event) => event.type === "window-open"), false);
  } finally { await hostra.close(); }
});
