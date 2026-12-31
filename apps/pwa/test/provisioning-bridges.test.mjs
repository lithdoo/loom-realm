import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import test from "node:test";
import { RunnerDataProvisioner, RunnerSessionEventProvisioner } from "../dist/types/runtime-hosting.js";
import { RunnerSessionEventsBinding } from "../dist/types/runner-session-events.js";
import { SessionWindowBridge } from "../dist/types/window-bridge.js";
import {
  createSessionEventHub,
  createSessionEventMessagePortCarrier,
  serveSessionEventCarrier,
} from "@loomrealm/session-events";

function windowRevoke(requestId, connectionId) {
  return Object.freeze({
    formatVersion: 1,
    type: "renderer-data/revoke",
    requestId,
    sessionEpoch: "epoch-1",
    subsystemKey: "demo",
    generation: 1,
    dataProfile: "data-v1",
    connectionId,
  });
}

test("Window bridge installs a dedicated Presentation Events port for the current Session", async () => {
  const bridgeChannel = new MessageChannel();
  const bridge = new SessionWindowBridge(bridgeChannel.port1, "epoch-1", 1_000);
  const events = new MessageChannel();
  let received;
  bridgeChannel.port2.addEventListener("message", (event) => {
    received = event.data;
    bridgeChannel.port2.postMessage(Object.freeze({
      formatVersion: 1,
      type: "install/result",
      requestId: event.data.requestId,
      sessionEpoch: "epoch-1",
      ok: true,
    }));
  });
  bridgeChannel.port2.start();
  await bridge.request(Object.freeze({
    formatVersion: 1,
    type: "presentation-events/install",
    requestId: "presentation-1",
    sessionEpoch: "epoch-1",
    port: events.port2,
  }), [events.port2]);
  assert.equal(received.type, "presentation-events/install");
  assert.ok(received.port instanceof MessagePort);
  bridge.close();
  bridgeChannel.port2.close();
  events.port1.close();
  received.port.close();
});

test("Window bridge ignores a timed-out late result and remains usable", async (t) => {
  const channel = new MessageChannel();
  const bridge = new SessionWindowBridge(channel.port1, "epoch-1", 5);
  t.after(() => {
    bridge.close();
    channel.port2.close();
  });
  const received = once(channel.port2, "message");
  const timedOut = assert.rejects(
    bridge.request(windowRevoke("request-1", "connection-1")),
    /timed out/,
  );
  const [[first]] = await Promise.all([received, timedOut]);
  channel.port2.postMessage(Object.freeze({ formatVersion: 1, type: "install/result", requestId: first.requestId, sessionEpoch: "epoch-1", ok: true }));
  channel.port2.once("message", (request) => {
    channel.port2.postMessage(Object.freeze({ formatVersion: 1, type: "install/result", requestId: request.requestId, sessionEpoch: "epoch-1", ok: true }));
  });
  await bridge.request(windowRevoke("request-2", "connection-2"));
});

test("Window bridge cancellation fences a late result without closing the bridge", async () => {
  const channel = new MessageChannel();
  const bridge = new SessionWindowBridge(channel.port1, "epoch-1", 1_000);
  const controller = new AbortController();
  const cancelled = bridge.request(windowRevoke("request-cancelled", "connection-cancelled"), [], controller.signal);
  const [first] = await once(channel.port2, "message");
  controller.abort(new Error("superseded"));
  await assert.rejects(cancelled, /superseded/);
  channel.port2.postMessage(Object.freeze({ formatVersion: 1, type: "install/result", requestId: first.requestId, sessionEpoch: "epoch-1", ok: true }));
  const next = bridge.request(windowRevoke("request-current", "connection-current"));
  const [second] = await once(channel.port2, "message");
  channel.port2.postMessage(Object.freeze({ formatVersion: 1, type: "install/result", requestId: second.requestId, sessionEpoch: "epoch-1", ok: true }));
  await next;
  bridge.close();
  channel.port2.close();
});

test("Runner provisioner rejects timeout, ignores its late ack, and correlates the next request", async (t) => {
  const channel = new MessageChannel();
  const provisioner = new RunnerDataProvisioner(channel.port1, "demo", 5);
  t.after(() => {
    provisioner.close();
    channel.port2.close();
  });
  const received = once(channel.port2, "message");
  const request = (requestId, connectionId) => Object.freeze({ formatVersion: 1, type: "data/revoke", requestId, subsystemKey: "demo", generation: 1, dataProfile: "data-v1", connectionId });
  const timedOut = assert.rejects(
    provisioner.revoke(request("request-1", "connection-1")),
    /timed out/,
  );
  const [[first]] = await Promise.all([received, timedOut]);
  channel.port2.postMessage(Object.freeze({ formatVersion: 1, type: "data/result", requestId: first.requestId, subsystemKey: "demo", connectionId: first.connectionId, ok: true }));
  channel.port2.once("message", (request) => {
    channel.port2.postMessage(Object.freeze({ formatVersion: 1, type: "data/result", requestId: request.requestId, subsystemKey: "demo", connectionId: request.connectionId, ok: true }));
  });
  await provisioner.revoke(request("request-2", "connection-2"));
});

test("Runner provisioner cancellation fences a late ack and permits rollback", async () => {
  const channel = new MessageChannel();
  const provisioner = new RunnerDataProvisioner(channel.port1, "demo", 1_000);
  const request = (requestId, connectionId) => Object.freeze({ formatVersion: 1, type: "data/revoke", requestId, subsystemKey: "demo", generation: 1, dataProfile: "data-v1", connectionId });
  const controller = new AbortController();
  const cancelled = provisioner.revoke(request("request-cancelled", "connection-cancelled"), controller.signal);
  const [first] = await once(channel.port2, "message");
  controller.abort(new Error("superseded"));
  await assert.rejects(cancelled, /superseded/);
  channel.port2.postMessage(Object.freeze({ formatVersion: 1, type: "data/result", requestId: first.requestId, subsystemKey: "demo", connectionId: first.connectionId, ok: true }));
  const next = provisioner.revoke(request("request-current", "connection-current"));
  const [second] = await once(channel.port2, "message");
  channel.port2.postMessage(Object.freeze({ formatVersion: 1, type: "data/result", requestId: second.requestId, subsystemKey: "demo", connectionId: second.connectionId, ok: true }));
  await next;
  provisioner.close();
  channel.port2.close();
});

function eventInstall(generation, suffix = String(generation), subsystemKey = "demo") {
  return Object.freeze({
    formatVersion: 1,
    type: "session-events/install",
    requestId: `se1:${generation}:request-${suffix}`,
    subsystemKey,
    bindingId: `se1:${generation}:binding-${suffix}`,
  });
}

function eventResult(request, overrides = {}) {
  return Object.freeze({
    formatVersion: 1,
    type: "session-events/result",
    requestId: request.requestId,
    subsystemKey: request.subsystemKey,
    bindingId: request.bindingId,
    ok: true,
    ...overrides,
  });
}

test("Session Events provisioner requires an exact ack and permits a fresh retired binding", async () => {
  const channel = new MessageChannel();
  const provisioner = new RunnerSessionEventProvisioner(channel.port1, "demo", 1_000);

  const firstPort = new MessageChannel();
  const first = eventInstall(1);
  const installed = provisioner.install(first, firstPort.port1);
  const [receivedFirst] = await once(channel.port2, "message");
  channel.port2.postMessage(eventResult(receivedFirst));
  await installed;

  const blockedPort = new MessageChannel();
  await assert.rejects(
    provisioner.install(eventInstall(2), blockedPort.port1),
    /Invalid Session Events provisioning request/,
  );

  provisioner.retire(first.bindingId);
  const replacementPort = new MessageChannel();
  const replacement = eventInstall(3);
  const replaced = provisioner.install(replacement, replacementPort.port1);
  const [receivedReplacement] = await once(channel.port2, "message");
  channel.port2.postMessage(eventResult(receivedReplacement));
  await replaced;

  provisioner.close();
  channel.port2.close();
  firstPort.port2.close();
  blockedPort.port2.close();
  replacementPort.port2.close();
});

test("Session Events provisioner fences wrong and late results plus reused identities", async () => {
  const channel = new MessageChannel();
  const provisioner = new RunnerSessionEventProvisioner(channel.port1, "demo", 1_000);

  const firstPort = new MessageChannel();
  const first = eventInstall(1, "stale");
  const pending = provisioner.install(first, firstPort.port1);
  const [received] = await once(channel.port2, "message");
  channel.port2.postMessage(eventResult(received, { bindingId: "wrong-binding" }));
  await assert.rejects(pending, /Invalid Session Events result/);

  channel.port2.postMessage(eventResult(received));
  const reusedRequestPort = new MessageChannel();
  await assert.rejects(
    provisioner.install(Object.freeze({ ...eventInstall(1, "fresh-binding"), requestId: first.requestId }), reusedRequestPort.port1),
    /Invalid Session Events provisioning request/,
  );
  const reusedBindingPort = new MessageChannel();
  await assert.rejects(
    provisioner.install(Object.freeze({ ...eventInstall(1, "fresh-request"), bindingId: first.bindingId }), reusedBindingPort.port1),
    /Invalid Session Events provisioning request/,
  );
  const wrongSubsystemPort = new MessageChannel();
  await assert.rejects(
    provisioner.install(eventInstall(2, "wrong", "other"), wrongSubsystemPort.port1),
    /Invalid Session Events provisioning request/,
  );

  provisioner.close();
  channel.port2.close();
  firstPort.port2.close();
  reusedRequestPort.port2.close();
  reusedBindingPort.port2.close();
  wrongSubsystemPort.port2.close();
});

test("Session Events provisioner abort and close settle pending installs without accepting late acks", async () => {
  const channel = new MessageChannel();
  const provisioner = new RunnerSessionEventProvisioner(channel.port1, "demo", 1_000);

  const controller = new AbortController();
  const abortedPort = new MessageChannel();
  const request = eventInstall(1, "abort");
  const pending = provisioner.install(request, abortedPort.port1, controller.signal);
  const [received] = await once(channel.port2, "message");
  controller.abort(new Error("superseded"));
  await assert.rejects(pending, /superseded/);
  channel.port2.postMessage(eventResult(received));

  const closePort = new MessageChannel();
  const closing = provisioner.install(eventInstall(2, "close"), closePort.port1);
  await once(channel.port2, "message");
  provisioner.close();
  await assert.rejects(closing, /provisioning closed/);

  channel.port2.close();
  abortedPort.port2.close();
  closePort.port2.close();
});

test("production PWA Runner controller replaces a dedicated Event port on the same logical client", async () => {
  const provisioning = new MessageChannel();
  const host = new RunnerSessionEventProvisioner(provisioning.port1, "demo", 1_000);
  const runner = new RunnerSessionEventsBinding(provisioning.port2, "demo");
  const hub = createSessionEventHub();

  const install = async (generation, suffix) => {
    const events = new MessageChannel();
    const served = serveSessionEventCarrier(
      hub.createBinding("demo"),
      createSessionEventMessagePortCarrier(events.port1),
    );
    const request = eventInstall(generation, suffix);
    await host.install(request, events.port2);
    return { served, request };
  };

  const first = await install(1, "a");
  await runner.initial;
  const seen = [];
  const deliveries = new EventEmitter();
  const receive = (event) => { seen.push(event.type); deliveries.emit("event"); };
  const old = await runner.client.subscribe(["replacement"], receive);
  const before = once(deliveries, "event");
  await runner.client.publish("replacement", "before-loss", null);
  await before;

  await first.served.close();
  assert.deepEqual(await old.closed, { reason: "binding-terminal" });
  await assert.rejects(
    runner.client.publish("replacement", "known-not-accepted", null),
    { code: "BINDING_UNAVAILABLE" },
  );
  host.retire(first.request.bindingId);

  const second = await install(2, "b");
  await runner.client.publish("replacement", "no-replay-without-fresh-subscription", null);
  // A completed subscription is an ordered round trip on the new binding.
  const fresh = await runner.client.subscribe(["replacement"], receive);
  assert.deepEqual(seen, ["before-loss"]);
  const after = once(deliveries, "event");
  await runner.client.publish("replacement", "after-replacement", null);
  await after;
  assert.deepEqual(seen, ["before-loss", "after-replacement"]);

  fresh.close();
  await runner.close();
  host.close();
  await second.served.close();
  hub.terminate();
});

async function exerciseReplacements(t, generations) {
  const provisioning = new MessageChannel();
  const host = new RunnerSessionEventProvisioner(provisioning.port1, "demo", 1_000);
  const runner = new RunnerSessionEventsBinding(provisioning.port2, "demo");
  const hub = createSessionEventHub();
  let current = null;
  let firstRequest = null;

  t.after(async () => {
    await runner.close();
    host.close();
    await current?.close();
    hub.terminate();
  });
  for (let generation = 1; generation <= generations; generation += 1) {
    const events = new MessageChannel();
    current = serveSessionEventCarrier(
      hub.createBinding("demo"),
      createSessionEventMessagePortCarrier(events.port1),
    );
    const request = eventInstall(generation, `cycle-${generation}`);
    await host.install(request, events.port2);
    firstRequest ??= request;
    if (generation < generations) {
      const lifetime = await runner.client.subscribe(["x"], () => {});
      await current.close();
      host.retire(request.bindingId);
      assert.deepEqual(await lifetime.closed, { reason: "binding-terminal" });
      assert.equal(runner.client.isBound, false);
    }
  }

  const stalePort = new MessageChannel();
  t.after(() => stalePort.port2.close());
  const staleResult = once(provisioning.port1, "message");
  provisioning.port1.postMessage(Object.freeze({ ...firstRequest, port: stalePort.port1 }), [stalePort.port1]);
  const [reply] = await staleResult;
  assert.equal(reply.requestId, firstRequest.requestId);
  assert.equal(reply.ok, false);
  await runner.client.publish("x", "fresh-still-current", null);
}

test("Session Events PWA rejects generation one after successive replacements",
  (t) => exerciseReplacements(t, 3));
test("[stability] Session Events PWA currentness remains bounded across 1000+ replacements and fences generation one",
  (t) => exerciseReplacements(t, 1001));
