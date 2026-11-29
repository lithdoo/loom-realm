# Renderer 与 Web Presentation：当前实现

> 模块入口：`packages/renderer`、`packages/renderer-control`、`packages/data`。System authority 见[渲染架构](../../10-architecture/rendering-system.md)，精确协议/API 见[正式契约](../../15-contracts/README.md)。

## Responsibility chain

```text
Main current Renderer / DataAuthority
→ Renderer ControlHolder
→ per-subsystem/generation Data slot
→ Render Store + Viewport publisher + Presentation frame gate
→ retained presentation reevaluation + trusted Event publication
→ Web Projector
→ business-owned Custom Elements
```

Renderer 拥有 **readonly/current presentation replica**、Viewport publication 与 trusted Presentation Event publication/gating，不拥有 Main Session/DataAuthority、Shared State business truth 或 Subsystem RenderDomain authority。DOM/Web Component 私有状态不得 reverse-sync Store。Renderer 不拥有物理 Keyboard/Pointer/Gamepad 采集、`InputTarget`、`InputGate` 或 `input.*` Data family；这些旧 Framework input 概念已由业务组件与 Presentation Event 取代。

`PresentationResourceClient.resource(databasePath, namespace, key, expectedContentVersion)` 通过 trusted ResourceClient 获取 Content。业务元素只见 `databasePath + namespace + key` 和内容版本，不拿 bearer、filesystem path 或 physical endpoint。

## Currentness / synchronization

- Store 只接受 current carrier/generation 的合法 baseline/update；换 carrier 后旧异步 completion 不得提交到新 identity；
- presentation reevaluation 由已提交 Control topology 或 current Store commit 触发；Viewport 本身不成为新的 business authority；
- current `renderer-data/3` 的 closed message set 是 Render Update、Viewport State、Presentation Interest/Event；不存在 Framework `input.*` 消息；
- Window size 由 trusted product 通过 current Data capability 进入 bounded Viewport publisher，不创建第二条 Data connection；
- same Session/generation/render identity 保留既有 HTMLElement；换 logical participant 时退役旧 element；Data-only reconnect 保持 Renderer identity，并在完整 baseline 后恢复。
- `render.event` 只经过 Store applicability/currentness gate，不进入 Store snapshot/history；eligible Event 在同一 current carrier handler 中同步送达 exact live `receiveRenderEvent`，保持 retained commit→Event→later update 顺序；
- receiver 内 reverse custom event 在 forward callback 期间本地 FIFO staging；owner-only/session-wide publication 进入 Session Events，`"top-frame"` publication 经 Presentation frame gate 和 Data `/3` 投递；presentation throw 不退休 Data carrier，也不回滚 Store。

## Validation

Normative references：[Renderer Control v2](../../15-contracts/main-renderer-control-v2.md) · [Renderer Data Profile v3](../../15-contracts/renderer-data-profile-v3.md) · [Viewport State](../../15-contracts/viewport-state-v1.md) · [Render Update](../../15-contracts/render-update-v1.md) · [Frame-targeted Presentation Event](../../15-contracts/frame-targeted-presentation-event-v1.md) · [Web Presentation Config](../../15-contracts/web-presentation-config-v1.md) · [Web Presentation API v3](../../15-contracts/web-presentation-api-v3.md)。

验证由 Renderer/Data workspace tests、render/presentation qualification suites 与 Chromium coverage 承担。`test:m11` / `test:m13` 是历史兼容 aliases；exact-subject PASS 不能自动迁移到新的 executable/qualification-input subject。
