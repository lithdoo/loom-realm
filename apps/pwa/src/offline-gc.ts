import { cachePrefix } from "./offline-shell.js";
import { collectDownloads } from "./bundle-checkpoints.js";
import { change, discardIfIdle, lockPrefix, maintenance, scope, type Snapshot } from "./offline-store.js";
import { listInstallations, removeInstallationObjects, removeInstallationRecord, retireInstallation } from "./installation-store.js";

// Never wait for installers or live clients while holding maintenance. A killed
// writer leaves either an unreferenced cache, or a non-publishable installation.
export async function collectOfflineGarbage(sw: ServiceWorkerGlobalScope) {
  await collectDownloads().catch(error => console.warn("PWA download cleanup deferred", error));
  await navigator.locks.request(maintenance, { ifAvailable: true }, async lock => {
    if (!lock) return;
    await navigator.locks.request(lockPrefix + "stage", { ifAvailable: true }, async writer => {
      if (!writer) return;
      const live = new Set((await sw.clients.matchAll({ type: "all", includeUncontrolled: true })).map(c => c.id));
      const locks = await navigator.locks.query();
      const held = new Set(locks.held?.map(l => l.name));
      const references = await change(state => {
        for (const [key, doc] of Object.entries(state.clients)) {
          if (!live.has(key) && Date.now() - doc.created > 60000 && !held.has(lockPrefix + doc.attempt)) {
            delete state.clients[key];
          }
        }
        if (!state.highest || !state.appId || !state.digest) return null;
        return [state.good, state.previous, state.pending, state.permitted, ...Object.values(state.clients)]
          .filter((s): s is Snapshot => !!s);
      });
      if (!references) return;
      const prefix = await cachePrefix();
      for (const name of await caches.keys()) {
        if (name.startsWith(prefix) && !references.some(ref => ref.cache === name)) await caches.delete(name);
      }
      for (const record of await listInstallations()) {
        const source = record.sourceV1;
        if (!source || source.scope !== scope || record.state !== "complete" ||
            references.some(ref => ref.installation?.installationId === record.installationId ||
              !ref.installation && ref.L === source.launchCoreHash)) continue;
        await navigator.locks.request(lockPrefix + source.bundleId, { ifAvailable: true }, async owner => {
          if (!owner) return;
          await discardIfIdle(record, async () => {
            const retired = await retireInstallation(record.installationId);
            if (!retired || retired.rootId !== record.rootId || retired.generation !== record.generation) return;
            await removeInstallationObjects(record.rootId);
            await removeInstallationRecord(retired);
          });
        });
      }
    });
  });
}
