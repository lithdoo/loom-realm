# LoomRealm PWA

`apps/pwa` 是 LoomRealm 的 canonical PWA product composition。架构、authority 与 frozen topology 见 [`doc/20-modules/pwa-host`](../../doc/20-modules/pwa-host/README.md)；正式跨角色边界见 [`PWA Launcher / Worker Profile v1`](../../doc/15-contracts/pwa-launcher-profile-v1.md)。

本目录只拥有 PWA-specific physical entry/composition，不重新定义 Main、Shared State、Subsystem、Renderer、Content 或 game-lib 的逻辑 authority。

Build/test 请使用本 package 与 repository root `package.json` 中现有脚本；qualification/currentness 规则见 [`doc/30-development/qualification.md`](../../doc/30-development/qualification.md)。

## Installation storage change

The PWA now stores installation metadata, launch data and Content buckets separately. Bundle inputs, Content URLs and launcher APIs are unchanged. Rebuild the complete product together with its Service Worker. For sealed products, use a higher release number. The first start with the new layout requires an online reinstall. Previous local snapshots cannot be used for offline startup or rollback across this change. Old installations are neither migrated nor deleted automatically, so allow space for both copies. See the [storage design](../../doc/20-modules/pwa-host/DESIGN.md#31-安装存储与-content-并发读取).

## Generic game installation bundles

A consumer repository owns game-specific source packaging. Its Source Packager reads the game FSDB Root, calls `listFsdbPaths`, opens each database with `openFsdb({ root, path })`, and attaches that database's `databasePath` to every content entry. It then supplies one JSON payload to the LoomRealm generic PWA builder.

The generic builder validates that payload, checks `databasePath` and full Content identity uniqueness, computes the bundle ID, and emits install assets. It does not scan a game source directory, discover databases, or call FSDB Core. The installer continues to stage, verify, index, and publish the installation.

The input payload has this shape:

```json
{
  "formatVersion": 1,
  "gameEntryText": "{ ... }",
  "launchManifestText": "{ ... }",
  "presentation": {},
  "executables": [
    {
      "logicalModule": "subsystems/main.mjs",
      "mime": "text/javascript",
      "source": "export default ...",
      "contentVersion": "sha256:..."
    }
  ],
  "content": [
    {
      "databasePath": "GameData/World",
      "kind": "record",
      "namespace": "struct.Map",
      "key": "1",
      "mime": "application/json",
      "encoding": "base64",
      "body": "eyJ4IjoxfQ=="
    }
  ]
}
```

Build an app-scoped artifact with:

```sh
npm run build:bundle -w @loomrealm/pwa -- \
  --bundle /absolute/path/to/installation-bundle-input.json \
  --app-id my-game \
  --base-path /pwa/my-game/
```

The artifact is written to `apps/pwa/dist/staging/pwa/<app-id>/`. The builder validates the manifests, executable module identities, `databasePath`, full Content identities (`databasePath + kind + namespace + key`) and base64 bodies. The same local name in two databases is kept. A repeated full identity is rejected. Its content-addressed bundle ID covers the PWA shell generation and the complete supplied payload, so a content-only game update also creates a new installation identity.

PokeMan is an external consumer of this generic artifact contract. This repository does not ship a PokeMan-specific staging path or product entry.

## 可选的离线冷启动交付

实验性功能，见[设计与验证范围](../../doc/20-modules/pwa-host/offline-cold-start.md#implementation)及 [ADR 0040](../../doc/decisions/0040-pwa-offline-cold-start.md)。通用构建保持最小文件集。消费项目需要离线启动时，在完成自有 HTML、脚本、manifest、图标等文件后调用一次封版函数。

```js
import { buildPwaBundle, finalizeOfflineRelease } from "./scripts/build-bundle.mjs";

const product = await buildPwaBundle({ bundlePath, outputDir, appId, basePath });
await writeShell(outputDir); // 消费项目提供。沿用默认首页时省略。
await finalizeOfflineRelease({
  product,
  release: 12,
  assets: ["bootstrap.js", "manifest.json", "icons/icon-192.png?v=12", "icons/icon-512.png?v=12"],
});
```

- `product` 原样传递，也可用 CLI 最后一行的 JSON。仅默认首页传 `assets: []`。框架自动纳入最终首页及 Window、Session、Runner 脚本，所有其他必需静态依赖按真实相对 URL 列出。没有运行时开关或业务就绪回调。
- 每个 scope 的 `release` 为单调递增的正安全整数。外壳或内容变化及回滚都用更高序号。默认封版仅原子替换 `installation-launch.json`。一次构建目录只允许一个发布者写入，失败时停止发布，勿部署未封版的中间目录。
- 同源 HTTPS 或本机可信环境，以真实 MIME、静态 200 和无跳转方式部署。保留 JSON 原始字节，launch 与外壳不得使用 `private` / `no-store`，只允许按内容编码变化。普通交付也要求 launch 正常可读。受控启动不请求 `generation.json`。
- 首次必须联网安装并成功投影。运行时换代会改变包身份，需预留完整下载和双版本空间。只改外壳时可复用同一安装。离线恢复依赖 SW、Cache Storage、IndexedDB 和 OPFS 仍可用。换代下载完成后需关闭旧窗口，首次离线试运行须主动确认。

### 大包与静态托管

普通包和封版包都自动重试临时传输故障。默认封版包按 4 MiB 持久化连续前缀。续传需要服务器正确响应未编码的 HTTP Range 请求。服务器忽略 Range 或返回编码后的范围时可能重新传输整包。

静态托管无法保证 Range 时，建议在上述封版调用中传入 `bundleParts: true`。只在下载窗口已支持分片的产品中启用。

```js
await finalizeOfflineRelease({ product, release, assets, bundleParts: true });
```

- 封版成功的输出目录只保留一份安装数据。原 `installation-bundle.json` 由 `lr-part-<sha256>.bin` 代替，另有 `lr-bundle-parts-v1.json`。不要从旧目录补回整包。需要单包时重新构建。封版前本地需临时容纳两份数据。
- 使用全新输出目录。复制并发布整个封版结果。分片提供同源静态 200 和 `application/octet-stream`，索引提供 `application/json`。允许透明 HTTP 压缩。不得改写解压后的字节。保留一个额外的 required 名额及索引大小预算。
- 更新发布检查、冒烟请求及进度统计，改为检查索引与分片。按索引顺序校验分片、拼接长度及 launch 中原整包摘要。启动脚本、安装库、Window 调用方式和升级按钮不变。首次安装、刷新和更新都由框架管理重试。重启后按原流程再次启动或点击下载更新。
- [下载设计、空间预算和故障恢复](../../doc/20-modules/pwa-host/bundle-download.md)说明断点有效期、低空间降级和实测范围。
