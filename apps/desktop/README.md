# `@loomrealm/desktop` — Hostra-owned product composition

Canonical Desktop topology：

```text
Hostra shell
└─ HOSTRA_SUBCMD plain Node apps/desktop/dist/main-entry.js
   ├─ Main + SharedStateAuthority + RuntimeHosting-owned Runner
   ├─ prepared readonly Content service
   ├─ navigation-only trusted document route
   ├─ one-shot loopback Renderer Control capability
   └─ document-scoped loopback Data settlement
      └─ Hostra-owned BrowserWindow trusted Renderer
```

Hostra exclusively owns Electron、BrowserWindow、preload and direct subprocess lifecycle. Desktop consumes only the bounded Hostra host-control surface；application Control/Data/Content/Input/Render remain LoomRealm contracts and do not travel over Hostra RPC。

LoomRealm Desktop requires a non-empty `HOSTRA_RPC_TOKEN` as concrete product security policy. Reload creates a fresh Renderer identity while preserving Hostra `windowId` and Main/Runner/game truth；same-generation Data replacement preserves Renderer identity。

## 产品入口

产品通过 `LOOMREALM_DESKTOP_INSTALLATION_ROOT` 指定安装根目录。以下两个环境变量接受 JSON 对象，也可由宿主直接传给 `startDesktopProduct`。

- `LOOMREALM_DESKTOP_WINDOW` 对应 `window`，例如 `{"title":"示例游戏","width":1280,"height":720}`。省略的字段交由 Hostra 决定。固定版 Hostra 不支持原生图标和全屏，传入 `icon` 或 `fullscreen: true` 会返回能力错误。可信页面地址和窗口标识由 Desktop 创建。
- `LOOMREALM_DESKTOP_DEADLINES` 对应 `deadlines`，例如 `{"frameDeadlineMs":450000}`。Main 和 Runner 共用同一帧看门狗时长。其余字段与各自的 `MainPolicy`、`HostraRunnerPolicy` 一致。退出时须满足 `terminationGraceMs < terminationDeadlineMs < 1000`，因为固定版 Hostra 在发出终止信号 1000 毫秒后强制结束子进程。

Content 按文档和运行会话分别授权，活跃期按需续租。文档关闭或重载会撤销旧令牌。并发读取繁忙时，已授权的请求按到达顺序等待，可通过取消请求释放等待位置。Content 按对象校验再发送，大对象需要系统临时目录有足够空间。Data 与 Control 使用独立通道，分片传输对上层保持单条消息语义。

在仓库根目录运行 `npm run test:scope -- desktop hostra` 验证桌面和启动器集成。固定 Hostra 版本和 CI 环境见[桌面模块](../../doc/20-modules/desktop-host/README.md)，证据有效期见[资格规则](../../doc/30-development/qualification.md)。
