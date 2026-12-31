import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { inputPage } from "./helpers/browser.mjs";

const browserBundle = fileURLToPath(new URL("../dist/browser/device-input.browser.js", import.meta.url));

test("device components register, route trusted keyboard input, and disable duplicates", async (t) => {
  const page = await inputPage(t);
  await page.setContent("<!doctype html><body></body>");
  await page.addScriptTag({ path: browserBundle });
  await page.evaluate(() => {
    globalThis.deviceEvents = [];
    const first = document.createElement("game-keyboard-input");
    first.receiveRenderContext({ emitCustomEvent(name, data, options) { deviceEvents.push({ owner: "first", name, data, options }); } });
    document.body.append(first);
    const duplicate = document.createElement("game-keyboard-input");
    duplicate.receiveRenderContext({ emitCustomEvent(name, data, options) { deviceEvents.push({ owner: "duplicate", name, data, options }); } });
    document.body.append(duplicate);
  });
  await page.keyboard.down("KeyA");
  await page.keyboard.up("KeyA");
  const result = await page.evaluate(() => ({
    tags: ["game-keyboard-input", "game-pointer-input", "game-gamepad-input"].map((tag) => customElements.get(tag) !== undefined),
    disabled: document.querySelectorAll("game-keyboard-input")[1].getAttribute("data-input-disabled"),
    events: deviceEvents,
  }));
  assert.deepEqual(result.tags, [true, true, true]);
  assert.equal(result.disabled, "duplicate");
  assert.equal(result.events.some(({ owner }) => owner === "duplicate"), false);
  const transitions = result.events.filter(({ name }) => name === "input.event");
  assert.deepEqual(transitions.map(({ data }) => [data.action, data.code, data.repeat]), [["down", "KeyA", false], ["up", "KeyA", false]]);
  for (const event of result.events) {
    assert.equal(event.options.broadcast, true);
    assert.ok(event.options.channel === "keyboard.state" || event.options.channel === "keyboard.event");
  }
});

test("pointer component emits State before edge Event on exact channels", async (t) => {
  const page = await inputPage(t, { viewport: { width: 200, height: 100 } });
  await page.setContent("<!doctype html><body style='margin:0;width:100vw;height:100vh'></body>");
  await page.addScriptTag({ path: browserBundle });
  await page.evaluate(() => {
    globalThis.deviceEvents = [];
    const pointer = document.createElement("game-pointer-input");
    pointer.receiveRenderContext({ emitCustomEvent(name, data, options) { deviceEvents.push({ name, data, options }); } });
    document.body.append(pointer);
  });
  await page.mouse.move(100, 25);
  await page.mouse.down();
  await page.mouse.up();
  const events = await page.evaluate(() => deviceEvents);
  const down = events.findIndex(({ name, data }) => name === "input.event" && data.action === "down");
  assert.ok(down > 0);
  assert.equal(events[down - 1].name, "input.state");
  assert.equal(events[down - 1].options.channel, "pointer.state");
  assert.equal(events[down].options.channel, "pointer.event");
  assert.equal(events[down].options.broadcast, true);
});

test("pointer snapshots retain the 33rd active contact and cancel it in order", async t => {
  const page = await inputPage(t);
  await page.addScriptTag({ path: browserBundle });
  const result = await page.evaluate(() => {
    const input = document.createElement("game-pointer-input");
    const changes = [];
    input.receiveRenderContext({ emitCustomEvent(_, data, { channel }) { changes.push({ channel, data }); } });
    // Feed the registered source directly. Synthetic DOM PointerEvents are
    // untrusted, and a test machine need not expose 33 physical contacts.
    const listeners = new Map();
    const original = window.addEventListener;
    window.addEventListener = function (name, listener, options) {
      if (name.startsWith("pointer")) listeners.set(name, listener);
      return original.call(this, name, listener, options);
    };
    try { document.body.append(input); }
    finally { window.addEventListener = original; }
    const send = (type, pointerId, isTrusted = true) => listeners.get(type)({
      type, isTrusted, pointerId, pointerType: "touch", clientX: pointerId, clientY: 0, buttons: 1,
    });
    send("pointerdown", 100, false);
    for (let id = 0; id < 33; id++) send("pointerdown", id);
    send("pointercancel", 32);
    return changes.slice(-4);
  });
  assert.deepEqual(result.map(change => change.channel), ["pointer.state", "pointer.event", "pointer.state", "pointer.event"]);
  assert.deepEqual(result[0].data.pointers.map(p => p.pointerId), Array.from({ length: 33 }, (_, i) => i + 1));
  assert.equal(result[1].data.pointer.pointerId, 33);
  assert.equal(result[1].data.action, "down");
  assert.equal(result[2].data.pointers.length, 32);
  assert.equal(result[3].data.pointer.pointerId, 33);
  assert.equal(result[3].data.action, "cancel");
});

test("gamepad baseline and subsequent polls retain all supported devices past 16", async t => {
  const page = await inputPage(t);
  await page.addScriptTag({ path: browserBundle });
  const result = await page.evaluate(async () => {
    const pad = index => ({ index, connected: true, mapping: "standard", axes: [], buttons: [{ value: 0 }] });
    const pads = Array.from({ length: 17 }, (_, i) => pad(i));
    pads.push(null, pad(0), { ...pad(99), mapping: "" });
    Object.defineProperty(navigator, "getGamepads", { value: () => pads });
    const input = document.createElement("game-gamepad-input");
    const changes = [];
    input.receiveRenderContext({ emitCustomEvent(_, data, { channel }) { changes.push({ channel, data }); } });
    document.body.append(input);
    const ids = () => changes.filter(change => change.channel === "gamepad.state").at(-1).data.gamepads.map(p => p.gamepadId);
    const baseline = ids();
    pads.push(pad(42));
    await new Promise(requestAnimationFrame);
    const connected = ids();
    pads.at(-1).buttons[0].value = 1;
    await new Promise(requestAnimationFrame);
    const edges = changes.filter(change => change.channel === "gamepad.event");
    pads.splice(1, 1);
    await new Promise(requestAnimationFrame);
    return { baseline, connected, edges, remaining: ids() };
  });
  const ids = Array.from({ length: 18 }, (_, i) => i + 1);
  assert.deepEqual(result.baseline, ids.slice(0, 17));
  assert.deepEqual(result.connected, ids);
  assert.deepEqual(result.edges.map(edge => edge.data), [{ action: "down", gamepadId: 18, button: "south", value: 1_000_000 }]);
  assert.deepEqual(result.remaining, ids.filter(id => id !== 2));
});

test("gamepad component preserves normalization, threshold, ordering, and exact channels", async (t) => {
  const page = await inputPage(t);
  await page.setContent("<!doctype html><body></body>");
  await page.evaluate(() => {
    const values = Array(17).fill(0);
    globalThis.padValues = values;
    globalThis.pad = {
      index: 7, connected: true, mapping: "standard",
      axes: [-1, -0.25, 0.5, 2],
      buttons: values.map((value) => ({ value })),
    };
    Object.defineProperty(navigator, "getGamepads", { configurable: true, value: () => [globalThis.pad] });
  });
  await page.addScriptTag({ path: browserBundle });
  await page.evaluate(() => {
    globalThis.deviceEvents = [];
    const gamepad = document.createElement("game-gamepad-input");
    gamepad.receiveRenderContext({ emitCustomEvent(name, data, options) { deviceEvents.push({ name, data, options }); } });
    document.body.append(gamepad);
  });
  await page.evaluate(() => { padValues[0] = 0.5; pad.buttons[0].value = 0.5; });
  await page.waitForFunction(() => deviceEvents.some(({ name }) => name === "input.event"));
  const events = await page.evaluate(() => deviceEvents);
  const edge = events.findIndex(({ name }) => name === "input.event");
  assert.ok(edge > 0);
  assert.equal(events[edge - 1].options.channel, "gamepad.state");
  assert.equal(events[edge].options.channel, "gamepad.event");
  assert.deepEqual(events[edge].data, { action: "down", gamepadId: 1, button: "south", value: 500000 });
  const sample = events[edge - 1].data.gamepads[0];
  assert.deepEqual(sample.axes, { leftX: -1000000, leftY: -250000, rightX: 500000, rightY: 1000000 });
  assert.equal(events.every(({ options }) => options.broadcast === true), true);
});

test("Pocket Block unmapped AYANEO pad publishes raw canonical D-pad State before Event", async (t) => {
  const page = await inputPage(t);
  await page.setContent("<!doctype html><body></body>");
  await page.evaluate(() => {
    globalThis.pocketPad = {
      index: 2, connected: true, id: "AYANEO Controller (Vendor: 4001 Product: 0428)",
      mapping: "", axes: [0, 0, 0, 0],
      buttons: Array.from({ length: 17 }, () => ({ value: 0 })),
    };
    const unknown = {
      index: 3, connected: true, id: "Unknown non-standard controller", mapping: "",
      axes: [0, 0, 0, 0],
      buttons: Array.from({ length: 17 }, (_, i) => ({ value: i === 12 ? 1 : 0 })),
    };
    Object.defineProperty(navigator, "getGamepads", {
      configurable: true, value: () => [globalThis.pocketPad, unknown],
    });
  });
  await page.addScriptTag({ path: browserBundle });
  await page.evaluate(() => {
    globalThis.deviceEvents = [];
    const gamepad = document.createElement("game-gamepad-input");
    gamepad.receiveRenderContext({
      emitCustomEvent(name, data, options) { deviceEvents.push({ name, data, options }); },
    });
    document.body.append(gamepad);
  });
  await page.waitForFunction(() => deviceEvents.some((event) => event.options.channel === "gamepad.state"));
  const baseline = await page.evaluate(() =>
    deviceEvents.find((event) => event.options.channel === "gamepad.state").data.gamepads
  );
  assert.equal(baseline.length, 1, "unknown unmapped pad must not be interpreted as canonical");
  assert.equal(baseline[0].gamepadId, 1);
  assert.equal(baseline[0].buttons.dpadUp, 0);

  for (const [index, button] of [[12, "dpadUp"], [13, "dpadDown"], [14, "dpadLeft"], [15, "dpadRight"]]) {
    for (const [value, action] of [[1, "down"], [0, "up"]]) {
      const before = await page.evaluate(() => deviceEvents.length);
      await page.evaluate(({ index, value }) => { pocketPad.buttons[index].value = value; }, { index, value });
      await page.waitForFunction(({ before, button, action }) =>
        deviceEvents.slice(before).some((event) =>
          event.options.channel === "gamepad.event"
          && event.data.button === button
          && event.data.action === action
        ), { before, button, action });
      const batch = await page.evaluate((from) => deviceEvents.slice(from), before);
      const edgeIndex = batch.findIndex((event) =>
        event.options.channel === "gamepad.event"
        && event.data.button === button
        && event.data.action === action
      );
      assert.ok(edgeIndex > 0, button + " " + action + " must follow gamepad.state");
      assert.equal(batch[edgeIndex - 1].options.channel, "gamepad.state");
      assert.equal(batch[edgeIndex - 1].data.gamepads.length, 1);
      assert.equal(batch[edgeIndex - 1].data.gamepads[0].buttons[button], value * 1_000_000);
      assert.equal(batch[edgeIndex].data.value, value * 1_000_000);
      assert.equal(batch[edgeIndex].data.gamepadId, 1);
    }
  }
});

test("non-neutral State refreshes and disconnect stops publication while releasing the duplicate claim", async (t) => {
  const page = await inputPage(t);
  await page.clock.install();
  await page.setContent("<!doctype html><body></body>");
  await page.addScriptTag({ path: browserBundle });
  await page.evaluate(() => {
    globalThis.deviceEvents = [];
    const keyboard = document.createElement("game-keyboard-input");
    keyboard.receiveRenderContext({ emitCustomEvent(name, data, options) { deviceEvents.push({ name, data, options }); } });
    document.body.append(keyboard);
  });
  await page.keyboard.down("KeyW");
  await page.clock.fastForward(1100);
  const refreshed = await page.evaluate(() => deviceEvents.filter(({ name, data }) => name === "input.state" && data.down?.includes("KeyW")).length);
  assert.ok(refreshed >= 2);
  await page.evaluate(() => document.querySelector("game-keyboard-input").remove());
  const before = await page.evaluate(() => deviceEvents.length);
  await page.clock.fastForward(1100);
  assert.equal(await page.evaluate(() => deviceEvents.length), before);
  assert.equal(await page.evaluate(() => {
    const replacement = document.createElement("game-keyboard-input");
    replacement.receiveRenderContext({ emitCustomEvent() {} });
    document.body.append(replacement);
    return replacement.hasAttribute("data-input-disabled");
  }), false);
});
