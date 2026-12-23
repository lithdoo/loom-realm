// Run after building renderer. Optionally pass a second built repository
// to compare the observable Custom Element transcript across revisions.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { chromium } from "playwright";

const { build } = createRequire(new URL("../apps/pwa/package.json", import.meta.url))("esbuild");
const browser = await chromium.launch();
async function exercise(root) {
  const bundle = await build({
    absWorkingDir: resolve(root, "packages/renderer/dist/internal"),
    stdin: {
      resolveDir: resolve(root, "packages/renderer/dist/internal"),
      contents: 'export { RendererRenderStore } from "./render-store.js"; export { WebProjector } from "./web-projector.js";',
    },
    platform: "browser", format: "iife", globalName: "fixture", bundle: true, write: false,
  });
  const page = await browser.newPage();
  await page.addScriptTag({ content: bundle.outputFiles[0].text });
  const result = await page.evaluate(() => {
    const log = [];
    class Probe extends HTMLElement {
      static observedAttributes = ["name", "alpha", "elapsed"];
      receiveRenderContext() { log.push("context"); }
      connectedCallback() { log.push("connect"); }
      disconnectedCallback() { log.push("disconnect " + this.getAttribute("name")); }
      attributeChangedCallback(name, from, to) {
        log.push([this.getAttribute("name"), name, from, to]);
        if (name === "elapsed" && to === "3") this.nextElementSibling.setAttribute("alpha", "0");
      }
      receiveRenderData(data) { log.push(["data", this.getAttribute("name"), data.tick]); }
      receiveRenderEvent(event) { log.push([event.name, this.getAttribute("alpha"), this.getAttribute("elapsed")]); }
    }
    customElements.define("lr-probe", Probe);
    const store = new fixture.RendererRenderStore(1);
    const projector = new fixture.WebProjector({
      document, resourceClient: { async resource() { throw Error("unused"); } },
      reportFailure(error) { throw error; },
    });
    const render = () => projector.reevaluate({ read: () => ({ sessionId: "s", subsystems: [{
      subsystemKey: "game", generation: 1, eligible: true, domains: store.readPresentationFacts().domains,
    }] }) }, () => {});
    const node = (key, children = []) => ({
      key, tag: "lr-probe", attrs: { name: key, elapsed: "2", alpha: "255" }, data: { tick: 0 }, children,
    });
    store.beginCarrier();
    store.onDomains({ type: "render.domains", domains: ["d"] });
    let revision = 1;
    store.onSnapshot({ type: "render.snapshot", domainId: "d", revision, zIndex: 0,
      roots: [node("root", [node("a"), node("b")])] });
    render();
    const patch = ops => {
      const outcome = store.onPatch({ type: "render.patch", domainId: "d", baseRevision: revision, revision: ++revision, ops });
      if (outcome.kind !== "accepted") throw outcome.cause;
      render();
    };
    const root = document.body.firstElementChild;
    const [a, b] = root.children;
    a.setAttribute("alpha", "0");
    patch([{ op: "update", key: "a", attrs: { set: { elapsed: "3" } } },
      { op: "update", key: "b", data: { set: { tick: 1 } } }]);
    projector.deliverRenderEvent({ sessionId: "s", subsystemKey: "game", generation: 1,
      domainId: "d", targetKey: "a", name: "hit", data: {} });
    root.insertBefore(b, a);
    patch([{ op: "insert", parentKey: "root", beforeKey: null, node: node("c") }]);
    patch([{ op: "remove", key: "c" }]);
    const state = [...root.children].map(el => [el.getAttribute("name"), el.getAttribute("alpha")]);
    projector.teardown();
    return { log, state };
  });
  await page.close();
  assert.deepEqual(result.state, [["a", "255"], ["b", "255"]]);
  assert.ok(result.log.some(row => row[0] === "hit" && row[1] === "255" && row[2] === "3"));
  return result;
}
try {
  const current = await exercise(".");
  if (process.argv[2]) assert.deepEqual(current, await exercise(process.argv[2]));
  console.log(JSON.stringify({ browser: browser.version(), compared: !!process.argv[2], ...current }));
} finally {
  await browser.close();
}
