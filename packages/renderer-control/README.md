# `@loomrealm/renderer-control`

Transport-independent LoomRealm Renderer Control v2 protocol mechanics.

The package implements the frozen current-v2 Main and Renderer peers: exact hello/current-Snapshot validation, connection-local monotonicity, retirement and latest-state publication. The v2 authority snapshot contains current Session, Runtime, Frame stack and DataAuthority facts; the removed v1 `InputTarget` field is rejected as an extra field.

Renderer Control v2 publishes the current Data profile as an opaque identity. The current cohort uses `loomrealm.renderer-data/3`; changing that deployment identity does not change the Control v2 wire schema.

The root API intentionally exposes only the protocol types and asymmetric peer constructors. Validators, profile errors and encoding mechanics remain package-private.

Current references:

- [Main ⇄ Renderer Control Protocol v2](../../doc/15-contracts/main-renderer-control-v2.md)
- [Renderer Data Profile v3](../../doc/15-contracts/renderer-data-profile-v3.md)
- [Contract index](../../doc/15-contracts/README.md)

The [v1 contract](../../doc/15-contracts/main-renderer-control-v1.md) and [ADR 0027](../../doc/decisions/0027-freeze-renderer-control-v1-preimplementation.md) are historical provenance only. They do not describe the current package API or deployment.
