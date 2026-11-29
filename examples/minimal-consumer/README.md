# Minimal package consumer

This runnable workspace demonstrates consuming a LoomRealm package through its public entry point.

```sh
npm install
npm start -w @loomrealm-example/minimal-consumer
```

It parses and serializes a JSON value with `@loomrealm/wire`. Product integrations should select only the capability packages they need; package-specific READMEs describe the Beta entry points.
