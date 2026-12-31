import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { createServer } from "node:http";
import { productBasePath, pathParts } from "../src/product-paths.mjs";
import { assetMime } from "../src/offline-format.mjs";
import { extname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";

const [mode, ...patterns] = process.argv.slice(2);
if (!["suite", "bundle", "staging"].includes(mode) || !patterns.some(arg => !arg.startsWith("-"))) {
  throw new Error("PWA E2E needs a mode and explicit test files");
}
const productBundle = mode === "bundle" || mode === "staging";
const root = fileURLToPath(new URL("..", import.meta.url));
const dist = join(root, "dist", ...(productBundle ? ["staging"] : []));
const bundleBasePath = productBasePath(process.env.LOOMREALM_PWA_BASE_PATH ?? "/");

const server = createServer(async (request, response) => {
  const url = new URL(request.url ?? "/", "http://127.0.0.1");
  const requested = productBundle
    ? url.pathname === bundleBasePath ? `${bundleBasePath.slice(1)}index.html` : url.pathname.slice(1)
    : url.pathname === "/" || !extname(url.pathname) ? "index.html" : url.pathname.slice(1);
  let file;
  try { file = join(dist, ...pathParts(requested)); }
  catch { response.writeHead(403).end(); return; }
  let mime = "application/octet-stream";
  try { mime = assetMime(requested, true); } catch { /* Binary content */ }
  try {
    const info = await stat(file);
    if (!info.isFile()) throw new Error();
    response.writeHead(200, {
      "Content-Type": mime,
      "Content-Length": info.size,
      "Cache-Control": url.pathname === bundleBasePath + "service-worker.js" ? "no-store" : "no-cache",
      "Service-Worker-Allowed": "/",
    });
    if (request.method === "HEAD") response.end(); else createReadStream(file).pipe(response);
  } catch { response.writeHead(404, { "Content-Type": "text/plain" }).end("Not Found"); }
});
await new Promise((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
const address = server.address();
if (address === null || typeof address === "string") throw new Error("PWA test server unavailable");
const child = spawn(process.execPath, ["--test", "--test-concurrency=2", ...patterns], {
  cwd: root,
  stdio: "inherit",
  env: { ...process.env, LOOMREALM_PWA_URL: `http://127.0.0.1:${address.port}${productBundle ? bundleBasePath : "/"}` },
  shell: false,
});
try {
  process.exitCode = await new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", code => resolve(code ?? 1));
  });
} finally {
  const stopped = new Promise(resolve => server.close(resolve));
  server.closeAllConnections();
  await stopped;
}
