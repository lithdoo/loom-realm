# @loomrealm/wire

Platform-neutral JSON and JSON-RPC representation primitives for LoomRealm.

```sh
npm install @loomrealm/wire@beta
```

The supported API is exposed from the root export. See the [core module documentation](../../doc/20-modules/core/README.md). This API is Beta.

Use createFramedCarrier at both ends of a text channel. For immutable JSON snapshots createFramedJsonChannel streams the document without assembling an aggregate JSON string. JsonStreamReader accepts decoded text chunks via push and returns the complete validated value on finish. Its optional string visitor follows parseJsonText semantics. Intermediate acknowledgements are only flow control and carry no business outcome.
