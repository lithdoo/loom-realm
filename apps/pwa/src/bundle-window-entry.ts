import { handshake } from "./service-worker-gate.js";
import { bundlePath, digest, encode, launchPath, parseLaunch } from "./offline-format.mjs";
import { checkResponse, download, verifyShell } from "./offline-shell.js";
import {
  change, directory, generation, identity, inspect, lockPrefix, maintenance, scope, sourceFor, usageLock, verified,
  type Binding, type Snapshot,
} from "./offline-store.js";
import { listInstallations } from "./installation-store.js";
import { moduleDirectoryPath } from "./base-path.js";
import type { PwaInstallationBundleV1 } from "./installation-bundle.js";
import { ensurePwaBundle, installPwaBundleRecord, reusablePwaInstallation } from "./installer.js";
import { startPwaProduct } from "./window-product.js";

interface PwaInstallationBundleFileV1 {
  readonly formatVersion: 1;
  readonly bundleId: string;
  readonly gameEntryText: string;
  readonly launchManifestText: string;
  readonly presentation: unknown;
  readonly executables: readonly {
    readonly logicalModule: string;
    readonly mime: "text/javascript" | "application/javascript";
    readonly source: string;
    readonly contentVersion: string;
  }[];
  readonly content: readonly {
    readonly databasePath: string;
    readonly kind: "record" | "group" | "resource";
    readonly namespace: string;
    readonly key: string;
    readonly mime: string;
    readonly encoding: "base64";
    readonly body: string;
  }[];
}

function decodeBlob(body: string, mime: string): Blob {
  const binary = atob(body);
  const buffer = new ArrayBuffer(binary.length);
  const bytes = new Uint8Array(buffer);
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  return new Blob([buffer], { type: mime });
}

function storageKey(bundleId: string): string {
  return "loomrealm-pwa-installation-v1:" + (moduleDirectoryPath() || "/") + ":" + bundleId;
}

async function loadBundle(snapshot: Snapshot, signal: AbortSignal): Promise<{
  readonly bundleId: string;
  readonly presentation: unknown;
  readonly bundle: PwaInstallationBundleV1;
}> {
  const launch = await inspect(snapshot);
  const file = launch.offlineRelease?.bundle;
  const timeout = new AbortController();
  let timer: ReturnType<typeof setTimeout>;
  const progress = () => {
    clearTimeout(timer);
    timer = setTimeout(() => timeout.abort(), 30000);
  };
  progress();
  const { bytes } = await download(bundlePath, "application/json", file?.bytes ?? 768 * 1024 * 1024,
    AbortSignal.any([signal, timeout.signal, AbortSignal.timeout(900000)]), progress).finally(() => clearTimeout(timer));
  if (file && (file.bytes !== bytes.byteLength || file.sha256 !== await digest(bytes))) throw Error("Bundle digest mismatch");
  const value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)) as PwaInstallationBundleFileV1;
  if (value.bundleId !== launch.bundleId || JSON.stringify(value.presentation) !== JSON.stringify(launch.presentation)) {
    throw Error("PWA launch and bundle disagree");
  }
  {
    // The builder writes {"bundleId":"...",<payload members>} + LF. Replace
    // the verified prefix in place to hash G + NUL + JSON.stringify(payload).
    const prefix = encode('{"bundleId":"' + launch.bundleId + '",');
    const original = new Uint8Array(bytes);
    if (!prefix.every((byte: number, i: number) => original[i] === byte) || original.at(-1) !== 10) throw Error("Invalid bundle envelope");
    const head = encode(snapshot.G + "\0{");
    const start = prefix.length - head.length;
    original.set(head, start);
    if ("loomrealm-pwa-sha256-" + await digest(original.subarray(start, -1)) !== launch.bundleId) throw Error("Invalid PWA bundle identity");
  }
  if (value.formatVersion !== 1) throw new Error("Unsupported PWA installation bundle version");
  if (typeof value.bundleId !== "string" || value.bundleId.length === 0) throw new Error("PWA installation bundle identity unavailable");
  if (typeof value.gameEntryText !== "string" || typeof value.launchManifestText !== "string") {
    throw new Error("PWA installation bundle manifests unavailable");
  }
  if (!Array.isArray(value.executables) || !Array.isArray(value.content)) {
    throw new Error("PWA installation bundle entries unavailable");
  }
  return Object.freeze({
    bundleId: value.bundleId,
    presentation: value.presentation,
    bundle: Object.freeze({
      formatVersion: 1 as const,
      gameEntryText: value.gameEntryText,
      launchManifestText: value.launchManifestText,
      content: Object.freeze(value.content.map((entry) => {
        if (entry.encoding !== "base64" || typeof entry.databasePath !== "string") throw new Error("Unsupported PWA Content encoding");
        return Object.freeze({
          databasePath: entry.databasePath,
          kind: entry.kind,
          namespace: entry.namespace,
          key: entry.key,
          mime: entry.mime,
          body: decodeBlob(entry.body, entry.mime),
        });
      })),
      executables: Object.freeze(value.executables.map((entry) => Object.freeze({
        logicalModule: entry.logicalModule,
        mime: entry.mime,
        body: new Blob([entry.source], { type: entry.mime }),
      }))),
    }),
  });
}


function request(controller: ServiceWorker, type: string) {
  const requestId = crypto.randomUUID();
  const { port1, port2 } = new MessageChannel();
  return new Promise<Record<string, unknown>>((resolve, reject) => {
    const timer = setTimeout(() => { port1.close(); reject(Error("PWA binding timeout")); }, type.endsWith("binding") ? 5000 : 22000);
    port1.onmessage = ({ data }) => {
      clearTimeout(timer);
      port1.close();
      if (controller !== navigator.serviceWorker.controller || data?.requestId !== requestId || data?.version !== 1) {
        reject(Error("Missing PWA document binding"));
      } else resolve(data);
    };
    controller.postMessage({ type, requestId, version: 1 }, [port2]);
  });
}

async function readLaunchIdentity(controller: ServiceWorker, signal: AbortSignal) {
  const reply = await request(controller, "loomrealm.pwa.offline-binding");
  const response = await fetch(scope + launchPath, { cache: "no-store", signal });
  checkResponse(response, "application/json");
  const raw = await response.text();
  const { value, D, L } = await parseLaunch(raw, scope);
  const state = await directory();
  const binding = Object.values(state.clients).find(doc => doc.attempt === reply.attempt);
  if (!binding || binding.raw !== raw || binding.revocation !== state.revocation || binding.G !== generation ||
      reply.G !== generation || reply.mode !== binding.mode || reply.R !== value.offlineRelease?.release ||
      Object.keys(reply).length !== (reply.R ? 8 : 7) || reply.D !== D || reply.L !== L) throw Error("PWA document mismatch");
  await inspect(binding);
  return { binding, value };
}

async function install(snapshot: Snapshot, signal: AbortSignal) {
  const source = await sourceFor(snapshot);
  return navigator.locks.request(lockPrefix + source.bundleId, { signal }, async () => {
    if (snapshot.installation && await verified(snapshot)) return snapshot;
    for (const record of await listInstallations()) {
      if (record.state !== "complete" || record.sourceV1?.bundleId !== source.bundleId) continue;
      const candidate = { ...snapshot, installation: identity(record) };
      if (await verified(candidate)) return candidate;
    }
    const loaded = await loadBundle(snapshot, signal);
    const record = await installPwaBundleRecord(loaded.bundle, signal, source);
    const installed = { ...snapshot, installation: identity(record) };
    if (!await verified(installed)) throw Error("PWA publication verification failed");
    return installed;
  });
}

async function commit(snapshot: Snapshot, binding: Binding, valid: () => boolean, update = false) {
  await verifyShell(snapshot);
  await navigator.locks.request(maintenance, { mode: "shared" }, async () => {
    if (!await verified(snapshot)) throw Error("PWA installation expired");
    await change(state => {
      if (!valid() || state.revocation !== binding.revocation || state.digest !== snapshot.D ||
          !Object.values(state.clients).some(doc => doc.attempt === binding.attempt)) throw Error("Stale PWA confirmation");
      if (update) {
        state.permitted = snapshot;
        state.pending = snapshot;
      } else {
        if (state.good?.D !== snapshot.D) state.previous = state.good?.G === generation ? state.good : undefined;
        state.good = snapshot;
        delete state.pending;
        delete state.permitted;
      }
    });
    if (valid() && !update) document.documentElement.dataset.loomrealmOffline = "confirmed";
  });
}

async function requestUpdate(target: Snapshot, signal: AbortSignal) {
  const registration = await navigator.serviceWorker.getRegistration(scope);
  if (registration?.scope !== new URL(scope, location.origin).href) throw Error("PWA registration changed");
  await registration.update();
  const worker = registration.installing ?? registration.waiting;
  if (!worker) throw Error("PWA runtime update unavailable");
  if (worker.state === "installing") {
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(30000)]);
    await new Promise<void>((resolve, reject) => {
      const check = () => {
        if (worker.state === "installing" && !deadline.aborted) return;
        worker.removeEventListener("statechange", check);
        deadline.removeEventListener("abort", check);
        if (deadline.aborted || worker.state !== "installed") reject(Error("PWA update did not install"));
        else resolve();
      };
      deadline.addEventListener("abort", check);
      worker.addEventListener("statechange", check);
      check();
    });
  }
  if (registration.waiting !== worker || (await handshake(worker, 5000, () => new MessageChannel())).generation !== target.G) {
    throw Error("Waiting PWA runtime mismatch");
  }
}

async function offerUpdate(controller: ServiceWorker, binding: Binding, signal: AbortSignal) {
  const { pending } = await directory();
  if (signal.aborted || !pending || pending.G === generation) return;
  const launch = await inspect(pending);
  const button = document.createElement("button");
  button.textContent = "下载更新 (" + Math.ceil(launch.offlineRelease!.bundle.bytes / 1048576) + " MiB)";
  button.style.cssText = "position:fixed;right:1em;bottom:1em;z-index:2147483647";
  document.body.append(button);
  signal.addEventListener("abort", () => button.remove(), { once: true });
  button.onclick = async () => {
    button.disabled = true;
    try {
      const reply = await request(controller, "loomrealm.pwa.prepare-update");
      const candidate = (await directory()).pending;
      if (!candidate?.cache || candidate.D !== pending.D || reply.D !== candidate.D) throw Error("PWA update changed");
      const target = await install(candidate, signal);
      await commit(target, binding, () => !signal.aborted && controller === navigator.serviceWorker.controller, true);
      await requestUpdate(target, signal);
      button.textContent = "更新已下载，请关闭所有游戏窗口后重开";
    } catch (cause) {
      console.warn("Update deferred", cause);
      button.textContent = "重试更新";
      button.disabled = false;
    }
  };
}

async function hold(name: string, signal: AbortSignal) {
  await new Promise<void>((resolve, reject) => {
    void navigator.locks.request(name, { signal, mode: "shared" }, () => {
      signal.throwIfAborted();
      resolve();
      return new Promise<void>(release => signal.addEventListener("abort", () => release(), { once: true }));
    }).catch(reject);
  });
}

let documentInstallation: string | undefined;
startPwaProduct(async (expected, signal) => {
  const controller = navigator.serviceWorker.controller;
  if (!controller || expected !== generation) {
    void navigator.serviceWorker.getRegistration(scope).then(reg => reg?.update()).catch(() => {});
    throw Error("PWA runtime changed. Close all windows and retry online.");
  }
  const { binding, value } = await readLaunchIdentity(controller, signal);
  if (!value.offlineRelease) {
    const key = storageKey(value.bundleId);
    if (documentInstallation && (await directory()).highest) throw Error("PWA release changed. Reopen the product.");
    let installed = await reusablePwaInstallation(documentInstallation ?? localStorage.getItem(key));
    if (documentInstallation && !installed) throw Error("Previous PWA installation unavailable");
    if (!installed) {
      const loaded = await loadBundle(binding, signal);
      installed = await ensurePwaBundle(loaded.bundle, localStorage.getItem(key));
      localStorage.setItem(key, installed.installationId);
    }
    documentInstallation = installed.installationId;
    return { installationId: installed.installationId, presentation: value.presentation };
  }
  if (location.search === "?lr-local=1" || location.search === "?lr-trial=1") history.replaceState(null, "", location.pathname);
  await hold(lockPrefix + binding.attempt, signal);
  const local = binding.mode === "local" || binding.mode === "trial";
  const pinned = local || !!documentInstallation;
  if (documentInstallation && binding.installation?.installationId !== documentInstallation) throw Error("Installation binding changed");
  const selected = pinned ? binding : await install(binding, signal);
  if (pinned && !await verified(selected)) throw Error("Verified PWA installation unavailable");
  signal.throwIfAborted();
  const id = selected.installation!;
  await hold(usageLock(id.installationId), signal);
  await change(state => {
    if (state.revocation !== binding.revocation) throw Error("PWA installation revoked");
    for (const doc of Object.values(state.clients)) {
      if (doc.attempt === binding.attempt) doc.installation = id;
    }
  });
  documentInstallation = id.installationId;
  document.documentElement.dataset.loomrealmOffline = binding.mode;
  if (binding.mode === "local") void offerUpdate(controller, binding, signal).catch(console.warn);
  return { installationId: id.installationId, presentation: value.presentation, release: binding.R,
    confirm: binding.mode === "local" ? undefined : (current: () => boolean) =>
      commit(selected, binding, () => current() && controller === navigator.serviceWorker.controller) };
});
