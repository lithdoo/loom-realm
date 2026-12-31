import { after } from "node:test";
import { chromium } from "playwright";

// Node isolates files in separate test processes. Share the executable only;
// every test gets its own storage, service workers, network and permissions.
let launching;
export async function isolatedContext(options = {}) {
  if (!launching) {
    launching = chromium.launch({ headless: true }).catch(cause => {
      launching = undefined;
      throw cause;
    });
  }
  const browser = await launching;
  if (!browser.isConnected()) {
    launching = undefined;
    throw Error("Chromium disconnected");
  }
  return browser.newContext(options);
}

after(async () => {
  const browser = await launching;
  await browser?.close();
});
