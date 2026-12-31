export const DEMO_EXECUTABLE = `
export default (scope) => ({
  async frame(frame) {
    let resolveSessionEvent;
    const sessionEventReceived = new Promise((resolve) => { resolveSessionEvent = resolve; });
    const sessionEventSubscription = await scope.events.subscribe(["demo/session"], resolveSessionEvent);
    await scope.events.publish("demo/session", "frame-started", { source: frame.params.source });
    const sessionEvent = await sessionEventReceived;
    sessionEventSubscription.close();
    const sessionEventClosed = await sessionEventSubscription.closed;
    const content = await scope.content.record("Demo", "struct.demo", "config");
    const key = { namespace: "demo", key: "visits" };
    const snapshot = await scope.state.read([key]);
    const current = snapshot.records[0];
    const visits = typeof current.value === "number" ? current.value + 1 : 1;
    await scope.state.commit({
      conditions: [{ key, version: current.version }],
      writes: [{ type: "put", key, value: visits }]
    });
    const domain = scope.createRenderDomain({
      zIndex: 0,
      roots: [{
        key: "demo-root",
        tag: "lr-demo-panel",
        attrs: {
          id: "loomrealm-demo",
          "data-content": content.value.message,
          "data-visits": String(visits),
          "data-viewport": "pending",
          "aria-label": "LoomRealm PWA demo"
        },
        data: { title: "LoomRealm PWA" },
        children: []
      }, {
        key: "demo-keyboard-input",
        tag: "game-keyboard-input",
        attrs: {},
        data: {},
        children: []
      }]
    });
    const stopViewport = scope.viewport.subscribe((viewport) => {
      if (viewport) domain.update({ nodes: [{ key: "demo-root", attrs: { set: { "data-viewport": viewport.width + "x" + viewport.height } } }] });
    });
    let resolveOutcome;
    const outcome = new Promise((resolve) => { resolveOutcome = resolve; });
    let keyboardSubscription;
    const finish = (value) => {
      stopViewport();
      keyboardSubscription?.close();
      resolveOutcome(value);
    };
    keyboardSubscription = await scope.events.subscribe(["keyboard.event"], (message) => {
      const event = message.payload?.data;
      if (event?.action === "down" && event?.code === "Enter") finish({
        type: "completed",
        value: {
          result: "demo-complete",
          visits,
          content: content.value.message,
          sessionEvent: {
            channel: sessionEvent.channel,
            type: sessionEvent.type,
            payload: sessionEvent.payload,
            source: sessionEvent.source,
            closed: sessionEventClosed
          }
        }
      });
    });
    frame.signal.addEventListener("abort", () => finish({ type: "cancelled" }), { once: true });
    return await outcome;
  }
});
`.trim();
