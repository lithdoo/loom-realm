# Capability-driven CI

Repository CI is impact-driven. Milestone workflow sequencing is retired.

## Daily CI

`.github/workflows/ci.yml` is the only PR/main development workflow. It resolves the diff into affected capabilities, then runs only the required evidence lanes:

- Linux / Node 24: canonical package regression, contract regression, affected content checks, publishable-surface packing, CI architecture self-test.
- Node 20 compatibility: one aggregate compatibility lane instead of a Node 20 matrix on every package workflow.
- Browser / Node 24 covers Web Presentation, common controls, RPG dialogue, schema forms, and PWA with one repository-pinned Chromium installation.
- Desktop / frozen Hostra: only changes that can affect the Desktop product run the frozen Hostra/Electron product gate.
- Windows / Node 24: only platform-sensitive changes run Windows authority/launcher checks.
- Documentation: only documentation and documentation-input changes validate/build the site.
- `CI / summary`: fail-closed aggregate. A required job that fails, is cancelled or is skipped fails the aggregate.

The impact resolver is `scripts/ci/impact.mjs`. Unknown non-document paths fail closed to all code capabilities. Global CI/dependency inputs also fan out to all code capabilities.

Each job passes all selected scopes to one test planner. It resolves internal dependencies, deduplicates workspace builds and test files, and preserves an independent browser context per scenario. The Linux pack job reuses its clean release build. Windows keeps the real packed Hostra smoke test.

## Full qualification

`.github/workflows/full-qualification.yml` is manual and preserves the expensive evidence that should not execute on every change:

- Linux Node 20 and 24 run all test trees, including stability cases and browser qualification, except for the dedicated Hostra checkout check.
- Windows Node 20 and 24 platform-sensitive qualification.
- Node 24 runs the desktop suite and the pinned Hostra checkout check under Xvfb.

Full qualification remains subject to `doc/30-development/qualification.md` subject/staleness rules. A green workflow is evidence, not an automatic migration of historical qualification to a new behavior or qualification-input subject.

## Local execution

Use `npm test` for local changes, `npm run test:regression` for all local tests, or `npm run test:scope -- pwa controls --plan` to inspect the resolved files and builds. See [the test strategy](../doc/30-development/testing.md) for the complete scope list. Milestone filenames remain useful as references to historical contracts.

## CI maintenance rules

- Do not create one workflow per package or product milestone.
- Do not recursively invoke broad aggregate qualification commands.
- Install Chromium at most once per Browser job.
- Browser-backed tests must run in the Browser lane against the repository-pinned Chromium rather than relying on a runner-installed browser.
- Preserve frozen Hostra identity and sandbox requirements.
- Keep Node 20 compatibility and full Windows qualification in the full-qualification surface.
- Keep the impact resolver fail closed.
- Update `test/ci-architecture.test.mjs` whenever the CI architecture intentionally changes.
