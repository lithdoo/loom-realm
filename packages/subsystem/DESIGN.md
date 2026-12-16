# `@loomrealm/subsystem` — package design

`@loomrealm/subsystem` is the platform-neutral host/author boundary for Subsystem business execution. System ownership is defined by [Subsystem Architecture](../../doc/10-architecture/subsystem-model.md) and [Rendering Architecture](../../doc/10-architecture/rendering-system.md); this file records package-local author surface, construction/lifecycle realization and invariants.

## Consumer boundary

```text
Game logical subsystem key
→ Platform-selected Definition Module
→ RuntimeHosting / Runner
→ @loomrealm/subsystem/host
→ @loomrealm/subsystem author root
→ Business Definition
```

Business Definition code imports the author-facing `@loomrealm/subsystem` surface, not Runtime Control/Data/Wire carriers, platform ports, launch manifests, Hostra/PWA details or framework internals.

## Author capabilities

The package projects frozen/shared runtime semantics into narrow business capabilities including:

- definition lifecycle / `Frame` / `FrameOutcome`;
- Frame-scoped Presentation Event listeners and currentness gating;
- authoritative `RenderDomain` authoring with replacement, existing-node update and ordered mixed patches;
- readonly `ContentClient` access;
- session-scoped Shared State client access where composed by the host;
- readonly current viewport facts where the current Renderer Data profile provides them.

These capabilities do not create service locators, EventBus/Store frameworks, public RenderManager internals, retry/replay systems, generic Entity systems or second copies of Main/Shared State/Render authority.

## Construction / bootstrap realization

The host builds one coherent author scope around the current Runtime identity. The package-local sequence is conceptually:

```text
validate Definition Module ABI
→ construct role-local managers/adapters
   - Presentation Event manager
   - Render manager
   - Content client binding
   - Shared State client binding when available
   - Viewport/current Data projection
→ create one SubsystemScope backed by those managers
→ invoke the Definition factory
→ create/bind Frame runtime facts
→ acquire Runtime Control / Data according to host profile
→ initialize definition
→ report ready
```

Construction is late-bound only where required to break the real Frame/Definition ordering dependency. It must not introduce a dummy Frame, shadow authority registry or service locator.

A Definition module does not become Runtime-current merely because it was imported. Physical module path, Worker/process identity and logical Runtime identity remain distinct.

## Frame-local facts

The author `Frame` remains a narrow business context:

```text
id
params
signal
call(...)
```

Main owns public Frame/Activation authority. Inside the Subsystem process, the package's Frame runtime is the local projection used to decide whether a business mutation or Presentation Event callback still belongs to the current Frame/Activation.

Input gating consults those current local facts rather than copying the Main Frame state machine. Frame close/cancellation invalidates late callbacks and ensures listener cleanup before retired work can mutate newer state.

RenderDomain lifetime is not redefined as “one Domain per Frame”. A Domain is an author capability created by the Subsystem and explicitly closed by its owner; package cleanup still guarantees that terminal Runtime shutdown cannot leave active author mutation paths behind.

## Presentation Event realization

Top-frame Presentation Event arrives only through the current Renderer Control v2 Top Frame lease, Data `/3` binding, Frame/Activation and Presentation Interest chain. Author handlers see channel/name/data payloads, not protocol envelopes or physical carrier identity. Physical Keyboard/Pointer/Gamepad acquisition and mapping are game-library concerns outside this package.

Key invariants:

- a frozen production seam is not bypassed by a test-only direct callback path;
- stale Data/currentness callbacks cannot deliver mutations to a newer Runtime/Frame identity;
- Interest/Event FIFO, currentness and no-replay rules stay owned by the formal Frame-targeted Presentation Event contract;
- platform-specific device acquisition stays outside this package.

## RenderDomain realization

Subsystem owns authoritative Render Domains. Business mutation flows:

```text
business state change
→ RenderDomain author operation
→ package-local RenderManager validation/authoritative commit
→ existing Render Update protocol
→ Renderer current replica
```

The author-facing Domain supports `replace`, `update`, `patch`, `emit` and `close`. It does not expose domain IDs, wire revisions, carrier/send results, Renderer Store state or publication acknowledgements as business APIs.

Durable rules:

- `replace` supplies a complete candidate. `patch` explicitly orders insert, remove, move and update within one candidate and can include zIndex.
- RenderManager converts author-owned `RenderDomainOperation` inputs to protocol operations. It reads dense arrays by indexed data descriptor into ordinary arrays, ignoring caller-defined iteration, array methods and species. Validation detaches inserted subtrees and delta values.
- Subsystem and Renderer each compile the shared candidate builder into a private module. The builder returns edits to the current node and location indexes. Each endpoint consumes removed keys and installs its candidate only after every operation succeeds.
- Pending snapshots may absorb state changes until an event barrier. A fresh carrier always receives the registry and the latest complete state. An established carrier can publish a mixed batch in one revision.
- existing-node `update` only mutates already current nodes and preserves Render Update v1 semantics;
- deterministic validation/capacity failure occurs before mutating the current Domain candidate;
- a failed authoritative mutation is not reported as success and cannot leave business code believing an uncommitted candidate is current;
- consumed/retired node identity follows the RenderManager's no-resurrection rules;
- Renderer/DOM presentation never becomes a second source of RenderDomain truth.

Package-private validation/serialization optimizations are permitted only when they remain behaviorally equivalent to the formal/bounded data model and keep failure atomicity/current snapshot immutability.

## Content / Shared State / Viewport

`ContentClient` is readonly logical installation access. It does not expose filesystem paths, installation mutators or platform credentials to business code.

Shared State is a separate session-shared mutable business authority. The Subsystem client consumes that authority; it must not silently mirror shared records into a competing local store or treat Render state as Shared State.

Viewport is a readonly current presentation/environment fact delivered through the current Data identity. It can influence business projection/layout where the game library chooses, but it does not create a second Input/Render/Data connection or become Main authority.

## Cancellation / terminal cleanup

Runtime cancellation/terminal state invalidates new author mutations and late asynchronous completions. Package-owned listeners/subscriptions/domains/connections are retired through the host's bounded cleanup path. Cleanup must be idempotent and must not reopen physical acquisition after the Runtime is terminal.

A package-local error cannot be hidden by inventing a retry/recovery framework that changes formal failure semantics. Where an operation is defined as fatal, the host maps it through the existing Runtime failure path.

## Dependency boundary

Author code sees only the public author root. Package implementation may depend on the existing shared runtime/data/wire/port packages needed to realize the role, but must not leak those protocol/carrier objects through the author root.

The package must not depend on concrete game examples, `apps/*`, Hostra/PWA physical implementations, filesystem storage or platform-specific executable resolution.

## Package invariants

- Subsystem owns domain execution, local business state and authoritative Render Domains;
- Main Session/Frame/Activation/DataAuthority are not duplicated here;
- Shared State shared records remain a sibling authority;
- protocol envelopes/carriers stay host/internal and do not leak into the author root;
- public author APIs express business intent, not physical transport mechanics;
- stale callbacks/completions cannot mutate a newer Runtime/Data/render identity;
- platform-specific composition remains outside this package.

Normative references: [Runtime Control](../../doc/15-contracts/runtime-control-profile-v1.md), [Frame / Call](../../doc/15-contracts/frame-call-protocol-v1.md), [Renderer Data Profile v3](../../doc/15-contracts/renderer-data-profile-v3.md), [Frame-targeted Presentation Event](../../doc/15-contracts/frame-targeted-presentation-event-v1.md), [Render Update](../../doc/15-contracts/render-update-v1.md), [Content API](../../doc/15-contracts/content-api-v1.md), and [Shared State v1](../../doc/15-contracts/shared-state-v1.md).

Implementation/qualification history is recoverable from Git and legacy ledgers; this package document does not maintain milestone status.
