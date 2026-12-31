import { cachePrefix } from "./offline-shell.js";
import { change, discardIfIdle, lockPrefix, maintenance, scope, type Snapshot } from "./offline-store.js";
import { type InstallationMetadata, latestInstallation, listInstallations, discardInstallation } from "./installation-store.js";

// Caller holds exclusive maintenance. Keep the row until its root is gone,
// and isolate failures so one locked file cannot block other products.
async function discard(record: InstallationMetadata) {
  try {
    await discardIfIdle(record, () => discardInstallation(record));
  } catch (error) {
    console.warn("PWA installation cleanup deferred", error);
  }
}

async function collectUnpublished(records: readonly InstallationMetadata[], target?: string) {
  for (const record of records) {
    if (record.owner !== scope || record.state === "complete") continue;
    // Only an accepted sealed release can supersede a different candidate.
    // Plain launches have no release fence. Age or a different tab cannot abandon a transfer.
    if (record.state === "staging" && record.resume && (!target || record.resume.scope !== scope || record.resume.bundleId === target)) continue;
    await discard(record);
  }
}

export async function collectInstallationGarbage(target?: string, checkCurrent?: () => Promise<void>) {
  await navigator.locks.request(maintenance, { ifAvailable: true }, async lock => {
    if (!lock) return; // A new install must not queue behind an unrelated transfer.
    // A queued older window must not evict a newer candidate's progress.
    await checkCurrent?.();
    await collectUnpublished(await listInstallations(), target);
  });
}

// Never wait for installers or live clients while holding maintenance. A killed
// writer leaves either an unreferenced cache, or a non-publishable installation.
export async function collectOfflineGarbage(sw: ServiceWorkerGlobalScope) {
  await navigator.locks.request(maintenance, { ifAvailable: true }, async lock => {
    if (!lock) return;
    const records = await listInstallations();
    await collectUnpublished(records);
    await navigator.locks.request(lockPrefix + "stage", { ifAvailable: true }, async writer => {
      if (!writer) return;
      const live = new Set((await sw.clients.matchAll({ type: "all", includeUncontrolled: true })).map(c => c.id));
      const locks = await navigator.locks.query();
      const held = new Set(locks.held?.map(l => l.name));
      const { sealed, references } = await change(state => {
        for (const [key, doc] of Object.entries(state.clients)) {
          if (!live.has(key) && Date.now() - doc.created > 60000 && !held.has(lockPrefix + doc.attempt)) {
            delete state.clients[key];
          }
        }
        const references = [state.good, state.previous, state.pending, state.permitted, ...Object.values(state.clients)]
          .filter((s): s is Snapshot => !!s);
        return { sealed: !!(state.highest && state.appId && state.digest), references };
      });
      if (sealed) {
        const prefix = await cachePrefix();
        for (const name of await caches.keys()) {
          if (name.startsWith(prefix) && !references.some(ref => ref.cache === name)) await caches.delete(name);
        }
      }
      // Plain products have no good pointer. Keep the last complete version
      // for pack reuse while the next version is still downloading.
      const latest = !sealed && latestInstallation(records, scope, null);
      for (const record of records) {
        const source = record.source;
        if (!source || source.scope !== scope || record.state !== "complete" || record === latest ||
            (!sealed && source.appId !== null) ||
            references.some(ref => ref.installation?.installationId === record.installationId ||
              !ref.installation && ref.L === source.launchCoreHash)) continue;
        await navigator.locks.request(lockPrefix + source.bundleId, { ifAvailable: true }, async owner => {
          if (owner) await discard(record);
        });
      }
    });
  });
}
