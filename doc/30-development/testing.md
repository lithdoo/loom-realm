# 测试策略

## 选择入口

在仓库根目录使用 Node.js 20 或 24 和仓库锁定的 npm 版本。首次安装依赖时运行 `npm ci`。浏览器测试需要与仓库 Playwright 版本匹配的 Chromium，可用 `npx playwright install chromium` 安装。

| 任务 | 命令 | 范围 |
| --- | --- | --- |
| 日常开发 | `npm test` | 按本地改动选择受影响的测试。没有改动或无法确定范围时运行全部常规测试，含浏览器。常规测试包含稳定性场景的短版。 |
| 核心回归 | `npm run test:core` | 17 个框架和桌面工作区的测试，以及核心契约、仓库治理和最小消费示例。 |
| PWA 回归 | `npm run test:pwa` | 安装、更新、离线启动、协议和浏览器端交互。 |
| 指定范围 | `npm run test:scope -- shared-state session-events` | 一次选择一个或多个范围，合并重复的工作区构建和测试文件。 |
| 稳定性 | `npm run test:stability` | 执行长期稳定性用例。 |
| 全量回归 | `npm run test:regression` | 包含常规测试、稳定性专项、仓库契约、浏览器、固定 Hostra 基线、最小消费示例和数据夹具。 |

`test:scope` 支持以下范围，可以组合使用。

- 框架与协议有 `core`、`shared-state`、`session-events`、`contracts`。
- 内容与数据有 `content`、`fixtures`。
- 表现与交互有 `presentation`、`controls`、`schema-form`、`dialogue`。
- 宿主有 `desktop`、`hostra`、`pwa`、`pwa-unit`。
- 长期稳定性用例使用 `stability`。

在命令末尾加 `-- --plan` 可以只检查执行计划，例如 `npm run test:regression -- --plan`。指定范围时直接写 `npm run test:scope -- pwa controls --plan`。计划会列出按依赖排序的构建、普通测试、浏览器测试和单独选择的稳定性用例。实际执行会打印分阶段和总耗时。

例如，同时修改输入控件、对话和表单时，可以一次选择三个范围。

```sh
npm run test:scope -- controls dialogue schema-form
```

运行完整回归前，确认 Hostra 源码位于相邻的 `../hostra`，或通过 `HOSTRA_SOURCE_DIR` 指向检出的源码目录。[桌面基线测试](../../test/m15-boundary.test.mjs)校验 Git 提交、Hostra 和 Electron 的版本。CI 的桌面任务还会准备固定版本的原生运行环境并启用沙箱。

## 覆盖与执行

| 责任范围 | 主要验证内容 |
| --- | --- |
| Foundation、Wire 与协议包 | 传输、编码、消息结构及协议一致性 |
| Main 与 Shared State | 会话权限、共享数据生命周期 |
| Subsystem | 业务域执行与渲染域的写权限 |
| Renderer | 只读副本、视口和表现事件的投递条件 |
| Platform 与启动器 | 进程和 Worker 的托管、授权与绑定有效性 |
| 游戏库 | 组件行为及调用方可观察的业务语义 |
| 桌面和 PWA | 宿主安全、生命周期、物理存储、跨进程恢复以及同一输入的逻辑结果 |

包级和契约测试负责覆盖协议边界与失败分支。端到端测试保留浏览器重启、真实文件系统或进程退出等无法在包级验证的行为。

- 测试复用生产协议和授权路径，不引入额外的业务状态、补丁协议或重试机制。外部设备可以用替身模拟，校验对象仍需经过生产入口。
- 聚合任务按依赖关系组织构建，同一轮只运行一次选中的测试文件。需要主机、浏览器或特定平台的测试应保留相应的执行环境。
- 对耗时做前后比较时，记录平台、Node 版本、范围、构建条件、总耗时及通过和跳过的用例数。常规测试和完整回归应分别比较。

## 文档与发布

文档和发布验证独立执行。文档变更运行以下两条命令。

```sh
npm run docs:check
npm run docs:build
```

发布包变更另运行 `npm run release:check`，验证干净构建和打包后的隔离安装。跨平台发布证据由 GitHub Actions 的 `Full Qualification` 工作流提供。被测提交、环境与测试输入的有效期遵循[资格规则](./qualification.md)。历史记录里的阶段命令只用于追溯原始结果。
