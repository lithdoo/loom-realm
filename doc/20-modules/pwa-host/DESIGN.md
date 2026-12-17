# PWA 产品组合设计

> 层级：产品组合 / Current Design
> 状态：Implementation Frozen / Implemented
> 代码：`apps/pwa`、`packages/game-launcher-pwa`
> 正式契约：[PWA Launcher Profile v1](../../15-contracts/pwa-launcher-profile-v1.md)、[Renderer Control v2](../../15-contracts/main-renderer-control-v2.md)、[Renderer Data v3](../../15-contracts/renderer-data-profile-v3.md)、[Content API v1](../../15-contracts/content-api-v1.md)
> 最近复核：2026-11-29

本文描述当前 PWA physical composition。历史 M16/M17 plans 与 qualification ledger 只作 provenance；current status 由代码、tests 和同 SHA qualification 决定。

> 非规范性说明　[离线冷启动实验](./offline-cold-start.md#implementation)在产品 bundle 的 SW 增加精确范围的启动资源交付，Window 负责校验安装和确认首个有效投影。该扩展待 ADR 0040 审议，不改变以下冻结职责和资格结论。

## 1. Frozen Topology

```text
Browser Window
  Renderer / Viewport / Web Presentation
       ↕ Control/Data/Window bridge
Session Worker
  Main + SharedStateAuthority + SessionEventHub
  RuntimeHosting
       ↓ dedicated provisioning
Subsystem Workers
  Runtime Control + State/Event/Data/Content clients

Service Worker
  installation Content / executable / runtime-info boundary
```

Window 不拥有 Main/Shared State/Session Event authority。Session Worker 不拥有 DOM/presentation。Service Worker 不成为 Session daemon、game authority 或 mutable business-state owner。

## 2. Installation Artifact

PWA consumes a generic installation bundle produced from validated manifests、executable modules、Content identities and bodies。Artifact identity covers shell generation and complete payload, so a content-only update creates a fresh installation identity。

```text
databasePath + kind + namespace + key
→ exact Content identity
```

Same local key in different databases is legal；duplicate full identity is rejected。Installation transaction writes immutable generation data before making it current；partial install is never exposed as current。

PokeMan is an external consumer of this generic contract。LoomRealm does not ship PokeMan-specific entry、staging path、Map/Battle package or copied product resources。

## 3. Service Worker Gate

Window waits for an active compatible Service Worker generation before Session bootstrap。Worker-side probe proves the current controller can serve the expected runtime-info/installation generation。

Service Worker owns：

- same-origin Content/resource realization；
- executable module retrieval；
- installation/runtime-info lookup；
- generation fencing and cache/OPFS/IndexedDB mechanics。

It does not own Runtime/Frame/Renderer/Data currentness。Update activation must not silently switch a live Session to a different installation generation。

## 4. Launcher PREPARE

`@loomrealm/game-launcher-pwa` validates Game Entry + PWA launch manifest、exact subsystem key join、module identities and prepared Shared State definition before Worker business side effects。

```text
installation source
→ Launcher PREPARE
→ immutable PlatformLaunchPlan
→ Session bootstrap
```

Executable capability is private to trusted Worker bootstrap。Business Definition sees author APIs, not URLs、Service Worker storage or bearer material。

## 5. Session Bootstrap

Session Worker creates one current Session composition：

```text
Main
SharedStateAuthority
SessionEventHub
RuntimeHosting
Data Broker
Window bridge
```

Shared State and Session Events must be READY before business Definition side effects。Main remains the single Control Authority even though it is physically co-located with sibling authorities。

Window bridge transports only the narrow Control/Data/lifecycle capabilities required by the Renderer product；it is not a service locator or generic MessagePort bus。

## 6. RuntimeHosting / Subsystem Worker

Each logical subsystem receives a Dedicated Worker and one launch attempt。Provisioning control installs dedicated carriers and acknowledges them before Definition import where required。

Session Events profile：

```text
Session Worker creates per-Runtime MessageChannel
→ transfers one dedicated Event port in provisioning control
→ Worker validates/installs binding
→ ACK
→ business Definition import
```

Publish/subscribe/delivery stay on the dedicated Event port。Fresh replacement binds the same live logical client, closes old subscriptions and performs no replay。

Runtime Control、Shared State、Session Events、Renderer Data and Content stay logically separate even when browser MessagePorts share common adapter mechanics。

## 7. Window Renderer

Window composes：

- Renderer Control v2 holder；
- per-subsystem Renderer Data `/3` peers；
- Render Store/Web Projector；
- Browser Window Viewport source；
- Web Presentation v3 Event publication；
- trusted Content resource access。

```text
business Web Component custom event
→ owner/session publication via Session Events
OR top-frame publication via Data `/3`
```

Physical Keyboard/Gamepad collection is provided by game-owned components such as `@loomrealm-game/common-controls`。There is no Framework Renderer input producer、`InputTarget`、`InputGate` or `input.*` protocol。

## 8. Reload / Navigation / BFCache

- full Window reload creates a fresh logical Renderer/document；
- same-generation Data replacement preserves Renderer identity but requires fresh child baseline；
- BFCache restore is accepted only if current generation/session bridge remains valid；otherwise the document fails closed/reloads；
- stale Window/Worker/Port callback cannot attach to a new Session or generation；
- presentation/bootstrap failure remains Window-local unless product lifecycle explicitly terminates Session。

## 9. Shutdown

Normal product shutdown stops new provisioning, retires Window Renderer and Runtime clients, asks Main to converge terminal state, closes Worker/Port/Service Worker resources and settles once。

Worker error、messageerror、bridge terminal、Service Worker incompatibility and Window unload each have explicit owner paths；none may independently create a second Main unwind or silently restart business Runtime。

## 10. Source Ownership

```text
window-entry.ts / window-product.ts / renderer-host.ts
  Window Renderer and presentation

session-worker-entry.ts / pwa-platform.ts / runtime-hosting.ts
  Session composition and RuntimeHosting

worker-runner-entry.ts / runner-session-events.ts
  Subsystem Worker bootstrap and runtime bindings

service-worker.ts / service-worker-*.ts / installation-store.ts
  installation/content/executable physical boundary

window-bridge.ts / data-broker.ts / message-port-carrier.ts
  narrow product-private physical adapters
```

Do not materialize generic SessionCoordinator、WorkerManager、TransportManager、Storage SPI、PluginManager or universal message broker。

## 11. Build / Qualification

Current workspace commands：

```text
npm run build -w @loomrealm/pwa
npm run build:qualification -w @loomrealm/pwa
npm run test:unit -w @loomrealm/pwa
npm test -w @loomrealm/pwa
npm run build:bundle -w @loomrealm/pwa
npm run test:regression
```

The retained `test:m16`/`test:m17` aliases are historical command names only。They do not define current product phases。Qualification uses repository-pinned real Playwright Chromium with Service Worker、Dedicated/Nested Workers、MessagePort and IndexedDB/OPFS；mock-only tests are insufficient for the product gate。

## 12. Final Invariants

1. Window / Session Worker / Subsystem Worker / Service Worker each has one narrow physical role；
2. physical co-location does not merge logical authority；
3. PREPARE and required Session services are ready before business side effects；
4. installation generation is immutable and explicitly current；
5. Control v2/Data `/3` currentness is fenced across reload/reconnect；
6. State/Event/Data/Content remain separate planes；
7. no PokeMan-specific product path exists in LoomRealm；
8. device semantics stay game-owned；
9. terminal paths are explicit、idempotent and do not auto-restart；
10. qualification belongs only to the exact candidate SHA/artifact/browser subject。
