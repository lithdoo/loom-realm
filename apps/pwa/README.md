# LoomRealm PWA

生产构建入口为工作区内的 `@loomrealm/pwa/build`。该应用是私有工作区，使用前先构建依赖。演示和资格入口见 [examples/pwa-demo](../../examples/pwa-demo)。普通安装与离线交付使用相同的 [Installation V3](../../doc/20-modules/pwa-host/bundle-download.md)。

## 构建产品

产品确定安装内容、顺序、分发范围和目标设备，框架负责写包、校验、身份绑定及可恢复安装。产品可以把项目已有的源清单、数据库导出器和模块交给构建器。

```js
import { buildPwaBundle, finalizeOfflineRelease, verifyPwaRelease } from "@loomrealm/pwa/build";
import { readFile } from "node:fs/promises";

const product = await buildPwaBundle({
  appId: "example", basePath: "/pwa/example/", outputDir: "./dist/pwa/example",
  payload: {
    formatVersion: 1,
    gameEntryText: await readFile("./game.json", "utf8"),
    launchManifestText: await readFile("./launch.json", "utf8"),
    presentation: { formatVersion: 1, scripts: [], styles: [] },
    executables: [{ logicalModule: "main.mjs", mime: "text/javascript", file: "./main.mjs" }],
    content: [{
      databasePath: "Game", kind: "resource", namespace: "resource.maps",
      key: "world.bin", mime: "application/octet-stream", file: "./world.bin"
    }]
  }
});
console.log(product.statistics);
// 若产品另有首页、入口和图标，在此写入 product.outputDir，并在 assets 列出依赖。
await finalizeOfflineRelease({ product, release: 1, assets: [] });
await verifyPwaRelease(product.outputDir);
```

- `payload` 和 `bundlePath` 二选一。前者的 `content`、`executables` 接受同步或异步可迭代对象。文件输入为 JSON 描述符，`file` 相对描述符目录解析。直接传对象时相对当前工作目录解析。
- 每项提供一个来源。可用 `file`、产出 Uint8Array 的 `stream` 或其工厂。Content 也接受 `body: Uint8Array` 或 `encoding: "base64"` 配合规范 Base64 字符串。模块也接受 `source` 字符串。大资源推荐使用文件或流。描述符中的内联值会驻留内存。
- `validatePwaBundlePayload` 对数组形式做同步结构检查。构建时逐项检查输入，拒绝重复模块和重复的完整 Content 身份。同名键可出现在不同数据库。构建暂存完成并核验后再替换专用输出目录。一次只允许一个写入者。
- `statistics` 返回 `logicalBytes`、`packBytes`、`largestObjectBytes`、`packCount`、`contentCount`、`executableCount`。产品自行决定是否在发布流程中使用这些数据。框架不按容量、条数或模块数拒绝发布。
- `readPwaRelease(outputDir)` 读取交付身份及校验后的索引和外壳描述页。`verifyPwaRelease(outputDir)` 进一步检查 Pack、对象引用范围和已封版外壳文件。浏览器还会验证对象摘要、结构化内容与模块依赖，并执行 Launcher PREPARE。构建检查不能证明游戏已可以运行。

也可在仓库根目录调用 CLI，末行 JSON 为完整构建结果，含封版需要的回执。

```sh
npm run build:bundle -w @loomrealm/pwa -- --bundle ./input.json --app-id example --base-path /pwa/example/
```

CLI 中相对路径以 npm 脚本工作目录 `apps/pwa` 为准。默认输出到 `apps/pwa/dist/staging/pwa/<app-id>/`，可用 `--output-dir` 指定专用目录。

## 外壳、托管与恢复

- 只需在线交付时可省略封版。需要离线冷启动时，产品先写完外壳，再调用 `finalizeOfflineRelease`。框架包括最终首页和三个入口脚本。其余资源列出准确相对 URL，含必要查询串。常见扩展名自动推导类型，其他文件可传 `{ path: "info.custom", mime: "text/plain" }`。相同版本只能对应同一内容，线上回滚也应使用更高的 `release`。
- 以 HTTPS 或可信本机地址托管整个目录。保持 launch 和索引原始字节，JSON 使用 `application/json`，Pack 使用 `application/octet-stream`，静态 GET 返回 200。避免重定向和个性化缓存。发布前核验完整目录，以一致快照切换，失败时保留原目录。仓库 staging 脚本读取产品提供的 `PWA_BASE_PATH`，Nginx 健康检查使用 `/__health`。
- 产品通过 [外壳接口](../../doc/20-modules/pwa-host/product-shell.md) 决定更新、激活、恢复、授权、路由与文案。已有可用版本时默认继续运行。完整离线保证和切代要求见[离线冷启动](../../doc/20-modules/pwa-host/offline-cold-start.md)。本次内部版本直接切换格式，未实现旧包和旧存储迁移。
