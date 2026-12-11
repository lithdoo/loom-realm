# Hostra Desktop：当前产品组合

> 代码：`apps/desktop`、`packages/game-launcher-hostra`；system decision：[ADR0034](../../decisions/0034-hostra-owned-desktop-composition.md)。本文描述 Current physical composition，不维护 live PASS dashboard。

## Physical ownership

```text
Hostra shell
  Electron / BrowserWindow / host RPC
  └─ HOSTRA_SUBCMD
      LoomRealm Desktop plain Node process
        ├─ Main / SharedStateAuthority / SessionEventHub / RuntimeHosting → Runner
        ├─ Desktop Data Broker
        ├─ Content Service + trusted shell
        ├─ Renderer Control carrier
        └─ Data settlement carrier
             ↔ Hostra-owned BrowserWindow trusted Renderer
```

Hostra shell 唯一拥有 Electron、BrowserWindow、preload 与 direct child lifecycle；`apps/desktop` 不能重新创建独立 Electron main 或复制 Main authority。`@loomrealm/game-launcher-hostra` 负责 Game Entry + launch manifest PREPARE 与 Node Runner realization；Hostra outer shell 不是 logical Game Launcher。

Hostra JSON-RPC 仅用于 bounded host control（例如 window open/close/event），不承载 Renderer Control/Data application、Content、Presentation Event 或 Render protocol。

每个 Runner 使用独立、host-generated、loopback capability-path Events WebSocket。该 carrier 不复用 Runtime Control、Shared State、Renderer Data、Content 或 Hostra RPC；Runner 在 business Definition import 前完成初始绑定并清除 `LOOMREALM_HOSTRA_SESSION_EVENTS_ENDPOINT`。

## Identity / lifetime / security

- trusted top-level navigation 才建立新的 document/Renderer lifetime；subresource/iframe 不得冒充 Renderer；
- reload：same Hostra window、fresh Renderer logical identity；
- same-generation Data replacement：preserve Renderer identity、replace physical Data pair；
- window close、signal、RPC/start failure 汇入单一幂等 termination funnel；
- product requires non-empty `HOSTRA_RPC_TOKEN`；Hostra 自身更宽松的部署能力不放宽 LoomRealm product policy。

## Validation

Current CI/release interfaces are `node scripts/ci/run-capability.mjs desktop` and `desktop-full`。退役的 M15 command names 只作为历史 evidence 保留，不应在当前操作手册中调用。冻结 Hostra baseline 与 historical exact-subject evidence 仍可从 legacy M15 ledger 追溯；新的 behavior/input subject 是否需要重测由[qualification 规则](../../30-development/qualification.md)决定。

实现细节：[Hostra composition](./hostra-composition.md)；跨角色逻辑 API：[契约索引](../../15-contracts/README.md)。
