# Main 与 Runtime：当前实现

> 模块入口：`packages/main`、`packages/runtime-control`、`packages/subsystem`、`packages/platform-ports`、`packages/shared-state`。本文描述 Current ownership/realization；精确协议见[正式契约](../../15-contracts/README.md)，qualification 规则见[30-development](../../30-development/qualification.md)。

## Authority ownership

Main 是唯一 **Control Authority**：拥有 Session/Runtime lifecycle、Frame/Stack、Activation、Renderer currentness、AuthorityRevision、DataAuthority 与 failure unwind。Platform、Renderer、Data Broker、Hostra/PWA physical host 都不能复制第二份 control authority。

Shared State 是 sibling authority：

```text
Main                           SharedStateAuthority
Session / Runtime / Frame      shared mutable Records
Activation / DataAuthority     record versions / OCC
DataAuthority / unwind         commit revision / subscriptions
```

Shared State 不拥有 Frame/Activation/DataAuthority；Main 不拥有 business record values/OCC。Shared State fatal 只报告无法维持自身 invariant 的 fact，**Main 唯一提交 Session terminal 与 Runtime/Frame unwind**。

Session Events 同样是 sibling infrastructure plane。`SessionEventHub` 只拥有 transient routing/delivery mechanics；Main 仅通过 `MainSessionEventsFatalSource` 接收 latched fatal fact，不读取 channel、type、payload、subscription 或 physical binding。Hub 先 self-terminal，Main 再独占提交 Session terminal/unwind。

## Bootstrap / runtime composition

```text
Game Entry + Platform Launcher PREPARE
    ├─ LogicalGameBootstrap → Main
    └─ PreparedSharedStateDefinition → Shared State

required authorities READY
→ RuntimeHosting
→ Runner / Subsystem
→ Renderer current participant
→ DataAuthority / platform Data provisioning
```

Main 不消费 raw installation document、Shared State values、Save/Load document、module URL/path、Node/Worker object、DOM 或 Hostra RPC payload。Save/Load 是 business workflow：Subsystem 在 Runtime 启动后通过普通 SharedStateClient read/commit 实现。

`DataConnectionAuthoritySink` 只发布 current DataAuthority view；platform broker 负责 physical candidate/carrier，不接管 logical generation/profile。Data carrier loss 不自动产生新 Session/authority，也不重置 Shared State。

## Core invariants

- Runtime launch/auth/ready、Frame activation 与 current Renderer/DataAuthority 由 Main 仲裁；
- Renderer identity 只能通过合法 current hello/transaction 收敛，physical acquire 本身不创建 authority；
- Main-owned control mutation 遵守现有 causal barrier 与 fixed-point unwind；
- Shared State ordinary invalid/conflict/listener/binding failure 不自动触发 Main control transition；
- physical State binding lifetime != Runtime-scoped logical SharedStateClient lifetime；ambiguous commit 不自动 replay；
- current Data identity 固定为 `loomrealm.renderer-data/3`；消息集与 currentness 以 [Renderer Data Profile v3](../../15-contracts/renderer-data-profile-v3.md) 为准。Control 使用 protocol v2，并通过 `dataProfile` 发布 `/3` identity。

## 使用与验证

Current semantics 入口：[Runtime Control](../../15-contracts/runtime-control-profile-v1.md) · [Frame / Call](../../15-contracts/frame-call-protocol-v1.md) · [Renderer Control v2](../../15-contracts/main-renderer-control-v2.md) · [Data Connection](../../15-contracts/renderer-subsystem-data-connection-v1.md) · [Renderer Data v3](../../15-contracts/renderer-data-profile-v3.md) · [Shared State v1](../../15-contracts/shared-state-v1.md)。

验证由对应 workspace、integration 与 qualification suites 承担。现有 `test:mXX` 名称只是兼容 command alias；是否需要 requalification 由具体 behavior/qualification-input change 与 subject/staleness 决定，历史 ledger 只作 evidence。
