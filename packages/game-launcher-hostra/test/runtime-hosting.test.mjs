import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import assert from "node:assert/strict";
import { ChildProcess, spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { once } from "node:events";
import WebSocket, { WebSocketServer } from "ws";
import {
  createHostraRuntimeHosting as createProductionHostraRuntimeHosting,
  prepareHostraGame,
} from "../dist/index.js";
import { buildRunnerEnvironment } from "../dist/runtime-hosting.js";
import {
  createSharedStateAuthority,
  prepareSharedStateDefinition,
} from "@loomrealm/shared-state";
import { createSessionEventHub } from "@loomrealm/session-events";

const policy = Object.freeze({
  helloDeadlineMs: 30_000,
  frameDeadlineMs: 1_000,
  terminalCleanupDeadlineMs: 100,
  terminationGraceMs: 100,
});

// These hosting-mechanics tests deliberately install an explicit empty State
// Authority; production composition is not allowed to omit the capability.
function createHostraRuntimeHosting(options) {
  return createProductionHostraRuntimeHosting({
    ...options,
    sharedStateAuthority: createSharedStateAuthority(prepareSharedStateDefinition([])),
    sessionEventHub: createSessionEventHub(),
  });
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

async function prepared(t, key = "root") {
  const root = await mkdtemp(path.join(os.tmpdir(), "loomrealm-runtime-"));
  t.after(async () => {
    const { rm } = await import("node:fs/promises");
    await rm(root, { recursive: true, force: true });
  });
  await mkdir(path.join(root, "subsystems"));
  await writeFile(path.join(root, "game.json"), JSON.stringify({
    formatVersion: 1,
    initial: { subsystem: key, input: null },
    subsystems: [{ key }],
  }));
  await writeFile(path.join(root, "launch.hostra.json"), JSON.stringify({
    formatVersion: 1,
    subsystems: [{ key, module: "subsystems/root.mjs" }],
  }));
  await writeFile(path.join(root, "subsystems", "root.mjs"), `
    export default () => ({
      async frame(_input, frame) { frame.completed(null); }
    });
  `);
  return prepareHostraGame({ source: { installationRoot: root }, runnerPolicy: policy });
}

test("Runner environment uses the exact allowlist and omits bootstrap credentials", () => {
  const environment = buildRunnerEnvironment({
    PATH: "path",
    TEMP: "temp",
    NODE_OPTIONS: "--inspect",
    NODE_PATH: "secret",
    HOSTRA_RPC_TOKEN: "secret",
    ELECTRON_RUN_AS_NODE: "parent-controlled-value",
  });
  assert.equal(environment.PATH, "path");
  assert.equal(environment.TEMP, "temp");
  assert.equal(environment.LOOMREALM_HOSTRA_RUNNER_BOOTSTRAP, undefined);
  assert.equal(environment.NODE_OPTIONS, undefined);
  assert.equal(environment.NODE_PATH, undefined);
  assert.equal(environment.HOSTRA_RPC_TOKEN, undefined);
  assert.equal(environment.ELECTRON_RUN_AS_NODE, undefined);
});

test("a malformed bootstrap pipe releases early IPC listeners and the Runner exits", { timeout: 5000 }, async (t) => {
  const runner = spawn(process.execPath, [fileURLToPath(new URL("../dist/runner/entry.js", import.meta.url))], {
    stdio: ["pipe", "ignore", "ignore", "ipc"],
  });
  t.after(() => { if (runner.exitCode === null) runner.kill(); });
  const exited = once(runner, "exit");
  runner.stdin.end('{"truncated":');
  assert.deepEqual(await exited, [1, null]);
});

test("production RuntimeHosting rejects a missing Shared State Authority", async (t) => {
  const game = await prepared(t);
  assert.throws(
    () => createProductionHostraRuntimeHosting({ launchPlan: game.launchPlan }),
    /Shared State Authority/u,
  );
});

test("the Runner receives large subsystem keys through its one-shot bootstrap pipe", { timeout: 10_000 }, async (t) => {
  const subsystemKey = "世界".repeat(24_000);
  const game = await prepared(t, subsystemKey);
  const hosting = createHostraRuntimeHosting({ launchPlan: game.launchPlan });
  const hosted = await hosting.launch({ subsystemKey, bootstrapToken: "token" }, new AbortController().signal);
  const carrier = await hosted.runtimeControl.acquire(new AbortController().signal);
  await assert.rejects(hosted.runtimeControl.acquire(new AbortController().signal));
  await assert.rejects(hosted.requestTermination(AbortSignal.abort(new Error("before commit"))));
  await hosted.requestTermination(new AbortController().signal);
  await hosted.requestTermination(AbortSignal.abort(new Error("late caller abort")));
  await hosted.terminated;
  assert.ok(["closed", "lost"].includes((await carrier.closed).kind));
});

test("RuntimeHosting hands off an exact child-bound Data provisioner before launch resolves", async (t) => {
  const game = await prepared(t);
  let handoff = null;
  const hosting = createHostraRuntimeHosting({
    launchPlan: game.launchPlan,
    onRuntimeDataProvisioner(runtime, provisioner) {
      handoff = { runtime, provisioner };
    },
  });
  const hosted = await hosting.launch(
    { subsystemKey: "root", bootstrapToken: "token" },
    new AbortController().signal,
  );
  assert.equal(handoff.runtime, hosted);

  const connected = deferred();
  const dataPath = `/${"a".repeat(43)}`;
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0, path: dataPath });
  t.after(() => new Promise((resolve) => server.close(() => resolve())));
  await new Promise((resolve, reject) => {
    server.once("listening", resolve);
    server.once("error", reject);
  });
  server.once("connection", (socket) => connected.resolve(socket));
  const address = server.address();
  assert.notEqual(address, null);
  assert.equal(typeof address, "object");
  const prepare = handoff.provisioner.prepare({
    candidateId: "candidate-a",
    endpoint: `ws://127.0.0.1:${address.port}${dataPath}`,
    generation: 1,
    dataProfile: "loomrealm.renderer-data/3",
  }, new AbortController().signal);
  const socket = await connected.promise;
  await prepare;

  await assert.rejects(handoff.provisioner.prepare({
    candidateId: "candidate-b",
    endpoint: `ws://127.0.0.1:${address.port}${dataPath}`,
    generation: 1,
    dataProfile: "loomrealm.renderer-data/3",
  }, new AbortController().signal), /already prepared/);
  await handoff.provisioner.commit("candidate-a", new AbortController().signal);
  const overflowClosed = new Promise((resolve) => socket.once("close", resolve));
  for (let index = 0; index < 65; index += 1) {
    try { socket.send(`held-${index}`); } catch {}
  }
  await overflowClosed;
  assert.doesNotThrow(() => handoff.provisioner.revoke("candidate-a"));

  await hosted.requestTermination(new AbortController().signal);
  await hosted.terminated;
});

test("throwing Runtime Data provisioner handoff fails launch after child convergence", async (t) => {
  const game = await prepared(t);
  const setupFailure = new Error("bad composition");
  await assert.rejects(
    createHostraRuntimeHosting({
      launchPlan: game.launchPlan,
      onRuntimeDataProvisioner() {
        throw setupFailure;
      },
    }).launch(
      { subsystemKey: "root", bootstrapToken: "token" },
      new AbortController().signal,
    ),
    (error) => error === setupFailure,
  );
});

test("RuntimeHosting rejects an already-aborted launch without side effects", async (t) => {
  const game = await prepared(t);
  const hosting = createHostraRuntimeHosting({ launchPlan: game.launchPlan });
  const reason = new Error("aborted");
  await assert.rejects(
    hosting.launch({ subsystemKey: "root", bootstrapToken: "token" }, AbortSignal.abort(reason)),
    (error) => error === reason,
  );
});

test("acquire abort closes the listener while HostedRuntime remains terminable", async (t) => {
  const game = await prepared(t);
  const badPlan = Object.freeze({
    ...game.launchPlan,
    runtimes: Object.freeze(game.launchPlan.runtimes.map((runtime) => Object.freeze({
      ...runtime,
      physicalModule: path.join(game.launchPlan.canonicalInstallationRoot, "subsystems", "missing-after-prepare.mjs"),
    }))),
  });
  const hosted = await createHostraRuntimeHosting({ launchPlan: badPlan }).launch(
    { subsystemKey: "root", bootstrapToken: "token" },
    new AbortController().signal,
  );
  const controller = new AbortController();
  controller.abort(new Error("stop acquire"));
  await assert.rejects(hosted.runtimeControl.acquire(controller.signal));
  await hosted.terminated;
});

async function waitForFile(file, deadlineMs = 5_000) {
  const deadline = Date.now() + deadlineMs;
  while (Date.now() < deadline) {
    try {
      return await readFile(file, "utf8");
    } catch (error) {
      if (error?.code !== "ENOENT") throw error;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }
  throw new Error("Timed out waiting for child fixture output");
}

function releaseHosted(t, hosted) {
  t.after(async () => {
    try {
      await hosted.requestTermination(new AbortController().signal);
    } catch {
      // A failed termination request still continues into bounded force cleanup.
    }
    await hosted.terminated;
  });
}

test("wrong capability paths do not consume the one valid connection", async (t) => {
  const game = await prepared(t);
  const fixtureEntry = path.join(game.launchPlan.canonicalInstallationRoot, "fixture-runner.mjs");
  await writeFile(fixtureEntry, `
    import { rename, writeFile } from "node:fs/promises";
    process.stdin.setEncoding("utf8");
    let encoded = "";
    for await (const chunk of process.stdin) encoded += chunk;
    const bootstrap = JSON.parse(encoded);
    const endpoint = bootstrap.controlEndpoint;
    if (typeof endpoint !== "string" || !endpoint.startsWith("ws://")) {
      throw new Error("Runner fixture did not receive a control endpoint");
    }
    await writeFile("endpoint.txt.partial", endpoint);
    await rename("endpoint.txt.partial", "endpoint.txt");
    setInterval(() => {}, 1000);
  `);
  const plan = Object.freeze({ ...game.launchPlan, runnerEntry: fixtureEntry });
  const hosted = await createHostraRuntimeHosting({ launchPlan: plan }).launch(
    { subsystemKey: "root", bootstrapToken: "token" },
    new AbortController().signal,
  );
  const sockets = [];
  releaseHosted(t, hosted);
  t.after(() => {
    for (const socket of sockets) socket.terminate();
  });
  const endpoint = await waitForFile(path.join(game.launchPlan.canonicalInstallationRoot, "endpoint.txt"));
  const parsed = new URL(endpoint);
  const wrong = new WebSocket(`${parsed.origin}/wrong`);
  sockets.push(wrong);
  const wrongOutcome = await Promise.race([
    new Promise((resolve) => wrong.once("unexpected-response", () => resolve("rejected"))),
    new Promise((resolve) => wrong.once("error", () => resolve("rejected"))),
    new Promise((resolve) => wrong.once("open", () => resolve("opened"))),
  ]);
  assert.equal(wrongOutcome, "rejected");
  wrong.terminate();

  const query = new WebSocket(`${endpoint}?extra=1`);
  sockets.push(query);
  const queryOutcome = await Promise.race([
    new Promise((resolve) => query.once("unexpected-response", () => resolve("rejected"))),
    new Promise((resolve) => query.once("error", () => resolve("rejected"))),
    new Promise((resolve) => query.once("open", () => resolve("opened"))),
  ]);
  assert.equal(queryOutcome, "rejected");
  query.terminate();

  const acquiring = hosted.runtimeControl.acquire(new AbortController().signal);
  const valid = new WebSocket(endpoint);
  sockets.push(valid);
  const carrier = await acquiring;
  await new Promise((resolve, reject) => {
    if (valid.readyState === WebSocket.OPEN) resolve();
    else {
      valid.once("open", resolve);
      valid.once("error", reject);
    }
  });
  const reconnect = new WebSocket(endpoint);
  sockets.push(reconnect);
  const reconnectOutcome = await Promise.race([
    new Promise((resolve) => reconnect.once("unexpected-response", () => resolve("rejected"))),
    new Promise((resolve) => reconnect.once("error", () => resolve("rejected"))),
    new Promise((resolve) => reconnect.once("open", () => resolve("opened"))),
  ]);
  assert.equal(reconnectOutcome, "rejected");
  reconnect.terminate();
  await hosted.requestTermination(new AbortController().signal);
  await hosted.terminated;
  await carrier.closed;
  valid.terminate();
});

test("dedicated Events endpoint rejects a wrong path and accepts a fresh sequential binding", async (t) => {
  const game = await prepared(t);
  const fixtureEntry = path.join(game.launchPlan.canonicalInstallationRoot, "events-rebind-runner.mjs");
  const wsModule = import.meta.resolve("ws");
  await writeFile(fixtureEntry, `
    import { rename, writeFile } from "node:fs/promises";
    import WebSocket from ${JSON.stringify(wsModule)};
    process.stdin.setEncoding("utf8");
    let encoded = "";
    for await (const chunk of process.stdin) encoded += chunk;
    const bootstrap = JSON.parse(encoded);
    const endpoint = process.env.LOOMREALM_HOSTRA_SESSION_EVENTS_ENDPOINT;
    delete process.env.LOOMREALM_HOSTRA_SESSION_EVENTS_ENDPOINT;
    const open = (url) => new Promise((resolve, reject) => {
      const socket = new WebSocket(url);
      socket.once("open", () => resolve(socket));
      socket.once("error", reject);
    });
    const rejected = (url) => new Promise((resolve) => {
      const socket = new WebSocket(url);
      socket.once("unexpected-response", () => { socket.terminate(); resolve(true); });
      socket.once("error", () => resolve(true));
      socket.once("open", () => { socket.terminate(); resolve(false); });
    });
    const parsed = new URL(endpoint);
    const wrongRejected = await rejected(parsed.origin + "/wrong");
    const first = await open(endpoint);
    await new Promise((resolve) => { first.once("close", resolve); first.close(); });
    await new Promise((resolve) => setTimeout(resolve, 30));
    const second = await open(endpoint);
    const evidence = JSON.stringify({
      wrongRejected,
      distinct: endpoint !== bootstrap.controlEndpoint && endpoint !== bootstrap.sharedStateEndpoint,
      scrubbed: process.env.LOOMREALM_HOSTRA_SESSION_EVENTS_ENDPOINT === undefined
    });
    await writeFile("events-rebind.json.partial", evidence);
    await rename("events-rebind.json.partial", "events-rebind.json");
    await new Promise((resolve) => { second.once("close", resolve); second.close(); });
    setInterval(() => {}, 1000);
  `);
  const plan = Object.freeze({ ...game.launchPlan, runnerEntry: fixtureEntry });
  const hosted = await createHostraRuntimeHosting({ launchPlan: plan }).launch(
    { subsystemKey: "root", bootstrapToken: "token" },
    new AbortController().signal,
  );
  releaseHosted(t, hosted);
  const evidence = JSON.parse(await waitForFile(
    path.join(game.launchPlan.canonicalInstallationRoot, "events-rebind.json"),
  ));
  assert.deepEqual(evidence, { wrongRejected: true, distinct: true, scrubbed: true });
  await hosted.requestTermination(new AbortController().signal);
  await hosted.terminated;
});

test("spawn failure is mapped without returning HostedRuntime", async (t) => {
  const game = await prepared(t);
  const plan = Object.freeze({
    ...game.launchPlan,
    canonicalNodeExecutable: path.join(game.launchPlan.canonicalInstallationRoot, "missing-node.exe"),
  });
  await assert.rejects(
    createHostraRuntimeHosting({ launchPlan: plan }).launch(
      { subsystemKey: "root", bootstrapToken: "token" },
      new AbortController().signal,
    ),
    (error) => {
      assert.equal(error?.code, "PROCESS_SPAWN_FAILED");
      assert.equal(error?.cause, undefined);
      assert.equal(error.message.includes(game.launchPlan.canonicalInstallationRoot), false);
      return true;
    },
  );
});

test("invalid bootstrap serialization closes the already-created attempt listeners", async (t) => {
  const game = await prepared(t);
  const plan = Object.freeze({
    ...game.launchPlan,
    runtimes: Object.freeze(game.launchPlan.runtimes.map((runtime) => Object.freeze({
      ...runtime,
      physicalModule: 1n,
    }))),
  });
  await assert.rejects(
    createHostraRuntimeHosting({ launchPlan: plan }).launch(
      { subsystemKey: "root", bootstrapToken: "token" },
      new AbortController().signal,
    ),
    (error) => error?.code === "LAUNCH_RUNTIME_UNAVAILABLE",
  );
});

test("launch abort while pending rejects and converges child cleanup", async (t) => {
  const game = await prepared(t);
  const hosting = createHostraRuntimeHosting({ launchPlan: game.launchPlan });
  const controller = new AbortController();
  const launch = hosting.launch({ subsystemKey: "root", bootstrapToken: "token" }, controller.signal);
  const reason = new Error("abandon launch");
  controller.abort(reason);
  await assert.rejects(launch, (error) => error === reason);
});

test("termination grace escalates a POSIX child that ignores the normal request", { skip: process.platform === "win32" }, async (t) => {
  const game = await prepared(t);
  const fixtureEntry = path.join(game.launchPlan.canonicalInstallationRoot, "ignore-term.mjs");
  await writeFile(fixtureEntry, `
    process.on("SIGTERM", () => {});
    setInterval(() => {}, 1000);
  `);
  const plan = Object.freeze({
    ...game.launchPlan,
    runnerEntry: fixtureEntry,
    runnerPolicy: Object.freeze({ ...game.launchPlan.runnerPolicy, terminationGraceMs: 30 }),
  });
  const hosted = await createHostraRuntimeHosting({ launchPlan: plan }).launch(
    { subsystemKey: "root", bootstrapToken: "token" },
    new AbortController().signal,
  );
  await hosted.requestTermination(new AbortController().signal);
  await hosted.terminated;
});

test("normal termination request failure still commits and runs force convergence", async (t) => {
  const game = await prepared(t);
  const fixtureEntry = path.join(game.launchPlan.canonicalInstallationRoot, "termination-fixture.mjs");
  // Never read stdin. A launcher waiting for pipe shutdown instead of the
  // write callback would block before it can even request termination.
  await writeFile(fixtureEntry, "setTimeout(() => process.exit(42), 3000);");
  const plan = Object.freeze({
    ...game.launchPlan,
    runnerEntry: fixtureEntry,
    runnerPolicy: Object.freeze({ ...game.launchPlan.runnerPolicy, terminationGraceMs: 30 }),
  });
  const originalKill = ChildProcess.prototype.kill;
  let matchingCalls = 0;
  ChildProcess.prototype.kill = function(signal) {
    if (this.spawnargs?.[1] === fixtureEntry) {
      matchingCalls += 1;
      if (matchingCalls === 1) return false;
    }
    return originalKill.call(this, signal);
  };
  t.after(() => {
    ChildProcess.prototype.kill = originalKill;
  });

  const hosted = await createHostraRuntimeHosting({ launchPlan: plan }).launch(
    { subsystemKey: "root", bootstrapToken: "token" },
    new AbortController().signal,
  );
  await assert.rejects(
    hosted.requestTermination(new AbortController().signal),
    (error) => error?.code === "PROCESS_TERMINATION_FAILED",
  );
  await hosted.terminated;
  assert.equal(matchingCalls, 2);
});

test("a post-listening WS server error fails inside the attempt without crashing the host", async (t) => {
  const game = await prepared(t);
  const originalEmit = WebSocketServer.prototype.emit;
  let injected = false;
  WebSocketServer.prototype.emit = function(event, ...args) {
    const emitted = originalEmit.call(this, event, ...args);
    if (event === "listening" && !injected) {
      injected = true;
      queueMicrotask(() => this.emit("error", new Error("injected late server failure")));
    }
    return emitted;
  };
  t.after(() => {
    WebSocketServer.prototype.emit = originalEmit;
  });
  await assert.rejects(
    createHostraRuntimeHosting({ launchPlan: game.launchPlan }).launch(
      { subsystemKey: "root", bootstrapToken: "token" },
      new AbortController().signal,
    ),
    (error) => error?.code === "LAUNCH_RUNTIME_UNAVAILABLE",
  );
});
