# Beta 发布

LoomRealm 的 Beta 发布包含两类产物：19 个公开 npm 包构成一个固定版本组；PWA 与 Desktop composition 是独立产品构建产物。所有公开包必须使用完全相同的版本，内部依赖必须精确锁定到该版本。

## 支持范围

- Node.js 20 与 24 是 Beta qualification 矩阵；
- npm 包发布到 `beta` dist-tag，不占用 `latest`；
- PWA 产物是 `apps/pwa/dist` 的静态站点压缩包；
- Desktop 产物是 `apps/desktop/dist` 的 LoomRealm composition，运行时仍依赖 qualification 中固定的 Hostra baseline；
- 当前许可证状态是 `UNLICENSED`。公开发布需要负责人明确确认，而不是由 CI 推断授权。

## 准备版本

```sh
npm run release:set-version -- 0.1.0-beta.1
npm install --package-lock-only --ignore-scripts
npm run release:check
npm audit
npm run docs:check
npm run docs:build
```

`release:check` 会删除 19 个公开包的 `dist`，按内部依赖拓扑重新构建，创建真实 tarball，检查每个 `exports` 目标、README、JavaScript、声明文件与未声明运行时依赖，然后在临时 consumer 中安装并导入全部 tarball。产物 manifest 同时记录源码 commit；发布脚本只接受与当前 checkout 完全一致的 commit。它不会接受旧构建残留、空包或来源不明的产物。

## 发布门禁

1. 合并目标提交，并为同一 SHA 手动运行 `Full Qualification`；Linux/Windows 的 Node 20/24 与 frozen-Hostra Desktop summary 必须全部成功。
2. 手动运行 `Beta Release`，将 `release_ref` 设为该 SHA。先保持 `publish=false` 检查生成的 npm、PWA、Desktop 产物与 SHA-256 清单。
3. 确认版本、变更日志与许可证决定后，再以 `publish=true` 重跑。若保持 `UNLICENSED`，必须同时明确勾选 `allow_unlicensed_publish`。
4. 工作流先核对完整的 19 包 inventory 并验证全部 tarball 校验和；只有整批预检通过后，才按拓扑顺序发布 npm tarball、创建 prerelease GitHub Release，并附上同一批构建产物。

环境 `beta-release` 应启用人工审批，并配置 npm automation token `NPM_TOKEN`。发布工作流只接受同一 SHA 已成功的 `Full Qualification` 结果。

## 回滚

npm 已发布版本不可覆盖。发现问题时停止产品部署，对受影响版本执行 `npm deprecate <package>@<version> "reason"`，恢复上一个已知良好 Beta 的部署产物，并发布递增的 Beta 修复版本。不得移动或重写已有 Git tag；修复证据必须对应新的提交 SHA。
