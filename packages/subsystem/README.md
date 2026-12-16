# @loomrealm/subsystem

Platform-neutral Subsystem author SDK and trusted host integration.

```sh
npm install @loomrealm/subsystem@beta
```

The package exports the author-facing root API and the trusted `host` entry point. See the [Subsystem model](../../doc/10-architecture/subsystem-model.md) and [contract index](../../doc/15-contracts/README.md). This API is Beta.

## Ordered render patches

Use `domain.update({ nodes })` for existing nodes and `domain.replace(state)` for complete scenes. A `RenderDomainPatch` can combine tree edits, attribute and data deltas, and an optional signed safe-integer `zIndex` in one synchronous local commit. Import both `RenderDomainPatch` and its operation type `RenderDomainOperation` from `@loomrealm/subsystem`. Arrays are read in numeric index order.

```ts
domain.patch({
  ops: [
    { op: "insert", parentKey: "panel", beforeKey: null,
      node: { key: "label-42", tag: "ui-label", attrs: {}, data: {}, children: [] } },
    { op: "update", key: "label-42", data: { set: { text: "Ready" } } },
    { op: "move", key: "icon", parentKey: "panel", beforeKey: "label-42" },
    { op: "remove", key: "old-label" },
  ],
});
```

Each operation sees the result of previous operations. A null parent selects the root list. A null anchor appends, otherwise the anchor must be a direct sibling after detaching a moved node. Removing a subtree consumes its keys for this wire domain. Use fresh keys for later insertions. Update deltas set or remove top-level fields. An empty operation list requires `zIndex`. Invalid batches throw `TypeError` and leave state and publication unchanged. A successful call does not acknowledge display. The runtime owns initial and reconnect snapshots, revision continuity and event ordering.
