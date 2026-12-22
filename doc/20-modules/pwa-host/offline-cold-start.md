# PWA 离线冷启动设计与复核

> 本文记录旧交付格式的设计与验证。当前发行文件、安装存储和断点恢复以 [Installation V2](./bundle-download.md) 为准。

> 状态：Draft / Experimental，配套 [ADR 0040（Proposed）](../../decisions/0040-pwa-offline-cold-start.md)。已实现实验版本，未取得正式资格。
>
> 复核基线：2026-12-17，LoomRealm `0b7d896e`（`v0.1.0-beta.3`）。
>
> 现行定义以 [PWA Launcher Profile v1](../../15-contracts/pwa-launcher-profile-v1.md)、[PWA 组合设计](./DESIGN.md) 和 [Content API v1](../../15-contracts/content-api-v1.md) 为准。第 1 节描述基线和前期实验。第 2 至 7 节给出设计和验收目标，分支实际覆盖及限制见[实现核对](#implementation)。

**修订结论**　外壳由消费项目自行配置。框架仅新增一个[离线资源封版函数](#seal)，将清单写入现有 `installation-launch.json`。[正常受控导航只向源站读取一次 launch](#handoff)，不请求 `generation.json`。同一份运行时自动识别发布版本、管理安装与缓存、判断本轮启动是否成功。消费项目无需在构建前选择运行时，也无需在浏览器里注册任何离线接口。

**框架目标**　一次在线启动通过框架验证并提交后，完全退出浏览器，清空普通 HTTP 缓存，保留同一配置中的注册和站点数据。断网从产品目录或对应 start_url 打开，复用同一安装创建全新 Session，建立 Renderer 并完成首个有效投影，全包请求数为零。

**边界**　当前 scope、controller 代际、启动记录、缓存和安装须仍然有效。安装了图标、获得持久化许可或下载了外壳均不足以证明可离线启动。能否进入可交互游戏场景由产品另行验收。首次断网安装、清除站点数据后恢复、后台继续游戏、存档恢复、任意深链和跨代无条件回滚不在保证范围内。

## 1. 复核发现与证据边界

### 1.1 实际启动路径

| 检查点 | 当前代码事实 | 对设计的影响 |
| --- | --- | --- |
| 构建 | [build-bundle.mjs](../../../apps/pwa/scripts/build-bundle.mjs) 以 `bundle-window-entry.ts` 生成 `window.js`，默认 HTML 直接引用它。另一路 `build.mjs` 使用 demo 或 qualification 入口 | 不能把 demo 测试等同于 bundle 产品验收，也不能把 `bootstrap.js` 列为所有产品的必需文件 |
| 取得身份 | [bundle-window-entry.ts](../../../apps/pwa/src/bundle-window-entry.ts) 的 `readLaunchIdentity()` 以 `no-store` 读 `installation-launch.json`。非 OK 或对象形状不符返回 null 后尝试全包。fetch 拒绝或 JSON 解析抛错直接使准备失败 | 已安装也依赖网络。单独 503 与网络拒绝现状不同。全包分支没有强制与先前 launch 做身份和 presentation 配对 |
| 时序 | [window-product.ts](../../../apps/pwa/src/window-product.ts) 的 `prepare()` 在排队前运行。`startFreshSession` 才执行 gate、GC、检查 complete、创建 Renderer 和 Session Worker。恢复路径沿用内存中的 `selectedLaunch` | 消费方先注册 SW 不能替代框架校验。异步准备、恢复及重试均需纳入同一个生命周期检查 |
| SW | [service-worker.ts](../../../apps/pwa/src/service-worker.ts) 仅处理 base 下的 runtime-info、私有 executable 及 Content。没有首页、脚本和启动 JSON 的响应。install 不跳过等待，activate 不认领页面 | 断网新导航可在 Window 运行前失败。已有安装、OPFS 和活跃注册不足以启动 |
| controller | [service-worker-gate.ts](../../../apps/pwa/src/service-worker-gate.ts) 在 await 前捕获 controller，握手解析协议，不等 waiting。首装最多正常 reload 一次。当前 marker 不分 scope，已有 controller 分支未核准产品 scriptURL 和精确 scope | 握手成功不证明正在执行的 Window、Worker 文件属于该代，根注册也可能控制子目录 |
| 安装 | [installer.ts](../../../apps/pwa/src/installer.ts) 与 [installation-store.ts](../../../apps/pwa/src/installation-store.ts) 使用同源 IDB `loomrealm-pwa-installations-v1` v1、`installations` store 和 OPFS `loomrealm-pwa/installations/{rootId}/objects`。写入后回读校验，staging 核对 root 后单记录 publish 为 complete | `reusablePwaInstallation` 只查 complete 和 databasePath 兼容性。记录不含 scope、bundleId、presentation。按目录和 bundleId 分区的 localStorage 值只是安装 ID 提示，串指另一个 complete 仍可能被接受 |
| 运行 | [Session](../../../apps/pwa/src/session-worker-entry.ts) 在 PREPARE 前探测 runtime-info，校验两个持久清单的大小和哈希并复读安装代际。[Launcher](../../../packages/game-launcher-pwa/src/index.ts) 精确匹配 subsystem、验证索引并冻结投影。[Runner](../../../apps/pwa/src/worker-runner-entry.ts) 导入业务模块前再探测 | runtime-info 仅报告 SW 三元组，不证明安装或调用者代码身份。安装 generation 与 SW generation 是不同变量 |
| 成功与清理 | Session 在调用 `runMain` **之前**发 `main-started`，Window 此时设 `ready`。启动 GC 以独占 maintenance 锁回收 staging/invalid，安装持共享锁。卸载先退役再删对象、记录 | ready 不能证明首场景成功。现有 GC 不回收被替换的 complete，也不保护未来新增的快照引用 |

Profile §11 示例与实现还有既存差异。`bootstrap-protocol.ts` 的闭合 Session 校验和发送端含 `hostLifecyclePort`、`hostLifecycleState`，示例没有。`pageshow(persisted)` 按 Profile §21 和实际代码创建新 epoch，不能从模块 §8 的简述推导可复用旧 Session。另行核对这些文档差异。本提案不向任何 bootstrap 增减字段。

### 1.2 消费方与成本

只读核对消费库 `adventure-island` 的 HEAD `90b48699d`，其 `frameworks/loom-realm` gitlink 指向上述框架提交。World Travel 的 `projects/world-travel/scripts/pwa/build-staging.mjs` → `install-shell.mjs`，Boss Battle 的 `projects/boss-battle/scripts/build.mjs` → `shell.mjs`，均在框架构建后写最终 HTML、`bootstrap.js`、manifest 和图标。`tools/pwa/product-bootstrap.mjs` 检查 scriptURL，注册窄 scope、必要时 reload 后 import Window。`startup-status.mjs` 的进度观察不能作为提交凭证。

本机两个 `dist/staging/{appId}` 样本按原字节计数。用 generation、NUL 和剥离构建器外层 bundleId 及末尾换行后的 payload 重算，两者均与各自 launch 的 bundleId 一致。两份 SW 字节哈希相同，generation 同为 `pwa-v1-ef8b5c63886867eaabc06685b6328828`。这些是已有文件的测量，未重新构建或证明它们的来源 SHA。

| 产品 | appId / scope | 外壳九文件（字节） | installation-bundle.json（字节） |
| --- | --- | ---: | ---: |
| World Travel | `adventure-island` / `/pwa/world-travel/` | 984,799 | 439,326,763 |
| Boss Battle | `boss-battle` / `/pwa/boss-battle/` | 1,004,842 | 95,075,502 |

外壳统计含首页、bootstrap、Window、Session、Runner、launch、manifest、两个 PNG，不含浏览器管理的 SW 脚本。文件长度不等于压缩传输、解码峰值或 OPFS 用量。两个 appId 也不能由目录名推断。

### 1.3 已知实验与缺口

- 此前 lrss-msc 的本机 Playwright Chromium 153 排查中，两产品在线安装、刷新复用正常。单独阻断 launch 得到 `Failed to fetch`，断网开新页得到 `ERR_INTERNET_DISCONNECTED`。测试服务器临时注入按 scope 预缓存前六项并在网络失败时回退后，清 HTTP 缓存、退出并离线重启，同一 installationId、新 sessionEpoch，地图、角色和 11 个 NPC 就绪，未再请求全包。manifest 和图标仍有离线错误。仅作为转述的可行性证据，未纳入仓库实现。
- [M16/M17 历史验收说明](../../30-implementation/pwa-m16-m17-qualification.md) 与 [installation-content.e2e.test.mjs](../../../apps/pwa/test/installation-content.e2e.test.mjs) 的离线读发生在已运行页面。`lifecycle.e2e.test.mjs` 的更新使用额外生成的测试 SW，未交付两套真实外壳。消费方 `tests/delivery/pages-coexistence.test.mjs` 覆盖根注册并存、交错安装、刷新中断、更新及两份 JSON 同返 503 后失败与重试，未覆盖完全退出后的离线升级。
- **复核结论**　实验足以定位缺口，不能证明逐文件回退安全。需把外壳、启动身份和已验证安装作为一次选择，并在真实产品和 Android/TWA 重新取证。

### 1.4 文档与 Worker 版本绑定实验

为判断能否保留产品原始 URL，使用本机 Playwright 1.63.0、Chromium 153.0.8010.12 和临时回环服务运行独立探针。保持两个页面同时打开，交付相同的 `bootstrap.js → window.js` URL，给两次导航分别分配版本 1、2。在导航响应前按目标客户端 ID 保存映射，探针用 Cache Storage 存放映射。以下是这个样本的观察。

| 检查 | 结果与修订 |
| --- | --- |
| 两页同 URL 的入口和动态 import | 两页各读到自己的版本。通过调试协议停止 SW，观察到新全局实例，页面再次 fetch 和消息查询仍分别得到 1、2。文档绑定可以保留产品 URL |
| Window → Session → 嵌套 Runner | 两个 Worker 构造请求均可见来源。只靠逐级传递 clientId 的实验在 Runner 内立即发出的探测上失败，两页该次 fetch 的 clientId 均为空。改为仅在框架 Worker 构造 URL 上传递版本，两页的 Runner 均读回预期版本，内部 fetch 仍无可用 ID |
| 证据边界 | 仅验证了路由机制。没有运行真实游戏、IDB 提交、浏览器完全退出后的离线冷启动、自动 manifest/图标获取或 TWA。不能假定所有浏览器、所有请求都带 clientId |

### 1.5 复用 launch 的试算与请求实验

**两份 staging 的内存试算**　按 §2.2 的格式，使用示例 release 12、八个外壳文件和全包的长度与 SHA-256，采用紧凑 UTF-8 JSON 加末尾 LF。World Travel 的 `installation-launch.json` 从 1,017 变为 2,569 字节，Boss Battle 从 1,116 变为 2,662 字节。排除清单后，两份基础摘要各自等于原 launch 的文件摘要。重复封版结果相同。只改发布号或模拟首页变更时，完整摘要改变，基础摘要不变。改 presentation 时基础摘要改变。两份 `generation.json` 的字节均保持不变。试算未写回 staging。

**独立 HTTP 探针**　使用本机 Playwright Chromium 153.0.8010.12 和临时回环服务。SW 在导航时取得 launch，按目标文档 ID 把响应字节存入 IDB，Window 以 `no-store` 访问相同 URL。两个标签分别收到两字段样本和带扩展的简化样本。停止 SW 后校验全局实例已更换，再读仍各自命中原字节。

| 操作 | 源站 launch | 源站 generation.json | 源站全包 |
| --- | ---: | ---: | ---: |
| 两次受控导航，两个 Window 合计四次读取，含 SW 重启 | 2 | 0 | 0 |
| 另一次导航返回 503，再从该无绑定文档读取，探针本地拒绝 | 1 | 0 | 0 |

该探针只验证按文档交接和网络计数。没有运行实际产品封版器、完整清单校验、安装、离线恢复或真机测试，不能据此宣称新实现已通过资格。

## 2. 责任边界

[ADR 0032](../../decisions/0032-game-library-example-boundary.md) 将具体游戏语义留在框架之外。[平台组合](../../10-architecture/platform-composition-system.md)和[启动系统](../../10-architecture/runtime-bootstrap-system.md)把安装获取、Launcher PREPARE 和运行时权限分开。离线能力只扩展浏览器交付与安装复用的范围。

| 所有者 | 负责 | 不开放的权限或依赖 |
| --- | --- | --- |
| 消费项目 | 打包游戏输入，选择 appId、basePath，自己编写或生成首页、入口脚本、CSS、manifest、图标、全屏与主题，自行设计产品界面、负责部署、TWA 和可玩性验收 | 无须知道框架 Worker 列表、缓存键、安装表或握手细节。不能改写框架产物、替换同 scope SW 或办理安装提交 |
| 默认构建器 | 校验输入，生成最小可运行首页、四个入口、launch、全包和 generation 信息 | 不扫描产品目录，不引入网站生成器、品牌选项、图标处理、TWA 或服务器配置 |
| 可选封版器 | 核对构建结果和声明，只向 launch 写入最终清单 | 不解析产品业务，不生成或修改 HTML、CSS、JS、manifest 和图标，不要求特定外壳工具 |
| SW | 自动识别交付方式，按受控文档固定交付版本，校验并保存外壳，读取已提交引用，拒绝错代 | 不安装游戏、不决定首场景是否可用、不写启动成功指针、不启动 Session、不代理全站 |
| Window | controller gate、取得或复核安装、固定 presentation、按框架证据提交或撤销可启动记录，管理引用和必要的恢复提示 | 不向 Main 传 URL、安装细节或版本策略，不手工执行 Launcher PREPARE |
| Session / Runner | 增加自身构建代际比对，沿用 runtime-info 探测及原失败链 | Session 内 Launcher 仍只接收 `{installationId}`。Main、SharedStateAuthority、SessionEventHub 分权，业务 Worker 仍由 RuntimeHosting 创建，保留 State 绑定和 Session Events 初始 ACK 屏障 |

产品可以完全沿用最小首页，也可以将它替换为自己的页面。两个选项都能在不启用离线功能时运行。能否从桌面安装、能否离线冷启动以及游戏安装是否完整，分别验证。

### 2.1 不可混用的身份

| 符号 | 来源及比较规则 |
| --- | --- |
| S | 正规化后的完整注册 scope URL（origin、端口、带尾斜线的 basePath），另核对 appId。根目录就是 `/`。每个 S 只允许一个产品 |
| G | `{protocolVersion:1, buildId:"loomrealm-pwa-v1", generation}` 逐字段相等。用 [build-identity.mjs](../../../apps/pwa/scripts/build-identity.mjs) 的四入口占位产物派生，最终注入 SW、Window、Session、Runner，各自真正读取常量 |
| B | [pwaBundleId](../../../apps/pwa/scripts/pwa-bundle-id.mjs) 的 `loomrealm-pwa-sha256-` 加 `SHA256(UTF8(generation + NUL + JSON.stringify(payload)))`。包含原始 payload 的 presentation、代码和内容，不含后写的产品外壳 |
| R | 同一 S 的单调正安全整数 release，由发布流水线分配，任何最终交付变化均须递增。每个 R 绑定唯一的完整 launch 摘要 D。回滚也发布更高 R，不能原地换字节 |
| I | `{installationId, generation, rootId}`，来自一次安装的完整记录。单独的随机 installationId、B 或目录无法互相推导 |
| E | 当前 Window 尝试及新 sessionEpoch。只在内存关联完成事件。跨文档不恢复 epoch、port、token、Worker 或 Renderer |

同一 G 可以有多个 R 和 B。相同 G、B 的纯外壳改版可复用经绑定的 I，但仍要验证新 R。仅内容改变时 B 必变，不能因为 SW 未更新而跳过探测。首次把逻辑加入四入口时 G 会变化，所有受影响的 bundle 产品都应预算新 B 和全量重装。此后对同一构建封版不改变 G 或 B。旧安装缺少来源绑定时仍需重新取得，不能仅凭相同 B 猜测归属。

### 2.2 单一公开扩展 {#seal}

原有 `buildPwaBundle(options)` 的调用方式与默认文件集合保持不变。它产出带通用交付逻辑的四入口、最小可运行首页、安装文件及 `generation.json`。未封版的产品到此即可发布，也可以自行替换首页。需要离线交付的产品只在最后多调用一次 `finalizeOfflineRelease`。示例中的 `writeShell` 属于消费项目。

```js
const product = await buildPwaBundle({
  bundlePath, outputDir, appId: "boss-battle", basePath: "/pwa/boss-battle/",
})

await writeShell(outputDir, payload)

await finalizeOfflineRelease({
  product,
  release: 12,
  assets: [
    "index.html",
    "bootstrap.js",
    "manifest.json",
    "icons/icon-192.png?v=1002357",
    "icons/icon-512.png?v=1002357",
  ],
})
```

| 输入 | 职责 |
| --- | --- |
| `product` | 原样传入同一次通用构建的结果。框架从中取得 outputDir、appId、basePath、generation、bundleId 和内部校验信息。消费方不再提供第二份身份 |
| `release` | 部署方分配的同 scope 正安全整数，任何发布内容发生变化时递增。防止并行标签和迟到响应令版本倒退 |
| `assets` | 产品自有的必需静态请求路径数组，保留原始查询串。没有额外依赖时传空数组。首页自动纳入，显式列出一次也有效 |

**框架自动纳入**最终 `index.html`、`window.js`、`session-worker.js` 和 `worker-runner.js`。launch 自身作为启动记录单独保存。浏览器管理 `service-worker.js` 的注册和更新。全包只记校验信息。不能把框架脚本、launch、SW、全包、`generation.json` 或 `/_lr/` 列为产品资源。保留默认首页的最小离线产品只需 `assets: []`。

**构建交接**　通用构建随原结果给出可序列化的内部校验信息，记录工具版本、G、B 和四入口、原始两字段 launch、全包的摘要。可替换首页不在此列。沿用现有 CLI 最后输出的 JSON 结果，调用方原样传递。内部信息不部署、不构成签名。封版前核对文件、目录、原始启动身份和构建结果。重试时按两字段重建基础摘要，不拿已封版的整份文件与原始摘要比较。无法校验的旧结果要求重新构建。封版失败拒绝发布，不能转发未封版目录。

- World Travel 在 `runGenericBuilder` 返回后取得结果，在 `writeInstallShell` 后、`verifyStagingOutput` 前封版，保留 `?v=2030000`。Boss Battle 在 `writeShell` 后直接把通用构建结果传给封版函数。原有 HTML、进度 UI、manifest 和图标生成器不需要理解框架缓存。
- 产品可以由自己的构建器生成资产列表。未声明的装饰资源不保证离线可用。动态 import、字体、CSS 等实际依赖是否列齐由产品发布测试验证。框架不提供路由插件、缓存策略回调、业务判断入口或目录通配符。
- 外壳 JS/CSS 与 [Web Presentation Config v1](../../15-contracts/web-presentation-config-v1.md) 声明的游戏 Custom Elements、业务样式分开处理。后者仍从安装的 Content 读取。资产列表不能替代 presentation 或用于预执行子系统模块。

#### 生成的内部交付格式

**只原子替换 `installation-launch.json`**。普通构建保持 `{bundleId, presentation}`。封版时在相同顶层追加一个版本化对象，不重复声明 B 或 presentation。`generation.json` 只在构建、部署核对和诊断中使用，不改写、不预缓存、不在启动时请求。以下是拟议的私有格式，demo 和 qualification 入口不参与。

```ts
type FileV1 = {
  path: string       // 相对 scope 的最终请求路径，含产品原始查询串
  mime: string
  bytes: number      // 解开 HTTP 内容编码后的长度
  sha256: string     // 64 个小写十六进制字符
}
type LaunchCore = {
  bundleId: string
  presentation: WebPresentationConfigV1
}
type SealedLaunchV1 = LaunchCore & {
  offlineRelease: {
    version: 1
    appId: string
    basePath: string
    generation: string
    release: number
    launchCoreHash: string
    required: FileV1[]
    bundle: FileV1   // 只核对在线安装文件，不把全包放入外壳缓存
  }
}
```

**分开计算两个摘要**。以下哈希均为小写十六进制 SHA-256。构建器和浏览器共享同一组字节测试向量。

```text
coreBytes = UTF8(JSON.stringify({bundleId, presentation}) + "\n")
L         = SHA256(coreBytes)
wireBytes = UTF8(JSON.stringify({bundleId, presentation, offlineRelease}) + "\n")
D         = SHA256(wireBytes)
```

1. L 是原始启动身份摘要。顶层按上述顺序投影，presentation 保留构建输入的子键及数组顺序，不做排序或规范化。L 写入 `offlineRelease.launchCoreHash`，与通用构建给出的原始摘要、全包投影和安装来源比对。普通 launch 直接使用 coreBytes。
2. D 是**实际交付的整份 launch 字节**的摘要，浏览器对解码 HTTP 内容编码后的原始字节计算，不能先解析再序列化。D 存于文件外的交付历史、文档绑定、外壳目录及启动记录，绝不写回 launch。`required` 不含 launch，亦不能以 URL 别名或带查询串形式引用自身。普通绑定也计算 D，此时原构建输出的 D 等于 L。
3. G 的 generation 由封版器从构建结果取得，写入嵌套对象。协议及 buildId 仍取框架预期值并与实际 controller 比对。依赖方向为 `四入口 → G → B → L → offlineRelease → D`。同 G、B 的外壳升级只改变 R 和 D 等交付事实，不能按 D 判定安装失效。摘要防错配，不充当签名。
4. 封版器先校验全部文件，再临时写入并原子替换 launch。拒绝重复键、未知字段、未知嵌套版本、非法整数、冲突路径。required 按最终 URL 固定排序，顶层和扩展按类型所示顺序输出，用紧凑 UTF-8 JSON 加一个 LF。相同 R 与 D 重试幂等，同 R 异内容拒绝。跨目录去重由发布流水线和运行时核查。
5. 现有 `readLaunchIdentity()` 取 B 和 presentation，不检查其他键。新实现只接受两种闭合结构，有扩展键就必须完整验证。必须复核严格限制两字段的外部工具和旧版混用。扩展初始预算为 64 KiB、最多 64 个外壳文件、外壳总计 16 MiB。单独为含 presentation 的完整响应设置经兼容性测试的读入上限，不能把扩展预算直接套给原始 launch。

- 以规范路径查输出目录内的文件，禁止绝对路径、跨域、片段、反斜线、目录穿越、符号链接逃逸、编码歧义和保留路由。查询串参与请求键，不能用于构造本地文件名。只支持静态字节，按查询动态变换响应的服务器须改用不同文件。一个请求键只对应一份内容。路径和 MIME 在实际取回时再次验证。
- 仅从校验完毕的 staging 发布。优先原子切目录，否则先发布静态文件、入口与安装包，最后切换 launch，不能让通用构建的中间产物提前上线。禁止 SPA 兜底、跳转、个性化响应和未声明的 Vary。仅缓存明确授权公开离线的静态字节。Cache API [不自动遵从 HTTP 缓存指令](https://developer.mozilla.org/en-US/docs/Web/API/Cache)，不持久化私有或服务端禁止存储的响应。摘要可发现损坏及错发，不能防御被攻陷的同源发布者。

### 2.3 框架内部持久化与选择

当前使用[分表安装库](./DESIGN.md#31-安装存储与-content-并发读取)。安装元数据上可选、发布后不可变的 `sourceV1 = {scope, appId, generation, bundleId, launchCoreHash, presentationHash, bundleHash, indexHash}` 由验证后的全包重算，随 staging → complete 一起提交。其中 launchCoreHash 只存 L，不绑定 R 或 D。indexHash 覆盖两个清单引用和完整内容、可执行索引，按原始发布顺序计算。保留原 `PwaInstallationBundleV1` 闭合输入，绑定由内部独立参数传入。

从单记录安装库切换时须重新联网安装。离线目录按 scope 保存 `installationStore`，不匹配时仅保留 appId、最高发行序号和相应摘要，推进撤销代数并清空旧安装关联的指针和绑定。下文的离线回退和跨代预备要求两代使用同一安装布局。旧安装库和旧 OPFS 根目录不在新 GC 的管理范围内，需预留两份安装的空间。

独立 IDB `loomrealm-pwa-offline-v1` 保存以下数据。Cache Storage 使用 `lr-shell-v1/<scope哈希>/<G.generation>/<R>/<D>/<随机写入号>`，缓存名只能由本地受限字段构造。禁止按 origin 全量清空、仅凭前缀删除别的产品或从缓存枚举猜当前版。

| 数据 | 键和值 | 写入条件 |
| --- | --- | --- |
| 交付历史 | `S → {appId, highestRelease, digest}` | 接受首份合法、与该 S 匹配的封版 launch 时写入，后续按 R 单调更新。即使尚未成功启动，也禁止据后续普通描述静默降级。与成功指针分开 |
| 外壳目录 | `(S,R) → {D, launchBytes, cacheName, state}` | 保存完整 launch 字节，重验 D、L 并回读全部 required 后才置 sealed。已封版只读。修复相同 D 时换新缓存，禁止覆盖活跃文件 |
| 文档绑定 | `(S, resultingClientId) → {G,mode,attempt,revocation,D,L}`，普通分支短存 launchBytes，封版分支以 R、D 引用目录 | 仅受控导航在返回首页前写入。每个目标文档独立，不覆盖旧页。它证明交付选择，不能证明成功启动 |
| 发布尝试 | `(S,R,attempt) → {D,G,B,I?,state,baseRevision}` | 记录准备、可试运行、验证失败及中断，不能单凭该记录离线启动 |
| 启动记录 | `{S,appId,R,D,G,B,I,launchCoreHash,presentationHash,indexHash}` | 仅 Window 成功路径创建，presentation 从同一份已校验 launch 解析 |
| 选择指针 | `(S,G) → {revision, good?, previous?}`，另记待换代目标、撤销代数 | 指针、成功记录与尝试状态在离线 DB 同一事务比较并提交。最高序号阻止迟到网络结果降级，不禁止显式本地回退 |

外壳准备、安装选择、启动确认和版本退役全部由浏览器适配层内部完成。交给安装选择的业务数据仍是 `{installationId, presentation}`。Window 组合层另持私有版本号和确认逻辑，不传进 Launcher 或产品脚本。

**封版记录读时必须重新联查**。校验 S、appId、G、R、D、L、B、launch 原字节及 presentation 摘要、I 全部字段、sourceV1、索引摘要、databasePath 兼容性和 complete。缓存与两库没有跨介质原子事务。任一缺失、撤销或不符均使引用不可用。启动记录不能创建、修复或重新发布安装。明确卸载优先于旧指针，不能由 localStorage、Cache Storage 或残留 OPFS 复活。

## 3. 启动时序和状态

```text
源站入口 → 注册精确 scope → 首装至多一次正常 reload
受控导航 → 当前 SW 只取一次 installation-launch.json，结合本地历史选择交付方式
  普通 → 暂存 launch 字节并绑定文档 → 源站 HTML → Window 本地复读 → 在线安装或复用
  封版 → 选中完整外壳与配套 launch → 持久化文档绑定 → 返回原始 HTML
封版 Window → controller gate → 本地复读 launch 并核对 R、G、D、L → 确认或安装 I → Renderer
Session Worker → 自检 G + runtime-info → PREPARE(I) → Session 服务 → Main
Runner → 自检 G + runtime-info → 既有绑定与导入 → Renderer 投影
Window → 确认本轮首次有效投影 → 重新核验 → 比较并提交 good
```

安装状态仍为 `staging → complete → invalid → 清除`。外壳为 `writing → sealed → retired`。一次启动尝试为 `preparing → candidate → verifying → confirmed`，任一未确认状态都可结束为 `failed` 或 `abandoned`。只有 confirmed 对应的有效引用能进入自动离线选择。即使启动成功，提交失败也不能宣布离线准备完成。

### 3.1 首装、旧用户和 controller

1. 无控制器或受旧根注册控制时，源站入口仅执行引导。核对 `registration.scope`、controller.scriptURL 和目录下的 `service-worker.js`，注册 module、精确 scope、`updateViaCache:"none"`。已有可用 active 就用其取得下次控制的资格，否则等首次 installing 激活。新 bundle 由框架 gate 负责注册、按 S 区分的 sessionStorage marker 和一次 reload 预算。产品直接引用 Window 即可。既有 bootstrap 若已完成精确注册并取得控制，框架复核后复用，不能二次 reload。产品可保留 UI 和 import，逐步移除重复注册。失败终止并显示重试，不注销根注册。
2. 首次 SW install 只处理注册及必要的换代保护，不能下载全包或写 good。首次选择交付方式放在取得控制后的导航中。未受控的引导页及 SW install、activate 都不预取 launch。由构建器内部区分 bundle 与 demo、qualification 入口，后两者不要求产品交付元数据。已经受控的合格文档不以 register、update 或等待 installing/waiting 为启动前提。保留现有 hello 的闭合结构，无 `skipWaiting()` 或 `clients.claim()`。[浏览器更新生命周期](https://web.dev/articles/service-worker-lifecycle)允许刷新前后客户端重叠，不能把刷新当作强制换代。
3. 旧 SW 可能与新 SW 同 URL。控制器 URL 匹配但 hello 与内置 G 不符，或旧实现不支持本文档的绑定查询时，触发有界的在线更新检查，提示关闭旧产品窗口后重开。没有合格旧快照时不跑混版 Session。旧用户第一次离线访问无法补装此能力。新 SW 首次接替无离线元数据的旧实现时按首次启用处理。
4. 新 Window 在任何安装选择之前捕获实际 controller，按三元组比对 hello、编译值与本次导航的代际事实。监听变更并在创建 Session、提交前复核。期间更换不重绑，旧尝试失效，按既有关闭链结束并要求新文档。浏览器适配器每次包装对象，比较应使用原生身份或稳定 token。Session 与 Runner 各自比对编译值、bootstrap.expectedServiceWorker 和 runtime-info，探测失败在 PREPARE 或业务导入前终止。
5. 封版路径中旧 localStorage 映射只作诊断提示。即使 G 和 B 没变，第一次从未绑定的普通安装迁入也要预算重装。无 sourceV1 的安装不直接迁移，不用新包调用带旧 ID 的宽松 `ensurePwaBundle`。联网重新校验及安装，保留未知归属或仍可能在用的旧数据。旧实现和新实现共存时严禁升级共享 DB 版本、全量清库或把未知安装归给当前 scope。

### 3.2 受控导航及资源选择

**在返回 HTML 前确定交付方式，封版路径同时固定 R**。对同源、同 scope 的 GET navigate 仅允许精确目录和 `index.html`，二者映射同一份最终 HTML。首版只额外识别 §4 的框架内部恢复参数，不提供任意路由配置。无尾斜线的目录可能不受控，manifest、TWA 和分享入口统一使用带斜线 URL。保留浏览器导航地址，不能将任意 404、深链或 API 转成首页。

#### 一次网络读取，按文档交接 {#handoff}

1. **唯一网络读取者是当前 SW**。在正常受控入口导航中，对 S 下精确的 `installation-launch.json` 发起一次同源 GET，`cache: "no-store"`，禁重定向、限时、限长。同时读取 S 的交付历史。只消费一次响应体，保存解码 HTTP 内容编码后的原始字节。计算 D，严格解析两字段基础身份，重建 L，再根据是否存在扩展键选择分支。即使 SW 未变也要检查本次响应。
2. **先绑定再交付**。SW 在返回 HTML 前，按浏览器提供的目标文档 ID 关联最终选定的 launch。普通文档保存该次响应字节和 D、L，封版文档关联已校验目录中的字节。事务中复核交付历史和撤销代数，防止迟到的普通结果覆盖已接受的封版。离线回退或 G2 等待时只绑定实际选中的旧版，不能把探测到的新 launch 配给旧页。
3. **Window 保持原 URL**。gate 和文档查询通过后，`bundle-window-entry.ts` 的 `readLaunchIdentity()` 仍按原 URL 执行 `fetch(..., {cache:"no-store"})`。SW 在通用静态资源和透传分支之前专门处理这个 GET，按 `(S, event.clientId)` 查绑定，重验字节后返回本地 JSON Response。保留正确 MIME 和 `no-store`，不复制失效的传输长度或内容编码头。Window 重新验证 D、L、结构、当前尝试和绑定。这里是本地读取，不向源站发第二次请求。
4. **失去绑定即停止**。同一文档重读或 SW 重启后仍取同一份字节，不能用全局最近一次、别的标签页、普通 HTTP 缓存或重新联网补齐。无绑定、撤销、摘要不符或数据被驱逐时本次尝试失败，要求重新导航。普通响应只作按文档短期交接，文档退役后清理，不进 good 或离线外壳缓存。维护时根据客户端存活及使用锁回收未完成的交接记录。
5. **计数边界**。一次正常受控导航最多一次 launch 源站请求，`generation.json` 为零。内部本地恢复导航及复用同一绑定的 BFCache 恢复不探测。手动重试形成新导航，拥有独立预算。安装包下载、声明的外壳资源和浏览器自身 SW 更新须单独计数。产品的 `startup-status.mjs` 可继续观察原 URL，Resource Timing 条数不能证明实际网络次数。

| launch 响应与本地状态 | 框架处理 |
| --- | --- |
| 严格两字段，S 无封版历史 | 建立 `plain` 绑定，普通首页仍走网络。原始 launch 不含 appId、basePath 或 generation。S 从注册和脚本目录核准，G 取当前 controller 并与 Window、Worker 编译值比对。不声称验证了发布端 appId，不额外请求其他文件补齐 |
| 合法三字段，嵌套结构完整 | 校验 S、appId、G、B、L、R 和 D，持久化已接受的封版历史。即使上一页是普通交付，新导航也可直接使用同一套 SW |
| 已有封版历史却收到普通结构，R 倒退，同 R 异 D，appId 变化，字段不完整或版本未知 | 拒绝候选，保留已有记录。出现 `offlineRelease` 键就必须完整验证，空值、缺字段、格式错误均不得降为普通交付 |
| 封版 generation 与 controller 不同 | 有受保护版本时按 §4.2 处理。无可用旧版本时触发正常更新流程，提示新开文档，不混合不同代际 |
| 传输失败或超时 | 只查本代已确认的有效组合，按 `good → previous` 选择。普通交付无离线保证。HTTP 失败、解析失败或本地目录不可读按 §5 报错 |
| 历史记录被驱逐 | 若仍有本 S 的绑定安装或封版记录，拒绝据普通描述降级，联网重建或修复。全部站点数据清空后无法证明曾封版，发布端仍需保证不误发普通产物 |

普通与封版文档可在同 scope 并存。旧页沿用自己的绑定直到关闭。只有封版文档使用 Worker 版本键和离线静态缓存。普通路径不得接收或按旧 localStorage 指向的 ID 退役封版安装。普通页恢复时如已切换为封版交付，要求重新导航。普通分支只有在合法 launch 下才能复用或下载，下载后仍须核对 B、presentation 和按当前代际重算的 B。

#### 封版交付

1. 直接使用上述交接步骤选定的 launch 字节。若服务器切版导致外壳、全包与 launch 不匹配，整套候选作废，重新导航才能重新探测。禁止在同一尝试中再读源站 launch。
2. 同代线上候选按清单封存整套外壳，已封版且完好的文件可直接复用。SW 在返回 HTML 前复查 required 集合。离线或允许回退的传输故障按 `good → previous` 逐套验证，跳过已撤销、错代或残缺组合。SW 只根据 Window 已提交的顺序和物理可用性选择响应。无可用记录时，若仍受控，返回 SW 自带的最小错误页，明确“需联网完成安装/修复”，提供正常导航重试。注册已被清除时可能仅有浏览器网络错误。
3. 依照下述文档绑定规则交付原始 HTML 和资源。静态请求按 `S + R + D + 精确 URL` 取回并验证，不忽略 query、不读取全局 latest、不跨版补文件。同步调用 `event.respondWith`，必要写入必须先完成，其他任务用 `waitUntil`。
4. 原 `/_lr/internal/runtime-info`、`/_lr/internal/executables/`、`/_lr/v1/games/` 优先且永不进入静态缓存。`service-worker.js`、更新探测、全包、非 GET、Range、跨源、非清单路径均不使用外壳回退。未知版本的保留资源请求拒绝，其他无关请求透传。新绑定安装在 Content 和私有 executable 读取实现中还需核对其 S 与本 SW 一致，错 scope 视为不可见，沿用各路由缺失语义。无绑定记录维持既有兼容路径，不能成为离线候选。同源路径隔离不构成对恶意同源脚本的安全边界。
5. Window 按上文流程本地复读 launch 一次并复核。local 模式只能复用指针给出的准确 I，不探测全包。online 模式先找同 S、G、B 和完整 sourceV1 匹配的 complete，索引可从 registry 重建。没有匹配才下载 `installation-bundle.json`。不在缓存中长期保存它。
6. 对全包同时核对声明长度、实际摘要、formatVersion、B 与 launch 的 presentation。按构建器原序去掉唯一外层 bundleId 后重算 B，禁止排序、归一化文本或使用安装后生成的公开 manifest 反推。禁止 payload 注入保留的 bundleId 覆写构建值。大量数据优先在读取中增量计算文件摘要和 B，使用与 Node 构建相同的测试向量，避免多份大字符串。按既有安装器校验、写入、回读和 publish。写后复读记录，任何不符均不得创建 Renderer 或 Session。
7. 新建 Renderer 前复核必要对象。复用路径至少重验持久清单、可执行图文件及 presentation 启动引用的存在、尺寸与哈希，保留 Session 的 PREPARE 和 SW 的逐对象校验。其余 Content 按实际读取验完整性，不声称启动时扫描了全部资源。损坏的判定及隔离见 §5。

#### 无须改写产品文件的版本绑定

- **导航**。从 [FetchEvent.resultingClientId](https://developer.mozilla.org/en-US/docs/Web/API/FetchEvent/resultingClientId) 取目标文档 ID，不能使用离开的旧页 ID。先持久化 §2.3 的绑定，再返回首页。保留原字节、内容类型及 CSP 等安全头，不注入脚本或 meta。缺少目标 ID 或写入失败时不返回可能串版的启动页。
- **文档资源**。通过 [FetchEvent.clientId](https://developer.mozilla.org/en-US/docs/Web/API/FetchEvent/clientId) 查当前文档绑定，按原始请求取 bootstrap、Window、CSS、动态模块和静态依赖。重启后从持久层恢复。使用中页面继承自己的 R，删除过期映射须核实客户端已离开且没有使用锁，BFCache 恢复缺失时重新导航。
- **Window 查询**。在现有 hello 之后发送独立私有消息 `{type:"loomrealm.pwa.offline-binding",version:1,requestId}`，通过一次性 MessagePort 返回匹配的 `{version,requestId,G,mode,attempt,D,L}`，封版分支另含 R。两种形状闭合校验，任何缺失均明确失败。SW 只用浏览器提供的消息源 Client 身份查询并核对 scope，不接受调用方指定的 clientId、安装或版本。超时、旧回包、未绑定、错 controller 均停止。双方复核目录和撤销代数。此消息不扩展 hello、runtime-info 或 Session/Runner bootstrap。
- **框架 Worker**。仅 `session-worker.js` 的构造 URL 附加内部版本键 `?lr=R`。Window 从已核验的绑定取得 R。SW 按 `resultingClientId` 保存 Session 的来源绑定。嵌套 `worker-runner.js` 保持无查询串，构造请求须命中 Session 的 `clientId` 和带 R 的 Session 脚本 URL，复核请求类型、G 和 R。不得仅凭查询参数授权。来源无法核实时拒绝构造。响应须保留[预期的模块 URL](https://developer.mozilla.org/en-US/docs/Web/API/FetchEvent/respondWith)，必要时用已验字节和安全头重建响应。Worker 内的 runtime-info、Content、executable 继续用原始私有路径与已有校验，不能依赖 clientId 或追加 lr。
- **缺失映射**。已声明的启动资源无法确定版本时拒绝混用。对没有文档来源的 manifest、图标等静态展示资源，仅当精确 URL 在所有声明该 URL 的受保护版本中字节和 MIME 一致时才可共享。出现不同内容时拒绝响应，由产品为不同内容分配不同 URL。未声明的普通请求不享受离线承诺。浏览器进程自行取图等绕过 SW 的请求须单列验收。

### 3.3 何时提交及何时停止

**只有框架内部启动证据可以提交 good。** 将安装取得移入 `queueFreshSession` 的 revision 和 AbortSignal 保护内，在 gate 后执行。`window-product.ts` 为本次尝试创建私有状态，按下列条件汇合，不能用某条消息单独替代。

1. 当前 controller、文档绑定、外壳 required 集合、完整安装及来源一致。当前 Session Worker 的本轮 `prepared` 与 `main-started` 已观察到，无失败、关闭、退出或被替代。
2. 本次 `renderer-host.ts` 完成 presentation bootstrap，当前 holder 的 Control 连接结果为 installed。当前 projector 已经从本轮有效非空视图完成一次投影。用现有 effect 适配点记录调用前后的有效性、重入和 `reportFailure`，只接受最外层稳定完成的有效结果。投影和连接先后均需支持，重新核验实例仍在使用。
3. 当前 revision、epoch 和尝试均有效。超时、取消、空投影、投影异常、Session 终结或旧实例迟到均不得晋升。安装 complete、HTTP 200、单次 Runtime ready、DOM 属性和全局 `ready` 都不够。没有有效画面的产品可以继续运行，但首版不自动获得已验证离线资格。

框架不检查自定义元素名称、地图、NPC、输入或音频，不接受消费方 Promise、事件、全局变量或 DOM 标记作为成功证明。即使首次非空投影只是加载画面，游戏仍可能在之后失败。确认后若发现安装损坏，按 §5 撤销失效引用。纯业务失败由产品处理，不能自动重启游戏或切换版本。

- 在短临界区内复核 controller、attempt、revision、epoch、撤销代数、安装以及外壳。只允许未被替代的候选以预期 revision 提交。提交还要检查同一 scope 下更高 R 的已接受候选和待换代许可，不能仅靠各 G 自己的 revision 排序。新 good 和旧 good → previous 一次更新。相同记录重复确认幂等，本地回退不推进发布序号。异步失败或页关闭取消未提交事务，已经提交的记录以后仍须重新验证。
- `pagehide` 立即废弃 revision，取消准备和确认，走原关闭链。`pageshow(persisted)` 重新 gate 和校验文档固定版本，只允许仍有效的原组合建立新 epoch、Worker 和端口，否则要求重新导航。不同 R 或 presentation 必须换文档，避免同一 customElements 注册表、脚本与样式污染。失败后不在原文档自动重启 Runtime，也不在用户已进入游戏后自动降级。

**状态和恢复也由框架处理。** 沿用既有启动失败与生命周期通道，框架在必要时提供最低限度的重试、修复和更新提示。新增的选择状态、确认信号及恢复参数只在框架内部使用，不要求产品观察属性、拼装 URL 或驱动流程。产品保留自己的视觉设计和独立的业务验收。

## 4. 更新、中断与回退

### 4.1 同代更新

以已验证的 `A = (S,G,R1,B1,I1)` 为例，线上发布 R2。

| 观察到的状态 | 当前文档 | 下一次断网冷启动 |
| --- | --- | --- |
| 清单或外壳只写了一半 | 不覆盖 R1，只清理本次临时写入 | A |
| R2 封版，B2 正在下载或 I2 为 staging | R2 展示安装进度，可取消 | A |
| I2 complete，但尚无有效投影或框架验证失败 | 不提升。完整安装可供下次在线验证，不能凭创建时间选它 | A |
| 提交前进程终止，或晚到的旧尝试失去 revision | 丢弃未提交结果 | A，或另一标签已提交的更新版本 |
| R2 确认成功 | 新指针与 previous 在同一事务切换，活跃 R1 继续用自己的 URL 与 I1 | 完整 R2。若其缺失或损坏，尝试仍有效的 A |
| R2 仅改 HTML、bootstrap 或图标 | 复用相同 B 和绑定的 I1，独立验证外壳 | 提交前 A，提交后 R2。共享的 I1 若失效，两者同时不可用 |

回退按**整套**执行。返回候选 HTML 后才发现下载中断或安装失败时，保留旧 good 并给出“重试”和“使用已验证版本”。后者发起新的受控导航，约定精确的 `?lr-local=1`，由 SW 重新查本代 good，不接受调用者指定安装 ID。用完移除该参数，避免永久跳过更新。不得把旧 presentation 交给已经加载新外壳的 Window。确认过的发布如需线上回滚，用更高 R 重新发布目标内容，经过同一验证流程。明确撤销的版本禁止再选，离线设备无法感知尚未收到的服务器撤销。

### 4.2 框架换代

登记升级许可时固定 S、目标 G/R/D/B/I、撤销代数和预备尝试号，不能用一个布尔值授权后续任意版本。单 scope 的限制是**一旦 G2 已控制文档，G1 的成功记录就不能证明 G2 能启动**。不能只留两份 Cache 就声称可以降级 SW。

1. G1 发现合法的 G2 清单时继续交付自身 good，标记有更新，不把 G2 脚本或 launch 混入 G1。G1 的 SW 将此次取得的 G2 launch 字节与目标 D 单独暂存，不写升级许可。预备时复核这份副本，丢失即要求新导航。框架 Window 读取待更新信息、复核目标并提示用户确认大包下载。无需产品提供按钮、消息或跳转参数。确认后，以兼容的现有安装格式预备 G2 外壳、校验全包并发布独立 I2。G2 外壳由 SW 以独立网络请求取得，不能让 G1 文档按相同 URL 读取自身缓存来准备 G2。预备时不执行 G2 代码，不用 G1 试跑 G2，也不阻塞当前 Session。若安装格式不兼容，停止自动升级并另行迁移。
2. 浏览器可能先触发更新检查。因此**约束放在 G2 的 install**。已有受保护的 G1 时，G2 校验本地存在与自身代际和目标发布完全匹配的 sealed 候选、完整绑定和换代许可。缺失时拒绝该次 install，保留 G1。不能只在 G1 的更新按钮上检查。没有受保护旧记录时走 §3.1，本地状态读取异常不能当作空库。若旧 good 和 previous 均已确证损坏而无法运行 G1，恢复页提供用户主动的联网修复，复核并撤销失效引用后重新触发更新，避免等待一个已无法启动的旧 Window。预备完成后 Window 再请求 `registration.update()`，处理失败和后续重试。不要在 install 中长等 Window 或持有安装锁。
3. G2 安装后可 waiting。G1 继续正常启动，直到旧客户端退出。等待期间固定目标，不清除 waiting 所需对象。遇到 G3 或线上撤回，重新核验实际注册与目标，不让过期 G2 用 G3 的文件。activate 不清空任何旧记录，不能依赖 activate 失败恢复旧 controller。
4. G2 首个文档在线按正常候选验证。若此时离线且没有 G2 good，只能展示“更新已下载，尚未验证”。允许用户明确选择完整、已获许可的本代候选进行一次 `trial` 新导航，入口仅接受固定 `?lr-trial=1`，不联网补包，不自动反复试跑。失败则要求联网修复。未验证的 G2 不作为默认离线回退，更不能将 G1 伪装为 G2。
5. 发布方回滚框架需重新在线交付相容 SW 并经正常生命周期，按真实 G 选择对应记录。**若产品不能接受这一换代窗口，首版仅开放同代更新，跨代发布必须另设迁移门槛**。跨代持续可用性需要独立注册与启动入口设计，见 ADR 0040。

**撤下封版交付**　通用 SW 在普通与封版交付之间共用。已接受封版的 S 收到缺少 `offlineRelease` 的普通产物，应报告发布不一致，不能推断用户同意卸载、降级或丢弃旧 good。部署流程也要防止中间目录或旧构建直接覆盖该 S，因新访客没有本地历史。首版若要回到普通交付，使用新 scope 或先完成单独审议的数据迁移。

### 4.3 并发与清理

- 用每 S、G、B 的 Web Lock 合并下载和安装，获锁后复查 complete。外壳写入按 S、R 隔离，写入者持专属锁。两个标签即使交错，也不能改写彼此的 R。记录最高观察序号与摘要，低序号晚到、同序号异摘要和失效 attempt 都不能提交。仅在提交时比较 revision，冲突后重读。已确认相同目标视为成功，其他旧完成不得覆盖新指针。
- 维持同源 `loomrealm-pwa-installations-v1:maintenance` 的安装共享、GC/卸载独占规则。下载不持 maintenance。安装器释放共享锁后再跑启动 GC，不能在共享锁内等待独占锁。新增短提交路径先取 maintenance 共享锁，再取 scope 元数据写锁，重读安装并在离线库比较提交。失效、退役和清理按相同顺序协调，原有不受新锁约束的旧写入依靠读时重验兜底。离线库事务内不等待 OPFS、网络或 Cache 操作。
- Window 在准备使用外壳和安装时取得按 R、I 的共享使用锁，复查引用后持有至 Session 关闭。待激活目标和准备中尝试有持久引用。导航到 Window 取得锁之间使用有界交接保留，过期后重新核验，锁丢失不得继续。清理在 maintenance 独占下只以 `ifAvailable` 尝试独占使用锁和写入锁，失败就跳过，不能持锁等活跃页面退出。避免阻塞页面自身的 GC。崩溃释放锁后按尝试号核实已无写入者，不能只凭时间回收后台标签。
- 保留每个受保护代的 good、一个 previous、待激活或正在验证的候选和所有使用中引用。新代确认后解除旧代保护，按产品预算保留回滚窗口。作用域 GC 只回收本 S 有明确归属且没有引用的外壳和 complete，包括 publish 后进程被杀留下的孤儿。相同 I 被多个 R 引用时先计全。删除前先标记 retired、移除可见引用，再沿用 `retireInstallation → removeInstallationObjects → removeInstallationRecord`，不要在独占锁内重入公开卸载函数。物理清理失败留墓碑重试。
- 显式卸载先在锁内撤销所选范围的成功记录、候选、许可及待提交尝试，增加撤销代数，再失效安装。产品级卸载同时排除 previous，禁止残留自动重装。活跃读取按既有失败链收敛，物理删除等使用结束。原有同源 GC 仍可清理未发布的 staging/invalid，不以某个产品的指针判定另一产品的 complete。不能确认归属或离线库不可读时暂停扩展 GC。

## 5. 失败语义和资源预算

两种交付都先读 launch。无法读到有效身份时，不能推断该产品是普通交付。新 bundle 运行时统一处理以下失败，旧版代码的实际行为见 §1.1。

| 事件 | 推荐处理 |
| --- | --- |
| 断网、无 HTTP 响应、连接中断、内部期限到达 | 导航交付前按同代已确认记录回退，展示本地版本及原因。fetch 拒绝不等同于确知断网，记录传输故障。用户取消、pagehide、旧 revision 不触发回退 |
| HTTP 401、403、404、410、429、5xx（含 503） | 不判为断网，不默默命中旧缓存。保留状态、可见失败与重试。导航阶段可返回同状态的最小 HTML，含 `data-loomrealm-product="failed"` 和重试入口。拒绝授权或明确撤销时不提供本地绕过 |
| launch 503 但全包 200 | 当前实现会尝试全包。提案中普通与封版路径都保留 503，不请求全包，也不使用旧 good 掩盖 HTTP 拒绝。这是需审议的兼容变化。双 503 仍失败，恢复后重试复用原有效 I |
| 重定向、opaque、206、意外 304、错误 MIME、HTML 冒充 JSON、截断、摘要错、跨版 launch/bundle | 只接收同源预期 200，重定向用 manual 检出并拒绝。不得以捕获所有异常的方式转离线。隔离候选，保留旧 good，给出交付错误。Content API 自身的条件请求仍按原契约 |
| Cache 缺项、IDB 指针丢失、OPFS 损坏 | 不从“最后写入文件”恢复身份。在线可按同一 D 重建外壳或由新全包产生新 I，重新确认。离线跳过坏组合，若已进入文档则停止并在新导航选另一有效组合 |
| quota、权限、持久化被拒或存储不可用 | 配额检查含新旧安装、临时写入、外壳、IDB 和余量。估算不是预留，实际写入失败也要处理。persist denied 可提示可能被驱逐，不能等同于安装失败。无法封存则不宣布离线就绪，不为更新自动删除最后的可用版本 |
| 运行期校验失败 | 沿用 Content/Executable 的 integrity 错误和 generation/root 条件失效，新增启动预检对确认的缺失、尺寸或摘要损坏做同样隔离。暂时性存储异常禁止本次复用，不凭异常推断所有版本损坏。无运行中换包 |

launch 同时承载安装身份与交付选择。已收到的明确 HTTP 拒绝不能被后续超时掩盖。若承诺全站撤销，需另有可信撤销协议。本方案只处理已知的本地撤销和当前请求的拒绝，不把一次 503 写成永久禁用。

建议 launch 单次读取预算为 3 秒，外壳补齐总计 15 秒。全包独立计时，初值为 30 秒无进展、15 分钟总上限，允许取消。首个有效投影的确认期限初值为前台 180 秒。均为待测参数。用 AbortController 覆盖读响应体，显式区分超时与生命周期取消，晚到结果禁止写指针。不要依赖 `navigator.onLine`。只记录阶段、原因、HTTP 状态、版本、字节数和耗时，不记录业务内容或凭证。

现有上限为单对象 64 MiB、安装 512 MiB、16,384 项 Content、1,024 个模块。全包 JSON 含 base64，不能按安装字节上限直接裁切。测量旧版常驻、下载、解析、校验、写入和双产品共存时的峰值。若移动端无法容纳，先暂停升级并提示释放空间。增量包、跨安装去重或将内容身份从 G 中拆出都需要独立的身份、完整性和 GC 决策。

## 6. 实现范围与落地顺序

下表是拟改动范围，未列为现有导出或已实现文件。

| 步骤 | 文件和工作 | 进入下一步的条件 |
| --- | --- | --- |
| 契约与产物 | 接受 ADR 后按其传播清单更新权威文档。`apps/pwa/scripts/build-bundle.mjs`、`build-identity.mjs` 和新增 `finalize-offline-release.mjs`，统一生成支持两种交付的 bundle，封版只原子替换 `installation-launch.json`。复用 `pwa-bundle-id.mjs` 算法 | 两类 HTML 均可封版，旧构建仍可运行，最终字节验收，确认内存和重装预算 |
| 同代交付 | `src/service-worker.ts`、新增 `bundle-service-worker-entry.ts`、`offline-shell.ts`、`offline-format.mjs`、`base-path.ts` 与 `service-worker-gate.ts` 负责路由、文档绑定、私有查询、校验和首装。`window-product.ts` 传递 Session URL 参数，Runner 保持原路径，`session-worker-entry.ts`、`worker-runner-entry.ts` 做编译代际自检 | 可在清 HTTP 缓存后完整响应所需文件。此时仍不能宣布离线就绪 |
| 安装与确认 | `bundle-window-entry.ts` 将读取放到 gate 后，只接收与绑定相符的 launch，移除将未识别的响应转为全包的分支。`installer.ts`、`installation-store.ts`、新增 `offline-store.ts` 和 `offline-gc.ts` 实现来源绑定、选择、提交、回收。`service-worker-content.ts`、`service-worker-executable.ts` 做归属检查。`window-product.ts` 与 `renderer-host.ts` 关联启动证据、失败和退出 | 通过同代更新、中断、并发、失效和冷启动矩阵，才对符合条件的产品启用 |
| 换代与交付 | SW install 前置条件、Window 自动预备和确认提示。消费项目只在两套构建末尾调用封版函数，验证既有 `product-bootstrap.mjs` 和 `startup-status.mjs` 兼容性。业务就绪留在产品 E2E | 两代真实产物、旧用户迁移、双产品和目标设备验收后再开放换代 |

### 架构复核后的修订

| 复核点 | 结论 |
| --- | --- |
| 产品交付与通用构建 | `buildPwaBundle` 先完成通用构建。只有 `finalizeOfflineRelease` 新增公开调用，交付方式由一次取得的 launch 和本地历史决定，避免编译与封版各自决定是否启用。不改写模板、产品 URL 或 manifest |
| 冻结物理职责 | SW 增加静态交付、文档绑定及私有查询，原有 launch 读取移到导航响应前，普通分支共用交接逻辑。均须经 ADR 和 Profile 审议。`apps/pwa` 负责具体浏览器组合，逻辑平台不引入 Cache、URL 或注册表 API |
| Launcher 与运行时 | `packages/game-launcher-pwa`、Main、Shared State、Session Events、Renderer Data、业务 Definition 和 `bootstrap-protocol.ts` 不新增离线字段。安装选择在 Launcher 上游，Session 和 Runner 继续分别探测。当前控制器不热切换 |
| 启动证据 | Window 可在现有 `attachRendererPresentation` 处包裹 effect，记录来自本轮的 eligible 子系统、非空 domain roots 和投影结果，保留 `reevaluate`、`deliverRenderEvent` 及错误传播。业务就绪不参与提交，不能从 DOM 或单次函数返回推断游戏可玩 |
| 成本与可用性 | 首次采用统一实现可能改变所有 bundle 产品的 G/B。后续封版本身不改变 G/B。不新增启动身份网络请求，但 launch 比原来更早阻塞首页，且有本地关联和复读成本。应比较产物大小、首页首字节时间、启动延迟和失败率 |

## 7. 必需回归与验收

### 7.1 接口与边界回归

| 夹具 | 必须断言 |
| --- | --- |
| 同一次构建先普通交付再封版 | 原 CLI 和 JS 均无需额外参数。未封版时可直连 Window 或自定义外壳，无外壳缓存和 good。用同一结果封版后，只有 `installation-launch.json` 改变，`generation.json`、四入口、B、全包和产品文件不变，新导航自动识别，旧标签不热切换 |
| 最小首页和空数组 | 框架补齐必要文件。无产品脚本、manifest、图标、就绪信号或 UI 也可完成确认，离线复用时全包零请求 |
| 自定义外壳 | 任意命名入口、带 query 的图标、CSS 和动态 import 由消费方列出。拒绝越界路径、覆盖运行时、重复声明和过期构建结果。遗漏动态依赖由产品浏览器测试发现 |
| 自动判断 | `main-started`、空视图、失效 epoch、旧 DOM、连接失败、投影错误、重入、超时和页面退出都不能提交。控制连接和有效投影两种先后顺序都通过。加载画面之后的业务失败不能伪造安装损坏或触发 Runtime 自动重启 |
| 文档绑定 | 重放 §1.4 双标签与 SW 重启，增加同 URL 不同字节、过期映射、伪造消息、无来源图标、Runner 首次 fetch 无 ID。核对原 URL、精确版本、CSP、错版拒绝 |
| 摘要与安装复用 | 从同一两字段 launch 封两版外壳，验证 L 不变、D 改变、复用 I 且不请求全包。拒绝伪造 L、清单自引用、错误 presentation、B 或全包摘要。原始字节变动但解析结果相同时，仍能检出同 R 异 D |
| 请求交接 | 正常受控导航源站 launch 恰好一次，Window 本地复读任意次不增加源站计数，`generation.json` 运行时请求恒为零。覆盖同 URL 双标签、停掉 SW 后复读、绑定丢失、跨代等待、离线回退和 BFCache。新导航与重试分别计数 |
| 交付识别 | 普通两字段、合法封版、字段为空或被移除、未知版本、同 R 异 D、launch 404/503、超时、驱逐和清库分别断言。已接受封版的 scope 不静默退回普通。验证旧读取方和两款产品 staging 校验。比较普通与封版启动的请求数、字节和延迟 |

### 7.2 框架门槛

1. **构建与身份**。扩展 `build-generation`、`pwa-bundle-id`、`pwa-bundle-build`、`base-path` 和 `service-worker-gate` 测试。覆盖四入口和传递依赖变化、同内容可重复构建、后写 HTML/图标、无 bootstrap、纯内容更新、保留字段覆盖、查询串变体、路径穿越、重定向、错 MIME、清单过大和封版后改字节。Node 与浏览器重算 B 一致，发布版不暴露资格控制面。
2. **现有垂直链**。保留 `m16-runtime`、`installation-content`、`lifecycle`、`frame-targeted-presentation` 和 Launcher 用例。验证未受控页面零 Session、首装最多一次 reload、当前 controller 不等 waiting、握手变更不改 pin、Session/Runner 分别错代时无业务副作用、PREPARE 及各 READY 屏障、异常不重启。原有 Content GET/HEAD/304/405、完整性、ESM 图、输入及真实投影不回退到 HTML。
3. **新增真实 bundle 垂直链**。在 `apps/pwa/test/offline-cold-start.e2e.test.mjs` 和 `offline-upgrade.e2e.test.mjs` 使用真实封版的最小产品与可控 HTTP 服务，接入 `scripts/run-e2e.mjs` 的 m17/all 和 workspace scripts。现有脚本枚举测试名，单放文件不会运行。另测两套真正编译的 G，不能只用 `service-worker-update.js` 人工改代际字符串通过自检。
4. **故障注入**。按 §4 每个写入、publish、首投影和指针提交边界终止进程再打开。覆盖两个标签乱序确认、GC 遇到活跃安装与使用锁、旧页迟发成功、同 R 异 D、错 scope 的 complete、缺失 databasePath、localStorage 被清或串指、独立驱逐缓存/IDB/OPFS、对象被截断、卸载与校验并发、persist 拒绝、写入配额失败、删除失败重试。断言没有错误晋升、跨产品读取、无效安装复活或永久无主候选。
5. **网络矩阵**。对 `generation.json` 设置请求即失败的断言，验证普通与封版启动均成功且计数为零。用服务器日志和浏览器网络事件区分 SW 外发请求、Window 本地复读、SW 更新和失败尝试。单断 launch、下载半途断网、响应头后悬挂、超时后晚到、单 launch 503、双 503、404、撤销、登录页、无效 JSON 与 CDN 混版分别断言。HTTP 失败不得触发第二次 launch 或转取全包，离线复用对全包也必须是**零请求**。验证错误页和下一次联网重试。

### 7.3 浏览器、产品与 TWA

框架冷启动通过与产品可玩性通过分别出具结论。两款产品的地图、角色、NPC 和输入断言只在消费项目测试中执行，失败时阻止该产品发布。

| 场景 | 操作与通过条件 |
| --- | --- |
| 仓库锁定的 Playwright Chromium | 用持久 userDataDir、相同 origin/端口在线启动至 confirmed。仅清 HTTP 缓存，停止 SW 进程并完全关闭浏览器。复用配置，首个导航之前断网或停服务，关闭会自动联网的恢复页。分别从目录和 index 打开。检查相同 I、新 E、正确 G、Session 和嵌套 Runner、首个有效投影、无缺失必需资源。用浏览器网络事件和服务端计数交叉确认，无服务端时也记录请求尝试 |
| 生命周期与升级 | 初次断网无误报。测普通刷新、导航返回、真实 BFCache 命中和未命中、更新等待期间再开页、关闭最后旧页后自然激活、G2 未确认即断网、候选中断、重新联网修复和更高 R 回滚。记录 pageshow.persisted，未命中不能写作 BFCache 通过 |
| 消费方同源交付 | 扩展 `tests/delivery/pages-coexistence.test.mjs`，保留根注册、哨兵数据、安装中刷新、pending GC、503 失败重试和输入断言。两产品交替升级、离线启动及单独卸载。断言各自精确 scope、不同 I、正确地图和角色、预期 11 个 NPC、方向键有效，manifest 和两种版本化图标可读。计入实际 Pages 路径和响应头 |
| Android Chrome 安装应用与 TWA | 分开记录机型、Android、浏览器提供方与版本、TWA 包及签名、站点关联状态和实际 start_url。先联网安装并确认，再开飞行模式、结束浏览器和包装应用进程，从桌面图标冷开，重启设备后重复。核对全屏或浏览器降级、首屏重试、触控、音频恢复、低空间和系统回收。区分 SW 管辖的请求和系统独立取图、关联校验。浏览器通过不能替代 TWA 真机结果 |

按[资格规则](../../30-development/qualification.md)保留同一候选 SHA、两次发布清单与摘要、浏览器版本、样本数、耗时、网络日志、峰值内存和磁盘、脱敏的 S/G/R/B/I/E 对照及故障结果。实施时运行根 `npm run test:pwa`（包含现有 M17、M16 链）、`npm run test:regression`、`npm run docs:check`、`npm run docs:build` 和产品自有交付测试。本节列出完整资格目标，以下只记录已执行的部分。

## 8. 本地实现核对 {#implementation}

2026-12-17，`codex/pwa-offline-cold-start` 工作区。ADR 仍为 Proposed。普通和封版 bundle 使用同一个[产品 SW 入口](../../../apps/pwa/src/bundle-service-worker-entry.ts)，保留原有运行期路由。demo 与 qualification 保留原入口。未改 Launcher、Main、Renderer 包、Subsystem 包、业务模块或端口消息。

| 复核点 | 分支实际行为 |
| --- | --- |
| Worker 版本 | 首轮把版本同时放在两级 Worker URL，Runner 在 [Same-origin Content 客户端](../../../packages/subsystem/src/host/content-client.ts) 因非空查询串而终止。现按 §3.2 用浏览器的构造请求来源逐级绑定，只给 Session 加版本。保留客户端对协议、路径和查询串的检查 |
| 启动与存储 | [离线库](../../../apps/pwa/src/offline-store.ts) 在 `scopes` 内每个 scope 一行，将上表逻辑实体内嵌为快照。`highest + digest + revocation` 和当前尝试控制提交。`clients` 按客户端保存字节与身份，`pending`、`permitted`、`good`、`previous` 分开。新代成功后释放旧代。无需多 store 提交，代价是活跃文档多时读写放大 |
| 并发与 GC | 同 scope 串行封存外壳，按 B 串行获取安装，按尝试及 I 持共享使用锁。[导航后清理](../../../apps/pwa/src/offline-gc.ts) 只尝试取得独占锁，保留活客户端、使用中和 60 秒交接期内的记录。仅回收有该 scope 归属的缓存或安装。未发布及 invalid 仍由启动 GC 回收，物理卸载可以等活跃引用释放。当前只接入按安装卸载，未新增产品级批量卸载 API |
| 预算与恢复 | launch 总上限 1 MiB，扩展 64 KiB，外壳最多 64 件共 16 MiB，JSON 全包最大 768 MiB。全包在内存中用 Web Crypto 校验，封版包按声明长度分配缓冲区，重算 B 时复用前缀空间。首投影窗口暂按 Session 准备后的 180 秒经过时间，后台不暂停。跨代旧缓存丢失或安装确证失效时，显式 `?lr-repair=1` 联网复核后解除旧保护。存储异常或仍有完整旧版时不自动清空 |
| 兼容性 | 两种 bundle 均要求构建器的紧凑 JSON、属性顺序与末尾 LF。部署时提供同源静态 200、正确 MIME，launch 与外壳不能标为 private 或 no-store。不可向裸文件路径追加未封版的查询。普通路径失去 launch 时停止。首次引入使四入口摘要和 B 改变，需要安排整包重装及新旧并存空间 |

### 验证记录

- [封版测试](../../../apps/pwa/test/offline-release.test.mjs)覆盖最小首页、自有资产、序列化构建结果、重复封版、路径、错误身份、重复字段和篡改。测试纳入 PWA 单测命令。
- [真实浏览器测试](../../../apps/pwa/test/offline-cold-start.e2e.test.mjs)使用通用构建器、持久配置、实际 SW、Session 与嵌套 Runner，纳入 M17。覆盖普通及封版请求计数、跨 scope 读取、503、非法响应、悬挂响应体、停服、冷启动、仅外壳更新、全包失败、并发同 B、同 R 冲突、普通降级、缓存缺失、上一版、跨代 waiting 与离线试运行、首投影异常、OPFS 被删。用服务端日志与请求事件交叉判断。仅设置 Playwright offline 不能稳定阻止 SW 外发，本测试同时关闭源站。
- 双产品试验读取消费项目本地打包输入和 Pages 外壳，在临时目录用本分支构建、封版。Chromium 153.0.8010.12 清 HTTP 缓存、停止 SW、退出浏览器、停服后重开。Boss Battle 和 World Travel 各自复用安装，Session epoch 更新，角色与 11 个 NPC 就绪，manifest 和两种带版本图标可读。首次在线共 2 次 launch、2 次全包，离线无全包请求，两阶段均无 generation 请求。另一次带根注册、哨兵数据和方向键输入的复测，两款产品均保留根注册及哨兵数据，按键后地图为 `910000000`。此断言只检查输入后的地图状态。试验未改消费项目的构建流水线。
- 本地 `npm run test:pwa` 通过，M17 阶段 47 项单测与 20 项浏览器测试通过。`npm run test:regression` 通过 560 项。`npm run docs:check` 与 `npm run docs:build` 通过。换代验收等待新 active 实例握手返回目标 G，单看 waiting 消失曾读到旧 G。此记录是工作区证据，不替代发布 SHA 对应的完整资格检查。
- 仍待实际部署及设备验收，包括 Android Chrome、TWA、系统图标和关联请求、弱网与低空间峰值、真实 BFCache 恢复、跨版本长期保留、所有提交边界的进程中断和撤销。浏览器用例通过不授予冻结 Profile 新的正式资格。
