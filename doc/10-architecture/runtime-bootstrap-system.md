# Runtime Bootstrap 系统

> 层级：系统架构
> 状态：Active Design
> 稳定程度：Hostra/PWA current realization implemented / qualified
> 主要定义：Launcher-owned PREPARE、Session service READY barrier、Runtime/Renderer Control/Data 建立顺序与 platform provisioning
> 依赖：[系统架构总览](./system-overview.md)、[平台组合](./platform-composition-system.md)、[运行承载](./runtime-hosting-system.md)、[Shared State](./shared-state-system.md)、[Session Events](./session-events-system.md)
> 正式化：[Game Package v1](../15-contracts/game-package-v1.md)、[Hostra Launcher v1](../15-contracts/nodejs-launcher-profile-v1.md)、[PWA Launcher v1](../15-contracts/pwa-launcher-profile-v1.md)、[Runtime Control v1](../15-contracts/runtime-control-profile-v1.md)、[Renderer Control v2](../15-contracts/main-renderer-control-v2.md)、[Renderer Data Profile v3](../15-contracts/renderer-data-profile-v3.md)
> 最近复核：2026-11-29

本文描述当前逻辑 bootstrap。Platform-specific Process、Worker、Port、socket、URL 与 credential 只属于 concrete Hostra/PWA composition。

## 1. PREPARE Boundary

```text
installation/source
→ matching Platform Launcher
→ Game Entry + platform manifest validation
→ exact subsystem key-set join
→ executable/security/hosting preflight
→ immutable PlatformLaunchPlan
→ PreparedLogicalGame
   ├─ LogicalGameBootstrap
   └─ PreparedSharedStateDefinition
```

PREPARE 必须在 Runner/Worker/business Definition side effect 前完成。Main 不解析 installation document、module path/URL、Worker/Process、filesystem 或 platform manifest；Launcher 也不创建第二份 Main authority。

Game document 中的 optional state 由 matching Launcher 投影成 detached immutable `PreparedSharedStateDefinition`。它不进入 Main bootstrap，也不等于 Save/Load policy。

## 2. Session Service READY Barrier

PREPARE 成功后，Session composition 在第一项 business Runtime side effect 前建立：

```text
fresh Main Control Authority
fresh SharedStateAuthority from PreparedSharedStateDefinition
fresh SessionEventHub
RuntimeHosting / platform brokers
Renderer Control/Data composition
```

必须满足：

```text
PREPARE complete
∧ Shared State READY
∧ Session Events READY
∧ required Runtime State/Event binding usable
→ business Definition import / initialize side effects allowed
```

Shared State READY 表示 baseline、membership、revision/version 初始状态已安装。Session Events READY 表示 exact-channel routing、subscription lifetime、bounded serial delivery 与 failure invariants 可维持；它不包含 event history 或 channel registry document。

## 3. Runtime Launch

每个 logical subsystem key 对应一个 current Runtime launch attempt：

```text
PlatformLaunchPlan entry
→ RuntimeHosting.launch(...)
→ HostedRuntime physical capability
→ Runtime Control carrier
→ identify / initialize / ready
→ committed Runtime projection in Main
```

`HostedRuntime`、Process/Worker PID、module path 与 logical Runtime identity 不等价。Runtime identity 由 Main/Control binding 和 subsystem key 建立；late physical callback 不能恢复已退役 attempt。

`ready` 只证明 Runtime Control initialization 完成，不证明 Renderer、Data carrier、Render baseline 或 active Frame 已存在。Data、State、Events 各有独立 currentness/lifetime。

## 4. Renderer Control v2

Renderer candidate 通过 product-private acquisition 和 hello 收敛为 current logical participant：

```text
physical candidate
→ Renderer Control v2 hello
→ validate protocolVersions + current Session snapshot
→ Main commits current Renderer participant/revision
→ publish Runtime stack + DataAuthority snapshot
```

Control v2 snapshot 包含 Session、Runtime、Frame stack 与 DataAuthority，不包含旧 v1 `InputTarget`。Renderer 从 current stack Top Frame 派生 Presentation Event destination lease；physical device source 不能建立 Main authority。

Renderer reload 建立 fresh logical participant。Same-generation Data-only reconnect 只替换 Data carrier，不建立新 Renderer identity。

## 5. Renderer Data `/3`

Main 从 committed Renderer + ready Runtime facts 投影：

```text
DataAuthority {
  subsystemKey,
  generation,
  dataProfile: "loomrealm.renderer-data/3"
}
```

Platform Data Broker 只负责 one-time physical candidate/provisioning/settlement；它不拥有 logical generation/profile/currentness。Subsystem 与 Renderer 对 trusted binding 完成 exact identity 校验后才占用 reader。

Current closed message set：

```text
Subsystem → Renderer
  render.domains / render.snapshot / render.patch / render.event
  presentation.interest

Renderer → Subsystem
  viewport.state
  presentation.event
```

不存在 Framework `input.*` family。错 profile/direction/schema fail closed；fresh carrier 不继承 Render baseline、Presentation Interest/Event queue 或 Viewport cursor。

## 6. Frame Activation 与 Presentation Event

Frame/Activation mutation 由 Main 串行提交，并通过 Control v2 snapshot 发布。Web Presentation v3 的 `"top-frame"` event 接受时，从同一 committed snapshot 固定 `subsystemKey + frameId + activationId` destination lease；之后只能投递或丢弃，不能重定向到新 Top Frame。

```text
current Top Frame lease
∧ matching Data `/3` carrier/generation
∧ matching Presentation Interest
→ presentation.event delivered to Frame-scoped listener
```

Frame close、Activation change、generation change、Interest removal 或 carrier replacement都会使不再 applicable 的 event 丢弃。Fresh carrier 必须由 Subsystem 重发完整 desired Interest；旧 Event 不重放。

## 7. State / Event Physical Binding

Runtime-scoped `SharedStateClient` 与 `SessionEventClient` 独立于 replaceable physical binding：

```text
binding loss
→ old subscriptions terminal
→ logical client MAY remain live
→ fresh binding requires fresh subscribe/baseline
→ no automatic replay of ambiguous mutation/publish
```

Binding loss 本身不 fail Runtime/Frame/Session，不 reset SharedStateAuthority/SessionEventHub，也不改变 Renderer DataAuthority。Authority/Hub fatal 先 self-terminal/report；Main 仍唯一提交 Session terminal/unwind。

## 8. Platform Realization

Hostra Desktop：

- Hostra shell owns Electron/BrowserWindow/direct child；
- LoomRealm Desktop child owns Main、Session services、RuntimeHosting、Control/Data/Content bindings；
- Runtime Control、Renderer Data、Shared State、Session Events 使用独立 narrow carriers；Hostra RPC 只处理 host-control operations。

PWA：

- Window owns Renderer/Viewport/Presentation；
- Session Worker owns Main、SharedStateAuthority、SessionEventHub、RuntimeHosting；
- Dedicated Subsystem Workers own Runtime-local clients；
- Service Worker owns Content/executable/runtime-info physical boundary。

两种 topology 必须保持相同 logical authority、currentness、failure 与 business outcome。

## 9. Failure 与 Shutdown

- PREPARE failure：zero Runner/Worker/business Definition side effect；
- Runtime launch/init failure：通过 Main current launch/unwind path 收敛；
- Renderer Control loss：旧 Renderer participant/Data carriers retirement，不修改 Shared State/Session Events；
- Data loss：只影响对应 current Data peer，same-generation replacement 可重建 baseline；
- presentation/bootstrap failure：Window-local，默认不 rollback authoritative game state；
- Runtime terminal：State/Event/Data capabilities terminal，subscriptions/listeners/domains retired；
- Session terminal：Main、Authority、Hub 与 physical services 通过 idempotent disposal 收敛。

## 10. Final Invariants

1. Launcher owns executable preparation；Main owns logical control；Platform owns physical wiring；
2. first business side effect 前 PREPARE、Shared State、Session Events 与 required bindings READY；
3. Control v2 + Data `/3` 是 current cohort，不协商旧 Data profile；
4. Main 不拥有 device input schema，也不存在 `InputTarget` current field；
5. Data、State、Events、Content 使用独立 authority/currentness/failure plane；
6. physical carrier existence 不建立 logical authority；
7. fresh carrier 不继承 baseline、Interest、subscription 或 transient Event；
8. ambiguous operation 不自动 retry/replay；
9. exact product qualification 只证明其 executable subject，历史 milestone 不是 live status SSOT。
