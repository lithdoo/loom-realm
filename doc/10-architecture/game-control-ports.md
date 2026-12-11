# Game Control Ports 与 Common Controls Consumer

> 状态：Implemented / Qualified / Frozen
> 适用范围：`game-libs/game-common-controls`、`game-libs/rpg-dialogue`，以及外部 PokeMan 拥有的 Map product
> 目标：把物理设备采集/unified controls 与业务 Runtime 的 semantic command 解耦
> 上游输入：[统一操控输入 Web Component](../../game-libs/game-common-controls/game-controls-input.md)
> Framework 投递：[Web Presentation API v3](../15-contracts/web-presentation-api-v3.md)、[Frame-targeted Presentation Event v1](../15-contracts/frame-targeted-presentation-event-v1.md)
> Dialogue：[RPG Dialogue v1 API](../../game-libs/rpg-dialogue/RPG_DIALOGUE_V1_API.md)
> Map ownership：[PokeMan migration](../20-modules/loom-map/README.md)
> 最近复核：2026-11-29

本文定义当前已落地的 control-port boundary。LoomRealm 仓库不再包含 `@loomrealm-game/map`、Map/Battle game package 或 PokeMan example；相关产品实现、qualification 和 control-port consumer 由外部 PokeMan 仓库维护。

## 1. Ownership

```text
Physical Keyboard / Gamepad / Pointer
→ business-owned Web Components
→ controls.state / controls.event
→ @loomrealm-game/common-controls
→ Activation-scoped consumer / freshness / directional tracker
→ product composition
→ semantic Control Port
→ business Runtime
```

职责分配：

- Web Component owns physical sampling、browser listeners、standard device mapping；
- `@loomrealm-game/common-controls` owns unified controls vocabulary、freshness、Activation-scoped consumption；
- product composition owns concrete mapping from unified controls to business commands；
- each business library owns semantic Control Port and gameplay cadence；
- Framework owns only current Presentation Event destination/provenance/currentness。

Framework 不拥有 Keyboard/Gamepad schema、button mapping、held direction、repeat policy 或 gameplay command。

## 2. Framework Boundary

Device components publish through Web Presentation v3：

```text
emitCustomEvent(name, data, {
  broadcast: "top-frame",
  channel: "controls.event"
})
```

Renderer derives current Top Frame destination from Control v2 and sends `presentation.event` through Data `/3` only when matching Frame/channel Interest exists。Subsystem business code consumes Frame-scoped events through `scope.presentationEvents`。

There is no Framework `input.*` protocol、`InputTarget`、`InputGate` or `createInputListener()` surface。The business component may use channel names containing `keyboard.*`/`gamepad.*`, but those are ordinary game-owned Presentation Event vocabulary, not Framework wire kinds。

## 3. Common Controls

`@loomrealm-game/common-controls` provides：

- unified 14-button vocabulary；
- state/event normalization；
- fresh State reset and stale-source fencing；
- Activation-scoped listener/consumer；
- directional tracker with deterministic priority；
- reusable Subsystem binding under its exported subpath。

Freshness rules prevent held state from one device source、Frame、Activation or carrier from leaking into a new business lease。Fresh carrier requires complete current state before stateful movement resumes；events are transient and never replayed。

## 4. Semantic Control Ports

Control Port methods express business intent, not device facts。For example Dialogue v1 exposes：

```ts
interface RPGDialogueControls {
  confirm(): void;
  previous(): void;
  next(): void;
  history(): void;
  cancel(): void;
}
```

The Runtime owns command semantics and validates its own lifecycle。Calls after close/terminal are no-op or fail exactly as the business contract states；the control adapter does not queue or replay commands into a later interaction。

Map movement semantic ports follow the same dependency direction, but their public types and cadence now belong to PokeMan and are intentionally not specified by this LoomRealm document。

## 5. Product Composition

Concrete product code wires one consumer lease to one or more business ports：

```text
common-controls semantic snapshot/event
→ product mapping
├─ Dialogue controls
└─ PokeMan-owned Map controls (outside this repository)
```

The adapter may decide focus/mode/priority, but must not：

- import physical key codes into the business Runtime；
- fabricate Framework destination/source fields；
- retain commands across Frame/Activation/consumer close；
- turn control events into Session-wide business events unless product semantics explicitly require it；
- create a generic global InputManager/service locator。

## 6. Qualification Boundary

LoomRealm qualification covers：

- Web Component sampling and normalized controls publication；
- common-controls freshness/Activation lifecycle；
- Frame-targeted Presentation Event currentness；
- Dialogue v1 semantic Control Port；
- package boundaries preventing raw device vocabulary from re-entering Dialogue Runtime。

PokeMan qualification covers Map/Battle-specific mapping、movement cadence、game content and product E2E。A PASS in one repository does not imply the other repository's current HEAD is qualified。

## 7. Final Invariants

1. device sampling and business command are separate owners；
2. Framework transports trusted Presentation Events but does not define device semantics；
3. common-controls owns normalization/freshness, not Dialogue/Map gameplay；
4. business Runtime depends on semantic Control Port only；
5. command/event is never queued or replayed into a fresh lifecycle；
6. Map/Battle/PokeMan product code is external to LoomRealm；
7. historical landing plans and removed local paths are Git provenance, not current architecture。
