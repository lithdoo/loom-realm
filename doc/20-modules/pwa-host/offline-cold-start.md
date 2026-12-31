# PWA 离线冷启动

经过封版的产品在首次联网安装并完成启动确认后，可以在同一浏览器配置中退出、断网、重新打开并建立全新的 Session。浏览器须保留对应范围的 Service Worker 注册、Cache Storage、IndexedDB 及 OPFS 对象。图标安装、下载完成和获得持久化许可都不能单独证明离线可用。框架确认启动链路，游戏场景是否可玩、是否需要联网以及存档恢复由产品验证。

## 构建与封版

1. 调用 [buildPwaBundle](../../../apps/pwa/scripts/build-bundle.mjs)。构建结果包含 `receipt`，请将整个结果传给封版函数。可选的 `shell.routes`、`shell.recovery` 进入运行时构建标识，具体用法见[产品外壳](./product-shell.md)。
2. 产品可以替换 `index.html`，添加外壳脚本、样式、图标和 Web App Manifest。为深链保留指向产品目录的绝对 `<base href>`，也可直接使用包含完整产品前缀的资源路径。首次未受控访问仍须由服务器向入口和深链返回产品 HTML。
3. 调用 [finalizeOfflineRelease](../../../apps/pwa/scripts/finalize-offline-release.mjs)，传入 `{ product, release, assets }`。框架自动纳入最终的 `index.html`、`window.js`、`session-worker.js` 和 `worker-runner.js`。产品列举其他离线必需文件的相对路径，包括访问时使用的查询串。其他类型可显式提供 path 和 mime。只用默认首页时传空数组。
4. 封版核验回执、入口文件、安装索引与 Pack，生成按路径排序的外壳描述页，再原子替换 `installation-launch.json`。同一输入重复封版得到相同结果。更改发行版必须使用更大的正安全整数 `release`。部署时一起发布最终目录中的文件，避免浏览器取得互相冲突的新旧资源。

外壳文件必须是目录内真实普通文件。路径和 MIME 按 [offline-format.mjs](../../../apps/pwa/src/offline-format.mjs) 解析。缓存只接收通过长度、摘要和媒体类型检查的公开响应，拒绝重定向、个性化缓存及不支持的 Vary。SW 脚本由浏览器管理，安装索引、Pack、协议路径与 `generation.json` 属于保留资源。普通未封版构建不提供离线外壳保证。

## 启动身份与存储

普通 launch 包含 `bundleId`、`index` 和 `packBytes`。封版追加 `offlineRelease`，其 version 为 3，字段包括 `appId`、`basePath`、`generation`、`release`、`launchCoreHash` 和 `shell`。后者列出 `indexes/<sha256>.json` 外壳描述页，页面中的文件描述符包含路径、MIME、字节数和摘要。表现资源声明来自已校验安装索引。索引分页与对象复用见[安装和下载](./bundle-download.md)。

| 身份 | 用途 |
| --- | --- |
| `G` | 四个运行时入口构建出的 generation，决定文档与 Worker 是否匹配 |
| `L` | 基础 launch 的 SHA-256，用于区分安装来源，允许只改外壳时复用内容 |
| `D` | 完整 launch 的 SHA-256，固定当次发行版及外壳 |
| `R` | 产品提供的正整数发布序号，已知较小序号或同序号不同摘要均被拒绝 |
| `installationId` | 具体安装记录身份，另校验 generation、rootId、索引摘要与来源 |

`loomrealm-pwa-offline-v3` 以 scope 为键记录版本高水位、文档绑定和版本指针。安装元数据在 `loomrealm-pwa-installations-v4`，其中 `owner` 指定所属 scope，`source` 记录经核验的安装来源。Pack 位于 OPFS 的 `loomrealm-pwa-v3/installations/<rootId>/packs`。同一产品的多个安装可共享物理对象。维护锁按 scope 隔离。外壳缓存单独按 scope、代际、发布序号、摘要和随机标识区分。有效安装、候选、运行文档与正在使用的版本须在清理时受到保护。

## 导航、安装与确认

首次访问由 Window 注册精确 scope 的 SW，等待首个控制器并重载。受控导航由 [SW](../../../apps/pwa/src/bundle-service-worker-entry.ts) 探测 launch。已存在同摘要的可用描述页时直接复用。仅在传输不可用时自动尝试已确认版本。服务器明确拒绝、非法 launch、版本倒退及摘要冲突进入恢复路径，用户可以明确请求本地启动。

SW 按目标客户端 ID 绑定 launch 与外壳。Window 的 launch 请求从该绑定取得相同原始字节，并核对当前控制器、attempt、代际、摘要、发布号与撤销状态。生产启动不探测 `generation.json`。Worker 必须来自对应文档或 Session Worker，版本查询串与创建者均需匹配。未绑定的文档不能借用其他文档的启动权限。

[Window](../../../apps/pwa/src/bundle-window-entry.ts) 优先复用核验通过的同一安装。首次启动或明确前台安装时，按需下载、验证并发布安装。使用本地或试运行路径时直接核验已绑定的记录，缺失时不会隐式下载。离线冷启动依赖已缓存外壳和完整安装，无需从网络读取安装索引及 Pack。

[启动确认](../../../apps/pwa/src/window-product.ts) 同时要求当前 Session 已 prepared、Main 已启动、Renderer Control 有效，且至少一个有资格的 RenderDomain 完成无错误投影。允许域内没有根节点。仅创建 Session、控制器握手完成或挂载页面都不足以确认。确认不设总耗时截止点。控制器变化、文档离开、Session 失效、表现失败或发行版被替代均会阻止过期确认。提交前再次检查外壳、完整安装、文档和版本指针。此时才把候选写为 `good`，上一同代可用指针保留为 `previous`，清除待更新与授权指针。

## 更新与恢复

发现新版本时，当前已确认版本仍可用则先启动它。产品通过[外壳接口](./product-shell.md)选择延后、下载或在同代直接前台安装。正常运行中可主动检查，不会强制弹出更新按钮。后台下载完成后保留 `pending`，旧文档继续使用原安装。

- 同代切换由产品显式发起，授权后通过 `lr-trial` 导航试运行。每个完整摘要最多试运行一次。新版本仍需通过正常启动确认。
- 跨代切换先核验候选并设置 `permitted`，再请求浏览器更新，核验 waiting Worker 的代际。产品提示用户关闭旧窗口并重开。没有强制接管，等待中的 Worker 不改变旧文档绑定。切代后首次离线启动没有本代已确认版本时，静态恢复页提供试运行入口。
- 回退只请求当前代际中仍有有效缓存与安装的 `previous`。该次本地启动不改发布高水位，不会将另一代的脚本交给本代执行。线上修正需发布更高序号。
- 旧壳不可用且遇到新代时，显式联网修复会重新探测目标版本。只有旧候选都缺失必要文件或确定安装失效，且目标、撤销状态与旧指针仍一致，才允许解除旧指针保护。存储操作异常不能授权清理。修复后须关闭所有窗口再联网重开。

<a id="implementation"></a>

## 验证范围

[生产冷启动测试](../../../apps/pwa/test/offline-cold-start.e2e.test.mjs) 使用 Chromium 持久配置和真实封版目录。覆盖清空 HTTP 缓存、退出浏览器后的离线入口与深链、同代延后及试运行、取消和恢复、旧壳回退、跨代等待与离线试运行、版本冲突、表现失败及存储缺失。测试结果针对该浏览器环境，无法保证设备始终有空间或系统持续保留站点数据。
