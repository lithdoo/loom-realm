# PWA 演示与资格入口

演示组件、内存样本、演示安装选择及其 localStorage 键仅由这里的入口注册。常规演示使用 `window-entry.ts`，浏览器测试使用 `qualification-window-entry.ts`。两者都调用同一个 Window 生命周期实现。

从仓库根目录运行 `npm run test:pwa` 验证构建和浏览器行为。只生成测试站点可运行 `npm run build:qualification -w @loomrealm/pwa`。生产入口见 [PWA 构建指南](../../apps/pwa/README.md)。
