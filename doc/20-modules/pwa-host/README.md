# PWA 产品组合

> Current product entry. 实现位于 `apps/pwa`；逻辑/物理边界见本模块 DESIGN 与正式 PWA Profile，qualification 遵循 [`30-development/qualification`](../../30-development/qualification.md)。

PWA v1 为 **Implementation Frozen / Implemented**。Browser Window 只承载 Renderer / Viewport / Web Presentation；Main + SharedStateAuthority + SessionEventHub 共置独立 Session Worker；Subsystem Runtime 位于独立 Dedicated Worker；Service Worker 只承载 Content/private executable/runtime-info physical boundary。物理设备采集属于 game-owned presentation components，不属于 Framework Renderer。

Session Events 通过既有 Runner provisioning control 只传递 `session-events/install` / `session-events/result` 和 dedicated MessagePort capability；publish、subscribe 与 event delivery 全部走专用 Event port。初始 ACK 先于 business Definition import，fresh replacement 绑定到同一 Runtime-scoped logical client，旧 subscription 不复活且不 replay。

正式边界见 [PWA Launcher / Worker Profile v1](../../15-contracts/pwa-launcher-profile-v1.md) 与 [PWA 产品组合设计](./DESIGN.md)。Current implementation root 是 `apps/pwa`，browser ownership points 为：

```text
window-entry.ts
session-worker-entry.ts
worker-runner-entry.ts
service-worker.ts
```

现有 root commands `build:m16/test:m16/build:m17/test:m17/test:pwa` 作为历史命名的 CI interface 保留；它们不再定义 Current 文档阶段。Repository-pinned Playwright Chromium 是 v1 mandatory browser qualification target。任何影响 frozen topology、authority、bootstrap、installation source、Content auth seam 或 browser target 的新 subject 必须按资格规则重新验证。

## 实验性离线交付

[离线冷启动设计与复核](./offline-cold-start.md)（已实现，待审）保留最小化构建和消费方自定义外壳，仅新增 `finalizeOfflineRelease` 一个公开扩展。运行时复用 `installation-launch.json` 识别交付方式，不探测 `generation.json`。决策背景见 [ADR 0040](../../decisions/0040-pwa-offline-cold-start.md)。独立的生产构建冷启动用例已纳入 M17，覆盖边界见[实现核对](./offline-cold-start.md#implementation)。

后续的 [beta.5 安装包重试与断点续传](./bundle-download.md)说明单包与静态分片交付、安装库 v2 的更新复用、临时空间和失败边界。
