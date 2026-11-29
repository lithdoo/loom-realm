# Contributing

LoomRealm is currently a Beta-stage, all-rights-reserved project. A pull request does not grant a separate license to use or redistribute the project.

## Development

Use Node.js 20 or 24 and the repository-pinned npm version.

```sh
corepack enable
npm ci
npm run docs:check-links
node --test test/ci-architecture.test.mjs
```

Run the capability gate nearest to the changed authority or product boundary. Before changing publishable packages, also run `npm run release:check`. See the [development workflow](doc/30-development/development-workflow.md) and [testing strategy](doc/30-development/testing.md).

Keep commits scoped, update current documentation with behavior changes, and never commit generated `dist`, release artifacts, secrets, or private fixture data.
