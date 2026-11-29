# 通信系统

> 层级：系统架构
> 状态：Active Design
> 稳定程度：Implemented / Qualified
> 主要定义：logical communication planes、MessageCarrier boundary、authority/currentness、failure、backpressure 与 physical multiplexing
> 依赖：[系统架构总览](./system-overview.md)、[Renderer/Subsystem 分层](./renderer-subsystem-protocol-layers.md)
> 正式契约：[Contract index](../15-contracts/README.md)
> 最近复核：2026-11-29

## 1. Logical Communication Planes

```text
Main ⇄ Runtime
  Subsystem Control v1
  Runtime Control v1
  Frame / Call v1

Main ⇄ Renderer
  Renderer Control v2

Renderer ⇄ Subsystem
  Data Connection v1
  Renderer Data Profile `/3`
    Render Update v1
    Viewport State v1
    Presentation Interest/Event v1

Session service ⇄ Runtime
  Shared State v1
  Session Events v1

Content service → consumers
  Content API v1
```

这些 plane 可以共享 process、socket server 或 physical carrier，但不因此共享 authority、transaction、revision、retry、failure evidence 或 global order。

## 2. MessageCarrier Boundary

Protocol package 依赖最小 ordered carrier，而不是 WebSocket、MessagePort、Process 或 DOM：

```ts
interface MessageCarrier {
  send(value: string): Promise<void>;
  receive(): Promise<string | null>;
  close(): void;
}
```

具体形状以 `@loomrealm/wire` 公开类型为准。关键约束：single reader、serialized writer、ordered application units、terminal first-wins、bounded/explicit failure。Carrier identity 永远不是 Session/Runtime/Frame/Data business identity。

Transport chunk、WebSocket frame 或 MessagePort task 不是 application unit。Encoding/validation 必须在 protocol owner 内完成，platform adapter 不得静默修正 malformed payload。

## 3. Control Planes

### Main ⇄ Runtime

Runtime Control/Frame Call 建立 Runtime identity、initialize/ready、Frame dispatch/outcome 与 failure convergence。Runtime Control payload 不承载 Renderer Data、Shared State values、Session Event business payload 或 Content bytes。

### Main ⇄ Renderer

Renderer Control v2 发布 current Session、runtimes、Frame stack、Activation 与 DataAuthorities：

```text
hello(protocolVersions: [2])
→ exact current snapshot
→ monotonic state publication
→ retire / terminal
```

Control v2 没有 `InputTarget`。Renderer 从 current stack Top Frame 派生 trusted Presentation destination lease。Physical Control connection existence 不自动建立 current participant；Main commit 才建立 authority。

## 4. Renderer Data `/3`

Current identity：

```text
loomrealm.renderer-data/3
= Render Update v1
+ Viewport State v1
+ Frame-targeted Presentation Interest/Event v1
```

Subsystem → Renderer：Render 与 Presentation Interest。Renderer → Subsystem：Viewport 与 Presentation Event。Framework `input.*` family 已移除；收到旧消息必须按 unknown/wrong-profile fail closed。

Data currentness 是：

```text
committed DataAuthority identity
× trusted physical binding
× current peer generation/profile
× child-protocol applicability
```

Platform Broker 只负责 candidate provisioning/settlement，不拥有 identity 或 currentness。Same-generation reconnect 需要 fresh baseline/Interest；不重放 transient Event。

## 5. Presentation Event Cross-plane Composition

Web Presentation v3 publication 有三条路径：

```text
broadcast omitted/false → owner-only Session Events publication
broadcast true          → Session-wide Session Events publication
broadcast "top-frame"   → Renderer Data `/3` Presentation Event
```

Top Frame admission：

```text
current source context
∧ current Control v2 destination lease
∧ current Data `/3` binding/generation
∧ matching Presentation Interest
→ one Frame-scoped delivery
```

业务不能提供 destination/source authority fields。Event listener 可以调用其已有 business capabilities，但 Event 本身不创建 Frame/Activation/DataAuthority 或 mutation permit。

## 6. Render Communication

Render Update 使用 retained authoritative state：registry → snapshot/patch commits → Renderer replica。Failed candidate 不修改 Store；fresh carrier 必须完整重建 baseline。

`render.event` 是 transient forward intent，不进入 Store，不等于 Session Event，也不等于 reverse `presentation.event`。三者必须按各自 contract 命名和路由。

## 7. Shared State Plane

Shared State 承载 current shared mutable business facts：read/list/commit/subscribe、record versions、OCC 与 commit revision。

它不消费 Frame/Activation/DataAuthority，不属于 Runtime Control/Data/Profile，也不因为调用发生在 Frame handler 中就获得或失去 authority。Mutation evidence 必须区分 accepted/rejected/conflict/outcome-unknown；ambiguous result 不自动 replay。

Binding loss 终止旧 physical subscriptions，但不必终止 still-live logical client/Runtime。Fresh binding 需要 fresh subscribe/baseline。

## 8. Session Events Plane

Session Events 是 transient exact-channel distribution：

- channel 是唯一 routing key；type 是 business discriminator；
- source subsystemKey 由 Runtime binding 派生；
- zero subscriber publish 可成功；self-delivery 允许；
- one subscription one serial listener lane；
- overflow 显式 terminal，不 silent drop，不 retroactively fail accepted publisher；
- no history、replay、request/response 或 RPC semantics。

Listener throw/rejection subscriber-local isolate。Binding loss 后旧 subscription `binding-terminal`；fresh binding 不 reattach 或 replay。

## 9. Content Plane

Content API 是 installation-scoped readonly access。消费者使用 logical databasePath/namespace/key；filesystem path、HTTP bearer、origin、OPFS、FSDB importer/transport 都是 private physical mechanics。

Content 不复用 Renderer Data、Shared State 或 Session Events。Large bytes/resource streaming 的 backpressure/teardown 由 Content realization 自己负责。

## 10. Failure Boundary

```text
malformed / wrong direction / wrong authority
→ current protocol peer terminal according to its contract

business handler throw/reject
→ local isolation unless the public contract explicitly says fatal

physical carrier loss
→ terminal that binding/peer
→ no automatic cross-plane Runtime/Session failure

authority invariant fatal
→ owner self-terminal/report
→ Main commits Session terminal/unwind where required
```

一个 plane 的 failure 不能由 platform adapter 擅自升级成另一 plane 的 rollback/retry/reset。

## 11. Backpressure

Backpressure 必须由各 protocol 的 observable semantics 决定：

```text
Control latest state      → bounded latest-state publication
Renderer Data writer      → one serialized writer / Promise backpressure
Presentation queue        → per target FIFO, no fixed-threshold silent drop
Shared State              → explicit request/result evidence
Session Events            → bounded subscription lane / explicit overflow terminal
Content                   → resource-specific read/cancel semantics
```

共享 carrier 时需要独立 discriminator/correlation、flow-control accounting 与 failure evidence；低优先级 traffic 不得无限饿死 State/Control。共享 transport order 不构成 cross-plane business order。

## 12. Diagnostics

Logs/metrics 可以关联 Session、Runtime、subsystemKey、generation、request/correlation id，但不得泄露 bearer、capability path、raw credentials 或 business-private payload。Diagnostics 不得进入协议 authority 或改变 failure outcome。

## 13. Final Invariants

1. logical plane 先于 physical topology；
2. one authority has one owner；carrier existence does not create authority；
3. Control v2 与 Data `/3` 是 current Renderer cohort；
4. no Framework `InputTarget`/`InputGate`/`input.*` path；
5. Data、State、Events、Content 不互相复用为 generic bus；
6. malformed protocol 与 business callback failure 分层处理；
7. binding loss 不自动 reset unrelated plane；
8. ambiguous mutation/publish 不自动 retry；
9. fresh binding requires fresh baseline/subscription/Interest；
10. shared carrier does not create shared authority、transaction or global order。
