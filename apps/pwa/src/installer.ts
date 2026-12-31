import { discardIfIdle, indexHash, lockPrefix, maintenance as INSTALLATION_LOCK, revoke, scope, type InstallationSource } from "./offline-store.js";
import { indexPwaExecutableStreamV1 } from "@loomrealm/game-launcher-pwa";
import { planInstallation, validateStructuredStream, validateStructuredContent } from "./installation-plan.mjs";
import { serializePwaPublicManifestV1 } from "./content-manifest.js";
import { openPackStore, verifyRange, type Pack, type WritePack } from "./pack-store.js";
import { splitContent } from "./content-buckets.js";
import { addBytes, digest } from "./offline-format.mjs";
import { TransportFailure } from "./offline-shell.js";
import {
  getInstallation,
  listInstallations,
  publishInstallation,
  stageInstallation,
  getInstallationMetadata,
  type InstallationMetadata,
  readInstallationObject,
  discardInstallation,
  retireInstallation,
  type PwaInstallationRecord,
  type StoredContentIndexEntry,
  type StoredObjectRef,
} from "./installation-store.js";

const encoder = new TextEncoder();
const fatalDecoder = new TextDecoder("utf-8", { fatal: true });

export type StoragePersistence = "granted" | "denied" | "unavailable";

export async function inspectInstallationStorage() {
  // Either advisory API can be absent, throw synchronously or reject.
  let estimate: StorageEstimate = {};
  let persisted: boolean | undefined;
  try { estimate = await navigator.storage?.estimate?.() ?? {}; } catch { /* unknown */ }
  try { persisted = await navigator.storage?.persisted?.(); } catch { /* unknown */ }
  const persistence: StoragePersistence = persisted === undefined ? "unavailable" : persisted ? "granted" : "denied";
  return Object.freeze({ estimate, persistence });
}

export async function requestPersistence(): Promise<StoragePersistence> {
  if (!navigator.storage?.persist) return "unavailable";
  return await navigator.storage.persist() ? "granted" : "denied";
}

export interface InstallationProgress {
  logicalBytes: number;
  packBytes: number;
  verifiedBytes: number;
  reusableBytes: number;
  estimatedDownloadBytes: number;
  estimatedStorageBytes: number;
  downloadedBytes: number;
  writtenBytes: number;
  availableBytes?: number;
  completed: number;
  total: number;
}

type Observer = (progress: Readonly<InstallationProgress>) => void;
const observers = new Set<Observer>();

export function watchInstallation(listener: Observer) {
  observers.add(listener);
  return () => { observers.delete(listener); };
}
function report(progress: InstallationProgress) {
  const event = Object.freeze({ ...progress });
  for (const listener of observers) {
    try { listener(event); } catch (cause) { console.warn("Installation observer failed", cause); }
  }
}

export async function listDownloads() {
  const downloads = (await listInstallations()).flatMap(row =>
    row.state === "staging" && row.resume?.scope === scope ? [row.resume.bundleId] : []);
  return Object.freeze([...new Set(downloads)]);
}

export async function abandonDownload(bundleId: string, transferId?: string): Promise<boolean> {
  if (typeof bundleId !== "string" || !/^loomrealm-pwa-v3-[a-f0-9]{64}$/.test(bundleId)) {
    throw new TypeError("Invalid PWA bundle identity");
  }
  // Cancelling a waiter or an old paused tab must not interrupt a writer that
  // took over the same transfer. The installation lock order matches install().
  return navigator.locks.request(lockPrefix + bundleId, { ifAvailable: true }, async lock => {
    if (!lock) return false;
    return navigator.locks.request(INSTALLATION_LOCK, { mode: "shared" }, async () => {
      let discarded = false;
      for (const record of await listInstallations()) {
        if (record.state !== "staging" || record.resume?.scope !== scope || record.resume.bundleId !== bundleId ||
            transferId !== undefined && record.resume.transferId !== transferId) continue;
        await discardInstallation(record);
        discarded = true;
      }
      return discarded;
    });
  });
}

type ContentRef = Exclude<StoredContentIndexEntry, { kind: "manifest" }>;
type ExecutableRef = StoredObjectRef & { logicalModule: string };

export interface InstallationIndex {
  version: 3;
  gameEntryText: string;
  launchManifestText: string;
  presentation: unknown;
  packs: Pack[];
  content: ContentRef[];
  executables: ExecutableRef[];
}

interface InstallOptions {
  signal: AbortSignal;
  write: WritePack;
  source?: InstallationSource;
  transferId?: string;
  target?: Pick<import("./offline-store.js").Launch, "bundleId" | "packBytes" | "index">;
  checkCurrent?: () => Promise<void>;
}

export async function installIndex(index: InstallationIndex, options: InstallOptions) {
  const { signal, source, target } = options;
  signal.throwIfAborted();
  const verified = planInstallation(index);
  const publicManifestText = serializePwaPublicManifestV1(verified.game);
  const plan = { ...verified, publicManifestText, gameBytes: encoder.encode(publicManifestText), manifestBytes: encoder.encode(index.launchManifestText) };
  if (target && target.packBytes !== plan.packBytes) throw Error("PWA pack size mismatch");
  return navigator.locks.request(INSTALLATION_LOCK, { mode: "shared", signal }, async () => {
    await options.checkCurrent?.();
    const previous = target ? (await listInstallations()).filter(row =>
      row.state === "staging" && row.resume?.scope === scope && row.resume.bundleId === target.bundleId) : [];
    const installationId = crypto.randomUUID();
    const rootId = source ? "pool-" + await digest(encoder.encode(JSON.stringify([scope, source.appId]))) : installationId;
    const { estimate, persistence } = await inspectInstallationStorage();
    const packHashes = [...plan.byHash.keys(), await digest(plan.gameBytes), await digest(plan.manifestBytes)];
    const staging: InstallationMetadata = {
      installationId, generation: crypto.randomUUID(), rootId, state: "staging", owner: scope,
      createdAt: Date.now(), persistence, packHashes,
      ...(target && { resume: { scope, bundleId: target.bundleId, transferId: options.transferId ?? crypto.randomUUID() } }),
    };
    // Pin first, then retire stale checkpoints. Reuse verified bytes, never
    // trust an earlier writer's ownership, permissions or list of Pack hashes.
    signal.throwIfAborted();
    await stageInstallation(staging);
    let hasProgress = previous.some(row => row.rootId === rootId);
    try {
      for (const row of previous) {
        try { await discardInstallation(row); }
        catch (error) { console.warn("PWA checkpoint cleanup deferred", error); }
      }
      await new Promise<void>(resolve => setTimeout(resolve, 0));
      signal.throwIfAborted();
      const store = await openPackStore(staging.rootId, signal);
      const missing = await store.missingBytes(index.packs);
      hasProgress ||= missing < plan.packBytes;
      const progress: InstallationProgress = {
        logicalBytes: plan.logicalBytes, packBytes: plan.packBytes, verifiedBytes: 0,
        reusableBytes: 0, estimatedDownloadBytes: missing,
        estimatedStorageBytes: addBytes(missing, plan.gameBytes.length + plan.manifestBytes.length + (target?.index.bytes ?? 0)),
        downloadedBytes: 0, writtenBytes: 0, completed: 0, total: index.packs.length,
        availableBytes: estimate.quota === undefined || estimate.usage === undefined ? undefined : Math.max(0, estimate.quota - estimate.usage),
      };
      report(progress);
      let reused = 0;
      let last = performance.now();
      function transfer(read: number, written: number) {
        progress.downloadedBytes = addBytes(progress.downloadedBytes, read);
        progress.writtenBytes = addBytes(progress.writtenBytes, written);
        const now = performance.now();
        if (now - last >= 100) { report(progress); last = now; }
      }
      for (const pack of plan.byHash.values()) {
        // Another tab may have accepted a newer release during a slow transfer.
        await options.checkCurrent?.();
        const stored = await store.ensure(pack, (p, writer) => options.write(p, writer, transfer));
        for (const ref of pack.refs) {
          signal.throwIfAborted();
          const bytes = await verifyRange(stored, ref);
          if ("kind" in ref && ref.kind !== "resource") {
            if (bytes) validateStructuredContent(ref.kind, bytes);
            else await validateStructuredStream(ref.kind, stored.file.stream(), signal);
          }
        }
        hasProgress = true;
        if (stored.origin === "resumed") reused += pack.size;
        progress.reusableBytes = reused;
        progress.verifiedBytes += pack.size;
        progress.completed++;
        report(progress);
      }
      async function* sources() {
        for (const entry of index.executables) {
          signal.throwIfAborted();
          const bytes = await readInstallationObject(staging.rootId, entry);
          if ("sha256:" + await digest(bytes) !== entry.contentVersion) throw Error("Executable changed");
          yield { logicalModule: entry.logicalModule, contentVersion: entry.contentVersion, source: fatalDecoder.decode(bytes) };
        }
      }
      const graph = await indexPwaExecutableStreamV1(sources());
      const executableIndex = graph.map((entry, i) => ({ ...index.executables[i]!, ...entry }));
      async function manifest(bytes: Uint8Array<ArrayBuffer>): Promise<StoredObjectRef> {
        const hash = await digest(bytes);
        await store.ensure({ hash, size: bytes.length }, async (_, writer) => { await writer.write(bytes); transfer(0, bytes.length); });
        return { pack: hash, offset: 0, contentVersion: "sha256:" + hash, size: bytes.length, mime: "application/json; charset=utf-8" };
      }
      const gameEntry = await manifest(plan.gameBytes);
      const launchManifest = await manifest(plan.manifestBytes);
      const { resume: _, ...meta } = staging;
      const publication: PwaInstallationRecord = {
        ...meta, state: "complete", presentation: index.presentation, gameEntryText: plan.publicManifestText, launchManifestText: index.launchManifestText,
        gameEntry, launchManifest, contentIndex: [{ kind: "manifest", ...gameEntry }, ...plan.entries], executableIndex,
      };
      report(progress);
      const layout = splitContent(publication.contentIndex);
      const complete = source ? { ...publication, source: { ...source, indexHash: indexHash(publication, layout.hashes) } } : publication;
      await options.checkCurrent?.();
      signal.throwIfAborted();
      await publishInstallation(complete, layout);
      return complete;
    } catch (cause) {
      // Published roots are immutable. Only the writer of this staging row may roll it back.
      const resumable = signal.aborted || cause instanceof TransportFailure ||
        cause instanceof DOMException && (cause.name === "TimeoutError" || cause.name === "QuotaExceededError");
      if (target && hasProgress && resumable) throw cause;
      try {
        await discardInstallation(staging);
      } catch (cleanup) {
        throw new AggregateError([cause, cleanup], "Installation cleanup deferred");
      }
      throw cause;
    }
  });
}

export async function reusableFixture(installationId: string | null | undefined): Promise<PwaInstallationRecord | null> {
  if (typeof installationId !== "string" || installationId.length === 0) return null;
  const existing = await getInstallation(installationId);
  if (existing?.state === "complete" && !existing.source &&
      existing.contentIndex.every(e => e.kind === "manifest" || typeof e.databasePath === "string")) return existing;
  return null;
}

export async function uninstallPwaInstallation(installationId: string): Promise<void> {
  return navigator.locks.request(INSTALLATION_LOCK, () => removePwaInstallation(installationId));
}

async function removePwaInstallation(installationId: string): Promise<void> {
  const record = await getInstallationMetadata(installationId);
  if (!record) return;
  const owner = record.owner;
  if (owner && owner !== scope) throw Error("Installation belongs to another product");
  if (record.source) await revoke(installationId);
  if (!await retireInstallation(record, record.state)) return;
  await discardIfIdle(record, () => discardInstallation({ ...record, state: "invalid" }));
}
