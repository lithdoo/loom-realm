# Changelog

All notable user-facing changes are recorded here. LoomRealm follows semantic versioning; pre-release packages use the npm `beta` dist-tag.

## Unreleased

- No unreleased changes yet.

## 0.1.0-beta.11 - 2027-01-02

- `@loomrealm/subsystem` and `@loomrealm/renderer` use less memory during repeated scene changes by compressing the history of removed render keys with recurring numeric patterns. Removed keys remain unavailable for reuse within the same render domain, including after reconnection.
- Closing a render domain releases its node history and indexes. Public APIs and the wire format are unchanged. No application code changes are required.

## 0.1.0-beta.10 - 2027-01-01

- Updated the Desktop and Hostra launcher dependency on `ws` to 8.23.4 for GHSA-8862-65x6-997w and GHSA-25qv-j4h4-x525.
- **Breaking changes.** Upgrade all LoomRealm dependencies together and rebuild both ends of each transport. The new framing, host contracts and PWA Installation V3 do not support mixed versions. Rebuild the shell, Service Worker and assets together and plan a fresh installation.
- Products now decide content budgets, update checks, download and activation timing, persistence requests and presentation. The PWA installer verifies paged indexes and streamed packs, supports pause and resume, and keeps the confirmed installation available when an update fails.
- Desktop, Content, Session Events and Shared State handle cancellation, disconnects and backpressure across large transfers. Reusable controls separate optional settings from input, and multiple forms can share a frame.
- The repository now selects tests by affected capability, shares builds across suites and includes stability cases in `npm run test:regression`. See the [test strategy](doc/30-development/testing.md) for the new commands.

## 0.1.0-beta.9 - 2026-12-23

- `@loomrealm/data` reduces temporary allocations when decoding incoming render patches. Outbound validation, public APIs and the wire format are unchanged. No caller changes are required.

## 0.1.0-beta.8 - 2026-12-22

- **Breaking PWA installation change.** Rebuild the shell, Service Worker and game assets together. Deploy the complete V2 output at a fresh scope outside the old registration. Users need an online installation. Old installations and checkpoints remain on disk and cannot be reused.
- Installation V2 replaces single-file bundles and optional split delivery with a verified index and content-addressed packs. Interrupted downloads resume at pack boundaries. Updates copy verified unchanged packs locally and keep the confirmed version available.
- `@loomrealm/game-launcher-pwa` adds `indexPwaExecutableStreamV1` for indexing one executable source at a time.

## 0.1.0-beta.7 - 2026-12-20

- `game-controls-input` now supports `initial-gamepad-press="emit"` for browsers that hide controllers until the first press. The default baseline, focus rescans and reconnect behavior are unchanged.

## 0.1.0-beta.6 - 2026-12-18

- PWA bundle downloads now retry transient failures with bounded backoff and persist verified progress in 4 MiB blocks. Interrupted installations can resume across browser restarts when storage is available.
- Sealed products can enable `bundleParts: true` to publish an index and content-addressed pieces instead of a second full bundle. Deploy the complete sealed directory and update delivery checks before enabling this mode. Single-file delivery remains the default and supports HTTP range recovery when available.
- The beta.5 installation store and release ordering stay unchanged. Rebuild the PWA and its Service Worker together and increment the release number.

## 0.1.0-beta.5 - 2026-12-17

- The PWA Service Worker now batches concurrent Content lookups and reads only the required index buckets. It reuses a bounded set of OPFS directory handles and verifies each response against the stored length and SHA-256 digest.
- The new installation layout requires an online reinstall. Rebuild the entire PWA with its Service Worker and increase the release number for sealed products. Older local snapshots cannot be used for offline startup or rollback across this upgrade. Previous installations can still occupy storage.
- Bundle inputs, Content URLs and launcher APIs are unchanged. The PWA composition is distributed separately from the npm packages.

## 0.1.0-beta.4 - 2026-12-17

- The generic PWA builder now exports `finalizeOfflineRelease({ product, release, assets })`. Call it after writing the product shell to enable experimental offline cold starts. The builder and browser composition live in `apps/pwa` in the source repository.
- Controlled launches use one network read of `installation-launch.json`. Missing or invalid launch metadata stops startup. Explicit HTTP failures remain visible. Transport failures can reuse a previously verified shell and installation.
- Shell-only updates can reuse installed content. The new runtime changes the bundle identity, so plan for a full installation on the first upgrade. A different Service Worker generation must finish activation before its first trial.

## 0.1.0-beta.3 - 2026-12-16

- `RenderDomain.patch` applies ordered inserts, removals, moves and attribute or data changes in one local commit. Import `RenderDomainPatch` and `RenderDomainOperation` from `@loomrealm/subsystem`. Custom implementations and test doubles of `RenderDomain` need to implement `patch`.
- Render inputs are copied in numeric index order. Custom array methods and iterators cannot bypass validation or reorder the replica. Existing `replace` and `update` calls and the wire protocol remain compatible.
- Subsystem and Renderer reuse unchanged branches during structural edits. Web projection skips unchanged subtrees where ordering and domain metadata permit.
- The PWA installation limits increased to 16,384 entries and 512 MiB total. The per-object limit remains 64 MiB.

## 0.1.0-beta.2 - 2026-12-15

- WebProjector now skips unchanged immutable Render Store branches during attribute and data updates. Structural, ordering, authority and generation changes retain full reconciliation, as do unrecognized root arrays. Public entry points and event and data protocols are unchanged.
- The projector snapshots domain metadata and invalidates its cached baseline on reentrant delivery. Custom elements should leave managed attributes and light DOM to the projector. Updating another branch may leave out-of-band edits untouched.
- Local simulated DOM comparisons measured less projection work for sparse updates. These measurements cover projection only and do not predict game frame rates.
- The PWA coordinates installation and cleanup across same-origin clients, shares installation limits with bundle validation, and reuses installation-local directory handles.
- Holding Select opens responsive controls for fullscreen and persistent shoulder/trigger and face button swaps.

## 0.1.0-beta.1 - 2026-12-11

- Fixed persistent Renderer data comparison overhead after structural patches by converging equal data references without redelivering unchanged data.
- Added Store/Projector regressions for structural updates, data changes, receiver failures, and lifecycle isolation.
- Updated the Desktop and Hostra launcher's ws dependency to 8.23.2 to address GHSA-37g9-w4hg-h9qr.

## 0.1.0-beta.0 - 2026-11-29

- First coordinated Beta of the 19 public `@loomrealm/*` and `@loomrealm-game/*` packages.
- Added the PWA and Hostra-owned Desktop product compositions.
- Qualified Shared State, Session Events, Renderer Data, Runtime Control, game controls, schema forms, and RPG dialogue boundaries.
- Added clean-build package verification, isolated tarball installation, checksums, and a manual Beta release workflow.
