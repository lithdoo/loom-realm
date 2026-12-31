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

在仓库根目录运行 `npm run test:scope -- desktop hostra`。日常 CI 与完整资格工作流共用 `node scripts/ci/run-capability.mjs desktop`。固定的 Hostra 基线与历史测试结果可在原始记录中追溯。新版本是否需要重测由[资格规则](../../30-development/qualification.md)决定。

实现细节：[Hostra composition](./hostra-composition.md)；跨角色逻辑 API：[契约索引](../../15-contracts/README.md)。
