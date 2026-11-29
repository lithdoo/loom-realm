# Hostra Desktop Composition

> 状态：Current Physical SSOT / Implemented
> 代码：`apps/desktop`、`packages/game-launcher-hostra`
> 决策：[ADR 0034](../../decisions/0034-hostra-owned-desktop-composition.md)
> 资格规则：[Qualification 与 Subject](../../30-development/qualification.md)
> 最近复核：2026-11-29

本文描述当前 Hostra-owned Desktop physical composition。历史 standalone Electron 计划、M15 slice 和 exact-subject PASS 保留在 Git/legacy qualification evidence，不是当前实现指令。

## 1. Ownership

```text
Hostra shell
├─ Electron / BrowserWindow / preload
├─ bounded Hostra JSON-RPC
└─ HOSTRA_SUBCMD direct child
   ↓
LoomRealm Desktop plain Node process
├─ Main / SharedStateAuthority / SessionEventHub
├─ RuntimeHosting → Node Runner
├─ Desktop Data Broker
├─ Content Service + trusted shell
├─ Renderer Control listener
├─ Data settlement listener
└─ Runtime State/Event bindings
```

Hostra shell is the only Electron/BrowserWindow/process-lifecycle owner。`apps/desktop` must not import Electron or create an alternate Window owner。LoomRealm Desktop owns only LoomRealm physical services and product policy。

Hostra JSON-RPC is host-control only：open/close window、lifecycle/event notification。It is not a generic application bus and does not carry Renderer Control/Data、Content、Shared State、Session Events or Presentation payload。

## 2. Pinned Host Baseline

Current qualification is pinned to：

```text
hostra@1.0.1-beta.1
source d863beab3c59c3bd4f271514a228fa8fee0bf5b6
Electron 44.1.1
shutdown grace 1000 ms
```

Do not follow `latest` or a moving branch。Changing Hostra source/package/Electron/lifecycle creates a new qualification subject and requires fresh evidence。

## 3. Startup

```text
Hostra launches HOSTRA_SUBCMD
→ Desktop validates product env/token/source
→ Launcher PREPARE validates Game + Hostra manifest
→ create Main/State/Event/RuntimeHosting services
→ start loopback Content/Control/Data/Session-service listeners
→ open trusted Hostra BrowserWindow
→ top-level navigation acquires document bootstrap
→ Renderer Control v2 hello/current snapshot
→ Data `/3` settlement
→ presentation starts after current baseline
```

PREPARE failure happens before Runner/business Definition side effect。Partial startup failure enters the same idempotent termination funnel。

## 4. Trusted Document / Renderer Identity

Only trusted top-level navigation can acquire one document bootstrap material and create a Renderer candidate。Subresource、fetch/XHR、iframe or replay cannot mint a participant。

```text
Window reload
→ same physical Hostra Window
→ fresh document + fresh logical Renderer
→ fresh Control participant and Data bindings

same-generation Data reconnect
→ same logical Renderer
→ replace one physical Data pair
→ fresh Registry/Snapshot/Interest baseline
```

Document material contains only narrow one-time connection facts。Bearer/capability material must be consumed and removed from page-visible bootstrap state before business scripts run。

## 5. Renderer / Presentation

Browser side composes：

- Renderer Control v2；
- Renderer Data `/3`；
- Render Store/Web Projector；
- Browser Window Viewport source；
- Web Presentation v3 Event publication；
- trusted Content resource client。

Physical Keyboard/Gamepad components belong to `@loomrealm-game/common-controls` and are loaded as business presentation resources。Desktop Renderer has no Framework `InputTarget`、`InputGate` or `input.*` Data family。

## 6. Runtime Session Services

Each Runtime receives separate logical clients and private carriers：

```text
Runtime Control
Shared State
Session Events
Renderer Data
Content
```

Current Session Events uses a dedicated loopback WebSocket capability path。RuntimeHosting creates the listener before spawn, passes `LOOMREALM_HOSTRA_SESSION_EVENTS_ENDPOINT`, Runner copies/scrubs it, completes binding, then imports business Definition。Source identity comes from the launch Runtime binding, never publisher payload。

Carrier loss follows each contract independently；it does not create a generic reconnect coordinator or reset unrelated authority。

## 7. Security

- non-empty `HOSTRA_RPC_TOKEN` required by LoomRealm product policy；
- listeners bind loopback and use unguessable one-time/capability paths；
- ordinary requests cannot acquire Renderer/Runtime capability；
- credentials/endpoints are not exposed to business Definition or DOM global state；
- logs must redact token、bearer、capability path and private payload。

## 8. Termination

Window close、Hostra RPC terminal、signal、startup failure、Main terminal and child failure converge into one product-owned idempotent termination funnel：

```text
stop new acquisition
→ retire Renderer/Runtime bindings
→ request Main/Runtime shutdown
→ close Content/Data/State/Event listeners
→ wait bounded Hostra grace
→ exit once
```

Late callbacks after terminal are inert and cannot recreate current authority。

## 9. Current Qualification

Run on the same candidate SHA and pinned Hostra source：

```text
npm run test:game-launcher-hostra
npm test -w @loomrealm/desktop
node scripts/ci/run-capability.mjs desktop
node scripts/ci/run-capability.mjs desktop-full
npm run test:regression
```

The opt-in `desktop-full` environment requirements are documented by the CI capability runner。Historical `test:m15` names are retired and must not appear in current runbooks。

## 10. Final Invariants

1. Hostra owns Electron/Window/direct child；LoomRealm Desktop is plain Node；
2. Main remains the only logical Control Authority；
3. Hostra RPC remains host-control only；
4. trusted top-level navigation alone creates document/Renderer lifetime；
5. reload replaces Renderer identity；Data-only reconnect preserves it；
6. State/Event/Data/Content use separate narrow semantics and credentials；
7. physical device input stays game-owned；
8. all terminal paths converge through one bounded idempotent funnel；
9. qualification PASS belongs only to its exact code + Hostra subject。
