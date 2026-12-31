import { handshake } from "./service-worker-gate.js";
import { launchPath, parseLaunch, verifyIdentity } from "./offline-format.mjs";
import { checkResponse, verifyShell } from "./offline-shell.js";
import { packDownloader } from "./pack-download.js";
import {
  change, directory, generation, identity, inspect, lockPrefix, maintenance, scope, sourceFor, usageLock, verified,
  type Binding, type Snapshot, type InstallationSource,
} from "./offline-store.js";
import { listInstallations } from "./installation-store.js";
import { installIndex } from "./installer.js";
import { collectInstallationGarbage } from "./offline-gc.js";
import { bindActions, exposeProductShell, observeProduct, publish, report, runTransfer } from "./product-shell.js";
import { navigationAction, navigationUrl } from "./shell-config.js";
import { ShellFailure } from "./shell-failure.js";
import { startPwaProduct } from "./window-product.js";

async function fetchInstallation(snapshot: Snapshot, signal: AbortSignal, source: InstallationSource, transferId: string) {
  const launch = await inspect(snapshot);
  const checkCurrent = async () => {
    signal.throwIfAborted();
    const state = await directory();
    if (launch.offlineRelease ? state.digest !== snapshot.D : !!state.highest) throw new ShellFailure("superseded", "Superseded PWA installation");
  };
  await collectInstallationGarbage(launch.offlineRelease ? launch.bundleId : undefined, checkCurrent);
  const download = packDownloader(signal, checkCurrent);
  const index = await download.index(launch.index);
  return installIndex(index, { signal, transferId, target: launch, write: download.pack, checkCurrent, source });
}

function request(controller: ServiceWorker, type: string, signal: AbortSignal, digest?: string) {
  signal.throwIfAborted();
  const requestId = crypto.randomUUID();
  const { port1, port2 } = new MessageChannel();
  const lifetime = type.endsWith("binding") ? AbortSignal.any([signal, AbortSignal.timeout(5000)]) : signal;
  return new Promise<Record<string, unknown>>((resolve, reject) => {
    const close = () => {
      lifetime.removeEventListener("abort", cancel);
      port1.close();
    };
    const cancel = () => {
      port1.postMessage("cancel");
      close();
      reject(lifetime.reason);
    };
    lifetime.addEventListener("abort", cancel, { once: true });
    port1.onmessage = ({ data }) => {
      close();
      if (controller !== navigator.serviceWorker.controller || data?.requestId !== requestId || data?.version !== 1) {
        reject(Error("Missing PWA document binding"));
      } else if (data.error) reject(new ShellFailure(data.error, "PWA worker request failed"));
      else resolve(data);
    };
    try { controller.postMessage({ type, requestId, version: 1, ...(digest && { digest }) }, [port2]); }
    catch (cause) { close(); reject(cause); }
  });
}

async function readLaunchIdentity(controller: ServiceWorker, signal: AbortSignal) {
  const reply = await request(controller, "loomrealm.pwa.offline-binding", signal);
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

async function install(snapshot: Snapshot, signal: AbortSignal, transferId: string) {
  const source = await sourceFor(snapshot);
  return navigator.locks.request(lockPrefix + source.bundleId, { signal }, async () => {
    if (snapshot.installation && await verified(snapshot)) return snapshot;
    for (const record of await listInstallations()) {
      if (record.state !== "complete" || record.source?.bundleId !== source.bundleId) continue;
      const candidate = { ...snapshot, installation: identity(record) };
      if (await verified(candidate)) return candidate;
    }
    const record = await fetchInstallation(snapshot, signal, source, transferId);
    const installed = { ...snapshot, installation: identity(record) };
    if (!await verified(installed)) throw Error("PWA publication verification failed");
    return installed;
  });
}

async function commit(snapshot: Snapshot, binding: Binding, valid: () => boolean, operation: "confirm" | "download" | "activate" = "confirm") {
  await verifyShell(snapshot);
  await navigator.locks.request(maintenance, { mode: "shared" }, async () => {
    if (!await verified(snapshot)) throw Error("PWA installation expired");
    await change(state => {
      if (!valid() || state.revocation !== binding.revocation || state.digest !== snapshot.D ||
          !Object.values(state.clients).some(doc => doc.attempt === binding.attempt)) throw Error("Stale PWA confirmation");
      if (operation !== "confirm") {
        if (state.pending?.D !== snapshot.D) throw Error("PWA update superseded");
        if (operation === "activate") state.permitted = snapshot;
        state.pending = snapshot;
      } else {
        if (state.good?.D !== snapshot.D) state.previous = state.good?.G === generation ? state.good : undefined;
        state.good = snapshot;
        delete state.pending;
        delete state.permitted;
      }
    });
    if (valid() && operation === "confirm") document.documentElement.dataset.loomrealmOffline = "confirmed";
  });
}

async function requestUpdate(target: Snapshot, signal: AbortSignal) {
  const registration = await navigator.serviceWorker.getRegistration(scope);
  if (registration?.scope !== new URL(scope, location.origin).href) throw Error("PWA registration changed");
  await registration.update();
  const worker = registration.installing ?? registration.waiting;
  if (!worker) throw Error("PWA runtime update unavailable");
  if (worker.state === "installing") {
    const deadline = signal;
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
  const current = () => !signal.aborted && controller === navigator.serviceWorker.controller;
  let candidate: Snapshot | undefined;
  async function refresh() {
    const { pending, digest, good, permitted } = await directory();
    const available = pending && pending.D === digest && pending.D !== binding.D && pending.D !== good?.D &&
      pending.R !== undefined ? pending : undefined;
    const launch = available ? await inspect(available) : undefined;
    let installed = false;
    if (available?.installation && available.cache) {
      try {
        await verifyShell(available, signal);
        installed = !!await verified(available);
      } catch { signal.throwIfAborted(); }
    }
    signal.throwIfAborted();
    candidate = installed || !available ? available : { ...available, installation: undefined };
    publish({ update: available && launch ? Object.freeze({ release: available.R!, packBytes: launch.packBytes,
      changesRuntime: available.G !== generation, status: !installed ? "available" :
        available.G !== generation && permitted?.D === available.D ? "waiting-for-close" : "downloaded" }) : undefined });
  }
  bindActions({
    async check() {
      await request(controller, "loomrealm.pwa.check-update", signal);
      await refresh();
    },
    async download() {
      const selected = candidate;
      if (!selected) throw new ShellFailure("unavailable", "No PWA update available");
      const { bundleId } = await inspect(selected);
      await runTransfer("downloading", bundleId, signal, async (transfer, transferId) => {
        const reply = await request(controller, "loomrealm.pwa.prepare-update", transfer, selected.D);
        const { pending } = await directory();
        if (!pending?.cache || pending.D !== selected.D || reply.D !== pending.D) throw new ShellFailure("superseded", "PWA update changed");
        const target = await install(pending, transfer, transferId);
        await commit(target, binding, () => current() && !transfer.aborted, "download");
      });
      await refresh();
    },
    async activate() {
      const target = candidate;
      if (!target?.installation) throw new ShellFailure("unavailable", "No downloaded PWA update");
      await commit(target, binding, current, "activate");
      signal.throwIfAborted();
      if (target.G === generation) location.assign(navigationUrl(location.href, "lr-trial"));
      else {
        try { await requestUpdate(target, signal); }
        catch (cause) {
          await change(state => {
            if (state.permitted?.D === target.D) delete state.permitted;
          });
          throw cause;
        }
        await refresh();
      }
    },
  }, signal);
  await refresh().catch(cause => { if (!signal.aborted) report("checking", cause); });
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
exposeProductShell();
startPwaProduct(async (expected, signal) => {
  const controller = navigator.serviceWorker.controller;
  if (!controller || expected !== generation) {
    void navigator.serviceWorker.getRegistration(scope).then(reg => reg?.update()).catch(() => {});
    throw Error("PWA runtime changed. Close all windows and retry online.");
  }
  const { binding, value } = await readLaunchIdentity(controller, signal);
  if (!value.offlineRelease) {
    await verifyIdentity(binding.G, value);
    if ((await directory()).highest) throw Error("PWA release changed. Reopen the product.");
  }
  if (navigationAction(new URL(location.href))) history.replaceState(history.state, "", navigationUrl(location.href));
  publish({ mode: binding.mode, release: binding.R });
  await hold(lockPrefix + binding.attempt, signal);
  const local = binding.mode === "local" || binding.mode === "trial";
  const pinned = local || !!documentInstallation;
  if (documentInstallation && binding.installation?.installationId !== documentInstallation) throw Error("Installation binding changed");
  const selected = pinned ? binding : await runTransfer("installing", value.bundleId, signal, (transfer, transferId) => install(binding, transfer, transferId));
  const record = await verified(selected);
  if (!record) throw Error("Verified PWA installation unavailable");
  const { presentation } = record;
  signal.throwIfAborted();
  const id = selected.installation!;
  await hold(usageLock(id.installationId), signal);
  await change(state => {
    if (state.revocation !== binding.revocation || !value.offlineRelease && state.highest) throw Error("PWA installation revoked");
    for (const doc of Object.values(state.clients)) {
      if (doc.attempt === binding.attempt) doc.installation = id;
    }
  });
  documentInstallation = id.installationId;
  if (!value.offlineRelease) return { installationId: id.installationId, presentation };
  document.documentElement.dataset.loomrealmOffline = binding.mode;
  await offerUpdate(controller, binding, signal);
  return { installationId: id.installationId, presentation, release: binding.R,
    confirm: binding.mode === "local" ? undefined : (current: () => boolean) =>
      commit(selected, binding, () => current() && controller === navigator.serviceWorker.controller) };
}, observeProduct);
