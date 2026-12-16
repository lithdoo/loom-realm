# Subsystem 模型

> 层级：系统架构
> 状态：Active Design
> 稳定程度：Implemented / Qualified；公开 author surface 以 `packages/subsystem/src/index.ts` 为准
> 主要定义：Subsystem logical role、Definition Module ABI、Frame、Render、Content、Viewport、Shared State、Session Events 与 Presentation Events author capabilities
> 依赖：[系统架构总览](./system-overview.md)、[运行承载](./runtime-hosting-system.md)、[渲染系统](./rendering-system.md)
> 正式化：[Runtime Control v1](../15-contracts/runtime-control-profile-v1.md)、[Frame / Call v1](../15-contracts/frame-call-protocol-v1.md)、[Renderer Data Profile v3](../15-contracts/renderer-data-profile-v3.md)、[Frame-targeted Presentation Event v1](../15-contracts/frame-targeted-presentation-event-v1.md)、[Shared State v1](../15-contracts/shared-state-v1.md)、[Session Events v1](../15-contracts/session-events-v1.md)
> 最近复核：2026-11-29

本文描述当前 `@loomrealm/subsystem` 的稳定 author/host boundary。历史 Framework User Input、`InputTarget`、`InputGate` 和 `input.*` Data family 已移除，不属于当前 Subsystem API。

## 1. Role Boundary

Subsystem 是业务 domain execution owner：

```text
Platform-selected Definition Module
→ @loomrealm/subsystem/host
→ one Runtime-scoped SubsystemScope
→ business SubsystemDefinition
```

业务 Definition 只导入 `@loomrealm/subsystem` author root，不接触 Runtime Control、Renderer Data、Wire carrier、Hostra/PWA、Worker/Process 或 platform credentials。

Subsystem 拥有：

- domain-local business state；
- `SubsystemDefinition` lifecycle；
- Frame handler 与 `FrameOutcome`；
- authoritative Render Domains；
- readonly Content、Viewport；
- Runtime-scoped Shared State 与 Session Events clients；
- Frame-scoped Presentation Event listeners。

Subsystem 不拥有 Main Session/Runtime/Frame/Activation/DataAuthority、Renderer replica、Shared State records authority、SessionEventHub 或 platform host。

## 2. Public Author Surface

```ts
interface SubsystemScope {
  readonly signal: AbortSignal;
  readonly state: SharedStateClient;
  readonly events: SessionEventClient;
  readonly content: ContentClient;
  readonly viewport: Viewport;
  readonly presentationEvents: PresentationEventClient;
  createRenderDomain(initialState: RenderDomainState): RenderDomain;
}

interface SubsystemDefinition {
  initialize?(): void | Promise<void>;
  frame(frame: Frame): FrameOutcome | Promise<FrameOutcome>;
  shutdown?(): void | Promise<void>;
  failed?(error: RuntimeFailure): void | Promise<void>;
}
```

`SubsystemScope` 是一组窄 capability，不是 service locator。新增业务能力必须先确定 authority、lifetime、failure 与 contract owner，不能通过任意键值 registry 或 platform object 注入。

## 3. Runtime / Frame

Main 拥有公开 Frame/Activation authority；Subsystem host 只持有当前 Runtime 的本地投影，用于：

- 构造 `Frame { id, params, signal, call(...) }`；
- 拒绝 inactive/busy/closed Frame mutation；
- 在 Frame close/cancel 后阻止 late completion 影响新 Frame；
- 将 `completed`、`cancelled`、`failed` 映射回正式 Frame/Call contract。

`Frame.call()` 是跨 Subsystem control flow，不是 Session Events RPC。Session Events 是 transient notification；Shared State 是 shared mutable facts；三者不可相互替代。

## 4. Render Authority

```text
business state change
→ RenderDomain author operation
→ RenderManager authoritative commit
→ Render Update v1 over Renderer Data `/3`
→ Renderer current replica
→ Web Projector
```

RenderDomain 不是“一 Frame 一个 Domain”。Owner 显式创建和关闭 Domain；Runtime terminal 会使所有 author mutation path inert。失败的 candidate validation/commit 不得留下半提交状态，DOM 永远不是 RenderDomain source。

完整状态使用 `replace`，仅更新现有节点使用 `update`。需要在一次提交里增删、移动节点并更新 attrs、data 或 zIndex 时，使用 `patch({ ops, zIndex? })`。Subsystem 定义作者侧的 `RenderDomainOperation`，由 RenderManager 校验并转换成协议操作。操作按数字索引顺序读取前一步的结果，整批通过后才提交。首次发布、重连和事件屏障沿用原有规则。见[结构增量与接入示例](../30-development/render-patch.md)和[ADR 0039 提案](../decisions/0039-render-domain-structural-patch.md)。

## 5. Presentation Events

物理设备组件位于 `game-libs/`，通过 Web Presentation v3 发布通用 custom event。`"top-frame"` 路径由 Renderer 从 current Control v2 snapshot 派生可信 destination lease：

```text
business Web Component
→ Web Presentation custom event
→ Renderer current Top Frame lease
→ Presentation Interest/currentness gate
→ `presentation.event` over Data `/3`
→ SubsystemScope.presentationEvents
→ Frame-scoped business handler
```

业务只能提供 `name`、`channel`、`data`；`subsystemKey`、`frameId`、`activationId`、source domain/target 由 Framework 绑定。Listener 必须以当前 `Frame` 创建，channels 是 exact set；fresh carrier 不继承 Interest 或 Event queue，旧 Event 不重放。

这条路径不是旧 User Input 协议的复活：Data `/3` 不接受 `input.*`，Main 不维护 `InputTarget`，Subsystem API 不暴露 Keyboard/Pointer/Gamepad schema。

## 6. Shared State 与 Session Events

`scope.state` 和 `scope.events` 都是 Runtime-scoped logical capability，独立于 replaceable physical binding：

```text
Shared State  → current shared mutable facts / OCC / subscriptions
Session Events → transient exact-channel notification / bounded serial delivery
```

它们不创建、消费或验证 Frame/Activation/DataAuthority，也不因 Frame suspend/close 自动撤销。Runtime terminal 会终止 client；binding loss 只终止该 binding 上的 subscriptions，fresh binding 不自动 replay ambiguous mutation/publish。

State 与 Events 可以物理共置或 multiplex，但 logical protocol、authority、failure evidence、flow control 和 subscription identity 必须独立。它们不进入 Renderer Data、Runtime Control 或 `frame.call()` namespace。

## 7. Content 与 Viewport

`ContentClient` 是 readonly installation capability。业务看逻辑 database path/namespace/key，不接触 filesystem path、HTTP bearer、origin 或 importer mechanics。

`Viewport` 是 readonly current observation：

```ts
interface Viewport {
  readonly current: { readonly width: number; readonly height: number } | null;
  subscribe(listener: (value: ViewportSize | null) => void | Promise<void>): () => void;
}
```

Viewport 可影响业务 projection/layout，但不创建 Frame mutation permit、Data connection 或 Render commit。Data loss 可以保留 last observation 作为历史值，但不能把它解释为当前画面仍可用。

## 8. Construction 与 Lifetime

Host 的当前顺序：

```text
validate Definition Module ABI
→ construct Render/Viewport/Presentation Event managers
→ install Content/Shared State/Session Events capabilities
→ create one SubsystemScope
→ invoke definition factory
→ bind Frame runtime facts
→ acquire Runtime Control + Renderer Data `/3`
→ initialize
→ report ready
```

Definition import 不等于 Runtime-current。Module path、Process/Worker identity、logical Runtime identity 与 Data generation 是不同事实。

Runtime cancellation/terminal 后：

- new author operations fail or become inert according to their API；
- listeners/subscriptions/domains/connections are retired idempotently；
- late asynchronous completions cannot mutate a newer Runtime/Data/render identity；
- host 不得自行重新获取 physical binding 或建立 retry/replay framework。

## 9. Dependency 与 Final Invariants

允许依赖实现该角色所需的 platform-neutral runtime/data/wire packages；禁止依赖 concrete games、`apps/*`、Hostra/PWA physical implementation、filesystem storage 或 executable resolution。

最终不变量：

1. Main 独占 Session/Runtime/Frame/Activation/DataAuthority；
2. Subsystem 独占 domain execution 与 authoritative Render Domains；
3. Shared State、Session Events、Renderer Data、Content 各自保持独立 authority/lifetime；
4. Presentation Event destination/provenance 由 Framework 绑定，业务不能伪造；
5. stale callback/completion 不能影响新 Frame、generation 或 Runtime；
6. DOM、Viewport、Content 和 transient Event 都不能成为第二份 business authority；
7. platform-specific carrier 与 credential 不泄漏到 author root；
8. Current 文档不以历史 milestone PASS 代替当前代码和 executable qualification。
