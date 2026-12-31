import { after } from "node:test";
import { chromium } from "playwright";

// Share one Chromium process per test file. Each page still has a fresh
// context so focus, storage, permissions, clocks and input listeners stay local.
let browser;
export async function inputPage(t, options) {
  browser ??= chromium.launch({ headless: true });
  const context = await (await browser).newContext(options);
  t.after(() => context.close());
  return context.newPage();
}

after(async () => { await (await browser)?.close(); });
