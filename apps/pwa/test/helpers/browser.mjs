import { isolatedContext } from "./chromium.mjs";

export const productUrl = process.env.LOOMREALM_PWA_URL;
if (!productUrl) throw new Error("LOOMREALM_PWA_URL is required");

export async function openProduct(options = {}) {
  const { beforeGoto, ...contextOptions } = options;
  const context = await isolatedContext({ serviceWorkers: "allow", ...contextOptions });
  const diagnostics = [];
  try {
    const page = await context.newPage();
    page.on("console", (message) => diagnostics.push(`console:${message.type()}:${message.text()}`));
    page.on("pageerror", (error) => diagnostics.push(`pageerror:${error.stack ?? error.message}`));
    if (beforeGoto !== undefined) await beforeGoto({ context, page });
    await page.goto(productUrl, { waitUntil: "domcontentloaded" });
    await page.waitForFunction(() => document.documentElement.dataset.loomrealmProduct === "ready" || document.documentElement.dataset.loomrealmProduct === "failed", null, { timeout: 30_000 });
    const failure = await page.evaluate(() => window.__loomrealmPwa.failure);
    if (failure) throw new Error(`PWA product failed: ${failure}`);
    return { context, page, diagnostics, close: () => context.close() };
  } catch (cause) {
    await context.close();
    throw new Error(`${cause instanceof Error ? cause.message : String(cause)}\n${diagnostics.join("\n")}`);
  }
}

export async function waitForDemo(page) {
  try {
    await page.locator("#loomrealm-demo").waitFor({ state: "attached", timeout: 20_000 });
    await page.waitForFunction(() => document.documentElement.dataset.loomrealmRenderer === "installed", null, { timeout: 20_000 });
  } catch (cause) {
    const snapshot = await page.evaluate(() => ({ state: window.__loomrealmPwa, dataset: { ...document.documentElement.dataset }, body: document.body.innerHTML }));
    throw new Error(`${cause instanceof Error ? cause.message : String(cause)}\n${JSON.stringify(snapshot, null, 2)}`);
  }
}
