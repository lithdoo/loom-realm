# Changelog

All notable user-facing changes are recorded here. LoomRealm follows semantic versioning; pre-release packages use the npm `beta` dist-tag.

## Unreleased

- No unreleased changes yet.

## 0.1.0-beta.1 - 2026-12-11

- Fixed persistent Renderer data comparison overhead after structural patches by converging equal data references without redelivering unchanged data.
- Added Store/Projector regressions for structural updates, data changes, receiver failures, and lifecycle isolation.
- Updated the Desktop and Hostra launcher's ws dependency to 8.23.2 to address GHSA-37g9-w4hg-h9qr.

## 0.1.0-beta.0 - 2026-11-29

- First coordinated Beta of the 19 public `@loomrealm/*` and `@loomrealm-game/*` packages.
- Added the PWA and Hostra-owned Desktop product compositions.
- Qualified Shared State, Session Events, Renderer Data, Runtime Control, game controls, schema forms, and RPG dialogue boundaries.
- Added clean-build package verification, isolated tarball installation, checksums, and a manual Beta release workflow.
