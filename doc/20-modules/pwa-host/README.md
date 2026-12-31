# PWA 产品组合

生产入口位于 `apps/pwa`。产品负责外壳、交互、发布策略与内容预算。框架负责把每个文档绑定到对应发行版，核验安装并维护 Worker、缓存和 Session 生命周期。

| 入口 | 职责 |
| --- | --- |
| `bundle-window-entry.ts`、`window-product.ts` | 启动状态和操作、安装、Renderer、Viewport 与表现脚本 |
| `bundle-service-worker-entry.ts`、`service-worker.ts` | 受控导航、离线外壳、Content、私有可执行模块和运行时握手 |
| `session-worker-entry.ts` | Main、SharedStateAuthority 与 SessionEventHub |
| `worker-runner-entry.ts` | 在独立 Dedicated Worker 中运行 Subsystem Runtime |

首次启动、更新进度与业务界面可以分开交付。设备采集和设置面板由游戏选择。演示入口及资格测试入口位于 [examples/pwa-demo](../../../examples/pwa-demo)，单独注册演示组件。

## 使用与验证

- [产品外壳](./product-shell.md)介绍启动钩子、状态订阅、更新与恢复操作、深链和无脚本页面。
- [离线冷启动](./offline-cold-start.md)说明构建封版、版本绑定、确认、清理以及离线保证的范围。
- [安装和下载](./bundle-download.md)说明索引、二进制 Pack、存储与断点恢复。
- [PWA 组合设计](./DESIGN.md)与 [PWA Launcher / Worker Profile](../../15-contracts/pwa-launcher-profile-v1.md)说明物理组合和权限边界。
- [资格规则](../../30-development/qualification.md)列出构建与验证要求。生产构建的冷启动场景见 [Chromium 测试](../../../apps/pwa/test/offline-cold-start.e2e.test.mjs)。
