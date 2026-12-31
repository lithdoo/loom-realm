# PWA 产品外壳

产品决定首页、语言、更新时机、进度展示、存储授权请求与重试交互。生产 Window 不注入更新按钮、固定定位的提示或演示组件。状态接口在游戏安装和表现脚本之前可用。若连 Window 都无法加载，Service Worker 仍能独立返回无脚本恢复页。

## 构建时声明

以下示例在产品的 Node 构建脚本中使用。在可解析 LoomRealm 工作区包的环境下运行。

```js
import { buildPwaBundle, finalizeOfflineRelease } from "@loomrealm/pwa/build";
import { copyFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

const product = await buildPwaBundle({
  appId: "island",
  basePath: "/island/",
  outputDir: "./dist/island",
  bundlePath: "./island.json",
  shell: {
    routes: ["world/map", "play/"],
    recovery: {
      lang: "zh-CN",
      failed: "暂时无法启动。",
      retry: "重试",
      local: "打开已验证版本",
      trial: "已下载更新，等待验证。",
      runTrial: "试运行更新",
      repair: "联网修复",
      restart: "请关闭所有应用窗口，联网后重新打开。"
    }
  }
});
await writeFile(join(product.outputDir, "index.html"), `
<!doctype html><html lang="zh-CN"><meta charset="utf-8"><base href="/island/">
<body><output id="status" aria-live="polite"></output>
<button id="download" hidden>下载更新</button>
<button id="activate" hidden>应用更新</button>
<script type="module" src="./bootstrap.js"></script>`);
await copyFile("./bootstrap.js", join(product.outputDir, "bootstrap.js"));
await finalizeOfflineRelease({ product, release: 7, assets: ["bootstrap.js"] });
```

外壳配置可省略，默认只接管 scope 根目录和 `index.html`，使用内置英文恢复文案。自定义文案按纯文本转义，不执行模板代码。改变路由或文案会改变 Worker 构建身份，应按跨代更新发布。

`routes` 添加精确的相对路径。末尾斜杠属于路径。每个入口均使用同一套文档绑定和发行版检查。路径不可越出 scope，不含查询或片段，不能覆盖 `_lr/`、`packs/`、`indexes/`、运行时入口、launch 和安装索引。首次未受控访问还需要服务器返回对应页面。普通查询参数交给产品，不改变版本选择。保留命令 `lr-local`、`lr-previous`、`lr-trial`、`lr-update`、`lr-repair` 仅接受单一的 `=1`。不要把这些名称当业务参数。

## 在游戏脚本前接入

可把下面内容作为上例的 `bootstrap.js`。它只依赖外壳自身的 DOM，在下载前订阅状态，明确区分下载和切换。后加载的代码也能直接读取 `window.loomrealmPwa`。

```js
const status = document.querySelector("#status");
const download = document.querySelector("#download");
const activate = document.querySelector("#activate");

function connect() {
  const api = window.loomrealmPwa;
  api.subscribe(({ phase, activity, progress, update, failure }) => {
    download.hidden = update?.status !== "available";
    activate.hidden = update?.status !== "downloaded";
    download.disabled = activate.disabled = activity !== "idle";
    if (failure) status.textContent = "操作失败，错误码 " + failure.code;
    else if (update?.status === "waiting-for-close") status.textContent = "请关闭所有应用窗口后重新打开";
    else if (progress && activity !== "idle") status.textContent = "已验证 " + progress.verifiedBytes + " 字节";
    else status.textContent = phase === "starting" ? "正在启动" : "";
  });
  download.onclick = () => api.downloadUpdate().catch(console.warn);
  activate.onclick = () => api.activateUpdate().catch(console.warn);
}

window.addEventListener("loomrealm-pwa-ready", connect, { once: true });
await import("./window.js");
```

只在独立外壳中导入一次 `window.js`。若首页直接加载该模块，后到的脚本可先检查 `window.loomrealmPwa` 是否存在，存在时直接调用 `connect()`，否则等待事件。多次渲染时保存订阅返回的取消函数并在组件销毁时调用。

`loomrealm-pwa-ready` 表示可以读取状态和订阅。主动检查更新应等到封版产品启动完成且 `activity` 为 `idle`。使用默认首页并且没有任何产品脚本处理更新时，已确认版本仍可用便会继续启动该版本。需要自动更新的产品应在自己的外壳中明确选择下载、切换和重启时机。

## 当前状态

`getState()` 返回当前不可变快照。`subscribe(listener)` 立即发送当前快照，随后异步发送每次变更，返回取消订阅函数。订阅者抛错不打断安装。需要完整状态时始终可重新读取。

| 字段 | 含义 |
| --- | --- |
| `phase` | `starting`、`ready`、`confirmed`、`settled`、`failed`、`presentation-failed` 或 `confirmation-failed`。Main 启动时可以进入 ready，持久确认还需要有效投影 |
| `activity` | `idle`、`checking`、`installing`、`downloading`、`paused`、`cancelling` 或 `activating` |
| `mode`、`release` | 当前文档的启动方式与发行号。方式为 `plain`、`online`、`local` 或 `trial`，普通未封版构建无发行号 |
| `update` | 有可选候选时包含 `release`、`packBytes`、`changesRuntime` 与 `status`。状态为 `available`、`downloaded` 或 `waiting-for-close` |
| `progress` | 安装器报告后才出现。包括 `logicalBytes`、`packBytes`、`verifiedBytes`、`reusableBytes`、`estimatedDownloadBytes`、`estimatedStorageBytes`、`downloadedBytes`、`writtenBytes`、`completed` 和 `total`，有配额数据时还包括 `availableBytes` |
| `failure` | 包含 `operation`、`code` 和诊断用 `message`。产品根据 code 与 operation 本地化，不解析诊断字符串 |

错误码包括 `cancelled`、`timeout`、`network`、`quota`、`permission`、`storage`、`invalid-data`、`superseded`、`unavailable`、`presentation`、`session` 和通用 `failed`。传输进度不等同于发布成功。空间估计不是空间预留，实际写入仍可能失败。

## 操作

| 调用 | 行为 |
| --- | --- |
| `checkForUpdate()` | 在已绑定的封版产品中向当前 SW 请求检查，刷新可用候选 |
| `downloadUpdate()` | 暂存并核验候选外壳和安装，不替换当前文档。忽略更新即可延后 |
| `activateUpdate()` | 重验已下载版本。同代导航试运行。跨代请求安装新 SW，进入等待关窗状态 |
| `pause()`、`resume()` | 同步返回是否接受操作。适用于本窗口的安装或更新传输。暂停释放下载任务，恢复时重新校验和复用完整 Pack |
| `cancel()` | 异步取消本窗口当前传输，放弃该候选未发布的暂存记录。没有活动传输时返回 false。原下载 Promise 会拒绝，应由调用方处理 |
| `listDownloads()` | 列出本作用域尚未发布的下载标识，可跨重启查看 |
| `discardDownload(bundleId)` | 等待安装写入结束后，显式释放该标识尚未发布的下载，不影响已发布版本。当前传输需先取消 |
| `inspectStorage()` | 只读查询 `estimate` 和 `persistence`。不会请求权限 |
| `requestPersistence()` | 由产品主动请求浏览器持久存储，结果可为 `granted`、`denied` 或 `unavailable` |
| `retry()` | 保留当前路由和业务参数，重新执行常规导航 |
| `installLatest()` | 明确请求前台安装同代最新发行版，适合需要直接重启安装的产品 |
| `useLocal()` | 仅尝试当前可验证的本地版本 |
| `requestRollback()` | 请求用同代上一已确认版本启动该文档，不下调发布序号 |
| `repair()` | 请求联网修复，只有 SW 核实旧壳确实无法使用且存在跨代目标时才解除旧版本保护 |

操作请求仍受当前文档、控制器和版本核验约束。切代时应提示关闭全部旧窗口，不能跳过 waiting Worker 生命周期。未启动的文档无法依赖上述接口，恢复页只提供当时允许的重试、本地、试运行或修复链接。详见[离线冷启动](./offline-cold-start.md)。
