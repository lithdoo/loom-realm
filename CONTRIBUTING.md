# Contributing

LoomRealm is currently a Beta-stage, all-rights-reserved project. A pull request does not grant a separate license to use or redistribute the project.

## Development

Use Node.js 20 or 24 and the repository-pinned npm version. Check the [testing strategy](doc/30-development/testing.md) for Chromium and Hostra prerequisites.

```sh
corepack enable npm
npm ci
npm run docs:check
npm test
```

`npm test` selects tests from local changes. Use `npm run test:scope -- shared-state session-events` to combine related areas or `npm run test:regression` for the full local suite. Before changing publishable packages, also run `npm run release:check`. See the [development workflow](doc/30-development/development-workflow.md).

Keep commits scoped, update current documentation with behavior changes, and never commit generated `dist`, release artifacts, secrets, or private fixture data.
