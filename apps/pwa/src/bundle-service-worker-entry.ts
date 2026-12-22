import "./service-worker.js";
import { launchLimit, launchPath, indexPath, parseLaunch } from "./offline-format.mjs";
import { download, shellAsset, stage, TransportFailure, verifyShell } from "./offline-shell.js";
import {
  bound, change, directory, generation, inspect, lockPrefix, scope, verified,
  type Binding, type Directory, type Snapshot,
} from "./offline-store.js";
import { listInstallations } from "./installation-store.js";
import { collectOfflineGarbage } from "./offline-gc.js";

const sw = self as unknown as ServiceWorkerGlobalScope;
const base = new URL(scope, sw.location.origin).href;

function errorPage(cause: unknown, trial = false, repair = false) {
  console.warn("PWA navigation stopped", cause);
  const message = trial ? "更新已下载，尚未验证" : "启动失败，请联网完成安装或修复";
  const link = repair ? '<a href="?lr-repair=1">联网修复旧版本并检查更新</a>' : trial ? '<a href="?lr-trial=1">试运行更新</a>' : '<a href="?lr-local=1">使用已验证版本</a>';
  return new Response('<!doctype html><html data-loomrealm-product="failed"><meta charset="utf-8"><p>' +
    message + '</p><a href="./">重试</a> ' + link, { status: 503,
    headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" } });
}

async function usable(snapshot?: Snapshot) {
  if (!snapshot || snapshot.G !== generation) return false;
  try {
    await verifyShell(snapshot);
    return !!await verified(snapshot);
  } catch { return false; }
}

sw.addEventListener("install", event => event.waitUntil((async () => {
  if (sw.registration.scope !== base) throw Error("Unexpected PWA registration scope");
  const state = await directory();
  if (!state.good || state.good.G === generation) return;
  if (!state.permitted || state.digest !== state.permitted.D || !await usable(state.permitted)) {
    throw Error("PWA update not prepared");
  }
})()));

async function probe(signal: AbortSignal): Promise<Snapshot> {
  const { bytes } = await download(launchPath, "application/json", launchLimit,
    AbortSignal.any([signal, AbortSignal.timeout(3000)]));
  const raw = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  const { value, D, L } = await parseLaunch(raw, scope);
  const meta = value.offlineRelease;
  const snapshot: Snapshot = { raw, D, L, G: meta?.generation ?? generation, R: meta?.release };
  if (!meta) {
    if ((await directory()).highest || (await listInstallations()).some(r => r.sourceV2?.scope === scope && r.sourceV2.appId !== null)) {
      throw Error("Cannot downgrade a sealed PWA");
    }
    return snapshot;
  }
  signal.throwIfAborted();
  await change(state => {
    if (state.appId && state.appId !== meta.appId || state.highest > meta.release ||
        state.highest === meta.release && state.digest !== D) throw Error("Stale or conflicting PWA release");
    state.appId = meta.appId;
    state.highest = meta.release;
    state.digest = D;
    if (state.pending?.D !== D) state.pending = snapshot;
  });
  return snapshot;
}

async function prepare(snapshot: Snapshot, signal: AbortSignal) {
  return navigator.locks.request(lockPrefix + "stage", { signal }, async () => {
    const state = await directory();
    if (state.digest !== snapshot.D) throw Error("Superseded PWA release");
    for (const existing of [state.pending, state.good, state.previous, state.permitted]) {
      if (existing?.D !== snapshot.D || !existing.cache) continue;
      try { await verifyShell(existing); return existing; }
      catch { /* Repair by staging a fresh cache. Never mutate a live snapshot. */ }
    }
    const sealed = await stage(snapshot, AbortSignal.any([signal, AbortSignal.timeout(15000)]));
    await change(current => {
      if (current.digest !== sealed.D || current.revocation !== state.revocation) throw Error("Stale PWA candidate");
      current.pending = sealed;
    });
    return sealed;
  });
}

async function bind(event: FetchEvent, snapshot: Snapshot, mode: Binding["mode"], revision: number) {
  const { request, resultingClientId: id } = event;
  const launch = await inspect(snapshot);
  const response = mode === "plain" ? await fetch(request) :
    await shellAsset(snapshot, launch.offlineRelease!.required.find(f => f.path === "index.html")!);
  request.signal.throwIfAborted();
  await change(state => {
    if (state.revocation !== revision || snapshot.G !== generation ||
        mode === "plain" && state.highest || mode === "online" && state.digest !== snapshot.D ||
        mode === "local" && ![state.good, state.previous].some(r => r?.D === snapshot.D) ||
        mode === "trial" && (state.permitted?.D !== snapshot.D || state.digest !== snapshot.D || state.trialUsed === snapshot.D)) {
      throw Error("Expired PWA navigation");
    }
    if (mode === "trial") state.trialUsed = snapshot.D;
    state.clients[id] = { ...snapshot, mode, revocation: revision, attempt: crypto.randomUUID(), created: Date.now() };
  });
  return response;
}

async function local(event: FetchEvent, trial = false) {
  const state = await directory();
  for (const snapshot of trial ? [state.permitted] : [state.good, state.previous]) {
    if (snapshot && await usable(snapshot)) return bind(event, snapshot, trial ? "trial" : "local", state.revocation);
  }
  return errorPage("No confirmed PWA release",
    !trial && state.permitted?.G === generation && state.trialUsed !== state.permitted.D,
    state.good?.G === generation && !!state.pending && state.pending.G !== generation);
}

// An unusable old shell cannot display the update prompt. Only the explicit
// recovery navigation may release its protection, never an install event.
async function repair(event: FetchEvent) {
  const target = await probe(event.request.signal);
  const state = await directory();
  if (target.G === generation || state.good?.G !== generation || state.pending?.D !== target.D) {
    throw Error("PWA repair target changed");
  }
  for (const old of [state.good, state.previous]) {
    if (!old || old.G !== generation) continue;
    // Storage errors propagate. Only a missing cache or verified invalid
    // installation can authorize repair without the old Window.
    if (old.cache && await caches.has(old.cache) && await verified(old)) {
      const cache = await caches.open(old.cache);
      const files = (await inspect(old)).offlineRelease!.required;
      const present = await Promise.all(files.map(file => cache.match(scope + file.path)));
      if (present.every(Boolean)) throw Error("Old PWA release still present");
    }
  }
  await change(current => {
    if (current.digest !== target.D || current.revocation !== state.revocation ||
        current.good?.D !== state.good?.D || current.previous?.D !== state.previous?.D) throw Error("PWA repair superseded");
    current.revocation++;
    delete current.good;
    delete current.previous;
  });
  await sw.registration.update();
  return new Response('<!doctype html><meta charset="utf-8">请关闭所有游戏窗口后联网重新打开。', {
    headers: { "Content-Type": "text/html", "Cache-Control": "no-store" },
  });
}

async function navigate(event: FetchEvent, query: string) {
  if (!event.resultingClientId) throw Error("Missing PWA document identity");
  if (query === "?lr-repair=1") return repair(event);
  if (query) return local(event, query === "?lr-trial=1");
  const signal = event.request.signal;
  const initial = await directory();
  try {
    const snapshot = await probe(signal);
    if (!snapshot.R) return bind(event, snapshot, "plain", initial.revocation);
    if (snapshot.G !== generation) {
      if (!initial.good) void sw.registration.update().catch(() => {});
      return local(event);
    }
    return bind(event, await prepare(snapshot, signal), "online", initial.revocation);
  } catch (cause) {
    if (signal.aborted || !(cause instanceof TransportFailure)) throw cause;
    return local(event);
  }
}

sw.addEventListener("message", event => {
  const source = event.source;
  const data = event.data;
  const port = event.ports[0];
  if (!source || !("id" in source) || source.type !== "window" || !source.url.startsWith(base) || !port ||
      !data || data.version !== 1 || typeof data.requestId !== "string" || Object.keys(data).length !== 3 ||
      !["loomrealm.pwa.offline-binding", "loomrealm.pwa.prepare-update"].includes(data.type)) return;
  event.waitUntil((async () => {
    const state = await directory();
    const binding = bound(state, source.id);
    const { G, D, L, R, mode, attempt } = binding;
    await inspect(binding);
    if (data.type === "loomrealm.pwa.prepare-update") {
      if (!state.pending || state.pending.G === generation) throw Error("Missing PWA update");
      const staged = await prepare(state.pending, AbortSignal.timeout(20000));
      port.postMessage({ version: 1, requestId: data.requestId, D: staged.D });
    } else {
      port.postMessage({ version: 1, requestId: data.requestId, G, mode, attempt, D, L, ...(R ? { R } : {}) });
    }
  })().catch(() => port.postMessage(null)).finally(() => port.close()));
});

async function asset(event: FetchEvent, path: string, query: string) {
  const state = await directory();
  const key = path + query;
  const worker = path === "session-worker.js" || path === "worker-runner.js";
  if (!event.clientId || !state.clients[event.clientId]) {
    if (path === launchPath || worker && (query || state.highest) ||
        state.highest && [state.good, state.previous, state.pending].some(s => s?.cache && path === "window.js")) throw Error("Unbound PWA request");
    if (!event.clientId && /\.(?:png|ico|webmanifest|json)$/.test(path)) {
      return unboundIcon(state, key, event.request);
    }
    return fetch(event.request);
  }
  const binding = bound(state, event.clientId);
  const launch = await inspect(binding);
  if (key === launchPath) return new Response(binding.raw, {
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
  });
  if (binding.mode === "plain") return fetch(event.request);
  if (worker) {
    // Runner's same-origin Content client requires a query-free realm. Its
    // constructor must come from the Session client bound on the preceding fetch.
    const session = path === "session-worker.js";
    const owner = await sw.clients.get(event.clientId);
    if (event.request.destination !== "worker" || query !== (session ? "?lr=" + binding.R : "") ||
        (session ? owner?.type !== "window" : owner?.url !== base + "session-worker.js?lr=" + binding.R)) {
      throw Error("Wrong PWA worker release");
    }
  }
  const file = launch.offlineRelease!.required.find(f => f.path === (worker ? path : key));
  if (!file) {
    if (worker || path === launchPath || launch.offlineRelease!.required.some(f => f.path.split("?")[0] === path)) throw Error("Undeclared PWA script");
    return fetch(event.request);
  }
  const response = await shellAsset(binding, file);
  if (worker && event.resultingClientId) await change(current => {
    current.clients[event.resultingClientId] = bound(current, event.clientId);
  });
  return response;
}

async function unboundIcon(state: Directory, key: string, request: Request) {
  const variants = new Map<string, { snapshot: Snapshot; file: import("./offline-store.js").Asset }>();
  for (const snapshot of [state.good, state.previous, ...Object.values(state.clients)]) {
    if (!snapshot?.cache || snapshot.G !== generation) continue;
    const file = (await inspect(snapshot)).offlineRelease!.required.find(f => f.path === key);
    if (file) variants.set(file.sha256, { snapshot, file });
  }
  if (variants.size > 1) throw Error("Ambiguous unbound PWA asset");
  if (!variants.size) return fetch(request);
  const [{ snapshot, file }] = variants.values();
  return shellAsset(snapshot, file);
}

sw.addEventListener("fetch", event => {
  const { request } = event;
  if (!request.url.startsWith(base) || request.method !== "GET" || request.headers.has("range")) return;
  const url = new URL(request.url);
  const path = url.pathname.slice(scope.length);
  if (path.startsWith("_lr/") || path.startsWith("packs/") ||
      [indexPath, "service-worker.js", "generation.json"].includes(path)) return;
  if (request.mode === "navigate") {
    if ((path === "" || path === "index.html") && ["", "?lr-local=1", "?lr-trial=1", "?lr-repair=1"].includes(url.search)) {
      const navigation = navigate(event, url.search).catch(error => errorPage(error));
      event.respondWith(navigation);
      event.waitUntil(navigation.then(() => collectOfflineGarbage(sw)).catch(error => console.warn("Offline GC deferred", error)));
    }
    return;
  }
  event.respondWith(asset(event, path, url.search).catch(() => Response.error()));
});
