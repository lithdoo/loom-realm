# 测试策略

测试目标不是“消息能通”，而是证明每层不能绕过 authority、lifecycle、failure domain、public author API 与 frozen seam。

## Evidence ownership

```text
Foundation / Wire          carrier + bounded encoding mechanics
Protocol packages          schema/profile validation + conformance
Main / Shared State         session authority + shared state lifecycle
Subsystem                  domain execution + RenderDomain authority
Renderer                    readonly replica + Viewport/Presentation gate
Platform / Launchers       physical hosting/provisioning/currentness
Game libraries             business semantics and consumer behavior
Apps                        product-level physical/security/lifecycle E2E
```

Nearest owner owns nearest evidence；大 E2E 不替代 package/contract tests。

## Current root gates

当前维护的根级入口如下；已经退役的 Map/M14 与旧 Desktop/M15 命令只保留在历史 qualification ledger 中，不再是可执行接口：

```text
npm run test:m11           render replication/current render path
npm run test:m12           content/storage integration
npm run test:m13           web presentation
npm run test:m16           PWA runtime
npm run test:m17           PWA product/equivalence
npm run test:pwa           PWA aggregate
npm run test:regression    repository regression
node scripts/ci/run-capability.mjs desktop       current Desktop product delta
node scripts/ci/run-capability.mjs desktop-full current Desktop full qualification
npm run release:check      clean build + packed-package isolation check
```

这些 `mXX` 是仍在使用的兼容 command aliases，不定义 Current 文档信息架构。完整发布证据由 GitHub Actions 的 `Full Qualification` workflow 提供；不得只改名字而降低 coverage 或 required-check fail-closed 语义。

## Test rules

- no test-only business truth；
- frozen seam 存在时，不直接注入 authority 绕过生产路径；
- 不为测试新增平行 state/patch protocol；
- physical-edge fake 只能替代物理外部依赖，不能替代被测 production seam；
- 不因 test convenience 引入 registry/manager/retry/framework；
- Desktop/PWA 比较 logical outcome，不要求 physical implementation 相同。

精确 qualification 是否有效由[资格规则](./qualification.md)决定，而不是由脚本历史名称决定。
