const reserved = new Set([
  "_lr", "packs", "indexes", "installation-index.json", "installation-launch.json", "generation.json",
  "service-worker.js", "window.js", "session-worker.js", "worker-runner.js", "index.html",
]);

function requireRecord(value, names) {
  if (!value || typeof value !== "object" || Array.isArray(value) ||
      Object.keys(value).some(key => !names.includes(key))) throw new TypeError("Invalid PWA shell options");
}

// Both the routes and recovery copy are part of the worker generation. They
// must be available even if neither the network nor the cached shell works.
export function validateProductShell(shell = {}) {
  requireRecord(shell, ["routes", "recovery"]);
  const { routes = [], recovery = {} } = shell;
  requireRecord(recovery, ["lang", "failed", "trial", "repair", "retry", "local", "runTrial", "restart"]);
  if (!Array.isArray(routes) || Object.values(recovery).some(value => typeof value !== "string" || !value.trim())) {
    throw new TypeError("Invalid PWA shell options");
  }
  const paths = new Set();
  for (const route of routes) {
    if (typeof route !== "string" || !route || /[?#\\\x00-\x1f]/.test(route) || route.startsWith("/") ||
        route.includes("//")) throw new TypeError("Invalid PWA navigation route");
    const parts = route.split("/").map(decodeURIComponent);
    if (reserved.has(parts[0].toLowerCase()) || parts.some(part => part === "." || part === ".." || /[/\\\x00-\x1f]/.test(part))) {
      throw new TypeError("Reserved or unsafe PWA navigation route");
    }
    const url = new URL(route, "https://product.invalid/scope/");
    if (!url.href.startsWith("https://product.invalid/scope/")) throw new TypeError("Invalid PWA navigation route");
    const path = url.pathname.slice("/scope/".length);
    if (!path || paths.has(path)) throw new TypeError("Empty or duplicate PWA navigation route");
    paths.add(path);
  }
  return { routes: [...paths], recovery };
}
