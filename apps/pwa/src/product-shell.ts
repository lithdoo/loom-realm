import {
  abandonDownload, listDownloads, inspectInstallationStorage, requestPersistence, watchInstallation,
  type InstallationProgress,
} from "./installer.js";
import { navigationUrl, type NavigationAction } from "./shell-config.js";
import { failureCode, type FailureCode } from "./shell-failure.js";
import type { ProductPhase } from "./window-product.js";

type Activity = "idle" | "checking" | "installing" | "downloading" | "paused" | "cancelling" | "activating";
export interface ShellUpdate {
  readonly release: number;
  readonly packBytes: number;
  readonly changesRuntime: boolean;
  readonly status: "available" | "downloaded" | "waiting-for-close";
}
interface ShellState {
  readonly phase: ProductPhase;
  readonly activity: Activity;
  readonly mode?: string;
  readonly release?: number;
  readonly progress?: InstallationProgress;
  readonly update?: ShellUpdate;
  readonly failure?: { readonly operation: ProductPhase | Activity; readonly message: string; readonly code: FailureCode };
}
interface UpdateActions {
  check(): Promise<void>;
  download(): Promise<void>;
  activate(): Promise<void>;
}
interface Transfer {
  controller: AbortController;
  paused?: { wait: Promise<void>; resume(): void };
  cancelled?: boolean;
  done: Promise<void>;
  finish(): void;
}

let state: ShellState = Object.freeze({ phase: "starting", activity: "idle" });
let actions: UpdateActions | undefined;
let transfer: Transfer | undefined;
const subscribers = new Set<(state: ShellState) => void>();

function notify(listener: (snapshot: ShellState) => void, snapshot: ShellState) {
  const warn = (error: unknown) => console.warn("PWA shell observer failed", error);
  try { Promise.resolve(listener(snapshot)).catch(warn); } catch (error) { warn(error); }
}

export function publish(patch: Partial<ShellState>) {
  const snapshot = state = Object.freeze({ ...state, ...patch });
  for (const listener of subscribers) {
    // Deliver outside a framework transition. A subscriber can initiate a
    // new operation without interrupting publication or another observer.
    queueMicrotask(() => { if (subscribers.has(listener)) notify(listener, snapshot); });
  }
}

export function report(operation: ProductPhase | Activity, cause: unknown) {
  const code = operation === "presentation-failed" ? "presentation" :
    operation === "failed" && typeof cause === "string" ? "session" : failureCode(cause);
  publish({ failure: Object.freeze({ operation, code, message: cause instanceof Error ? cause.message : String(cause) }) });
}

export function observeProduct(phase: ProductPhase, detail?: unknown) {
  if (phase === "starting") {
    actions = undefined;
    publish({ phase, mode: undefined, release: undefined, update: undefined, progress: undefined, failure: undefined });
  } else {
    publish({ phase });
    if (detail !== undefined && (!state.failure || phase === "presentation-failed")) report(phase, detail);
  }
}

export function bindActions(next: UpdateActions, signal: AbortSignal) {
  signal.throwIfAborted();
  actions = next;
  signal.addEventListener("abort", () => { if (actions === next) actions = undefined; }, { once: true });
}

// Only this document's transfer is interruptible. Pausing releases the
// installation lock and resuming re-enters normal verification and reuse.
export async function runTransfer<T>(activity: "downloading" | "installing", bundleId: string,
  lifetime: AbortSignal, operation: (signal: AbortSignal, transferId: string) => Promise<T>): Promise<T> {
  if (transfer) throw Error("Another PWA transfer is in progress");
  let finish!: () => void;
  const done = new Promise<void>(resolve => { finish = resolve; });
  const transferId = crypto.randomUUID();
  const job: Transfer = { controller: new AbortController(), done, finish };
  transfer = job;
  const wake = () => job.paused?.resume();
  lifetime.addEventListener("abort", wake);
  const unwatch = watchInstallation(progress => publish({ progress: Object.freeze({ ...progress }) }));
  publish({ progress: undefined, failure: undefined });
  try {
    for (;;) {
      lifetime.throwIfAborted();
      job.controller = new AbortController();
      const signal = AbortSignal.any([lifetime, job.controller.signal]);
      publish({ activity });
      try {
        const result = await operation(signal, transferId);
        signal.throwIfAborted();
        return result;
      } catch (cause) {
        if (job.paused) await job.paused.wait;
        lifetime.throwIfAborted();
        if (job.cancelled) {
          await abandonDownload(bundleId, transferId);
          throw new DOMException("PWA transfer cancelled", "AbortError");
        }
        if (!job.controller.signal.aborted) throw cause;
      }
    }
  } catch (cause) {
    if (!lifetime.aborted) report(activity, cause);
    throw cause;
  } finally {
    lifetime.removeEventListener("abort", wake);
    unwatch();
    transfer = undefined;
    job.finish();
    if (activity === "installing") publish({ activity: "idle" });
  }
}

async function update(operation: keyof UpdateActions, activity: Activity) {
  if (!actions || state.activity !== "idle") throw Error("PWA action unavailable");
  const current = actions;
  publish({ activity, failure: undefined });
  try { await current[operation](); }
  catch (cause) {
    if (actions === current && !state.failure) report(activity, cause);
    throw cause;
  } finally {
    if (!transfer) publish({ activity: "idle" });
  }
}

function navigate(action?: NavigationAction) {
  location.assign(navigationUrl(location.href, action));
}

const api = Object.freeze({
  getState: () => state,
  subscribe(listener: (snapshot: ShellState) => void) {
    if (typeof listener !== "function") throw TypeError("Expected PWA shell listener");
    subscribers.add(listener);
    notify(listener, state);
    return () => { subscribers.delete(listener); };
  },
  checkForUpdate: () => update("check", "checking"),
  downloadUpdate: () => update("download", "downloading"),
  activateUpdate: () => update("activate", "activating"),
  pause() {
    const job = transfer;
    if (!job || job.paused || job.cancelled) return false;
    let resume!: () => void;
    const wait = new Promise<void>(resolve => { resume = resolve; });
    job.paused = { wait, resume };
    job.controller.abort();
    publish({ activity: "paused" });
    return true;
  },
  resume() {
    const job = transfer;
    if (!job?.paused || job.cancelled) return false;
    job.paused.resume();
    job.paused = undefined;
    return true;
  },
  async cancel() {
    const job = transfer;
    if (!job) return false;
    job.cancelled = true;
    job.controller.abort();
    job.paused?.resume();
    publish({ activity: "cancelling" });
    await job.done;
    return true;
  },
  retry: () => navigate(),
  useLocal: () => navigate("lr-local"),
  requestRollback: () => navigate("lr-previous"),
  repair: () => navigate("lr-repair"),
  installLatest: () => navigate("lr-update"),
  listDownloads,
  discardDownload: (bundleId: string) => abandonDownload(bundleId),
  inspectStorage: inspectInstallationStorage,
  requestPersistence,
});

declare global {
  interface Window { readonly loomrealmPwa: typeof api }
}

export function exposeProductShell() {
  Object.defineProperty(window, "loomrealmPwa", { value: api });
  window.dispatchEvent(new Event("loomrealm-pwa-ready"));
}
