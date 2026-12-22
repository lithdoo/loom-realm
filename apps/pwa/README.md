# LoomRealm PWA

`apps/pwa` 是 LoomRealm 的 canonical PWA product composition。架构、authority 与 frozen topology 见 [`doc/20-modules/pwa-host`](../../doc/20-modules/pwa-host/README.md)；正式跨角色边界见 [`PWA Launcher / Worker Profile v1`](../../doc/15-contracts/pwa-launcher-profile-v1.md)。

本目录只拥有 PWA-specific physical entry/composition，不重新定义 Main、Shared State、Subsystem、Renderer、Content 或 game-lib 的逻辑 authority。

Build/test 请使用本 package 与 repository root `package.json` 中现有脚本；qualification/currentness 规则见 [`doc/30-development/qualification.md`](../../doc/30-development/qualification.md)。

## Installation V2

V2 is a clean break. Deploy the new shell and Service Worker together at a fresh scope outside any old registration. The first installation requires a network connection. Old installations and download checkpoints are neither opened nor deleted. Content URLs and the launcher protocol remain unchanged.

## Generic game installation bundles

A consumer repository owns game-specific source packaging. Its Source Packager reads the game FSDB Root, calls `listFsdbPaths`, opens each database with `openFsdb({ root, path })`, and attaches that database's `databasePath` to every content entry. It then supplies one JSON payload to the LoomRealm generic PWA builder.

The generic builder validates that payload, checks `databasePath` and full Content identity uniqueness, computes the bundle ID, and emits install assets. It does not scan a game source directory, discover databases, or call FSDB Core. The installer continues to stage, verify, index, and publish the installation.

The following JSON is a **build input only**. Never publish it alongside the product.

```json
{
  "formatVersion": 1,
  "gameEntryText": "{ ... }",
  "launchManifestText": "{ ... }",
  "presentation": { "formatVersion": 1, "scripts": [], "styles": [] },
  "executables": [
    {
      "logicalModule": "subsystems/main.mjs",
      "mime": "text/javascript",
      "source": "export default ..."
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

The artifact is written to `apps/pwa/dist/staging/pwa/<app-id>/`. The builder validates the manifests, executable module identities, `databasePath`, full Content identities (`databasePath + kind + namespace + key`) and base64 bodies. The same local name in two databases is kept. A repeated full identity is rejected. Its content-addressed bundle ID covers the PWA shell generation and the exact V2 index, including every Pack digest, so a content-only game update also creates a new installation identity.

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

### V2 安装和静态托管

普通交付和离线封版使用同一份 V2 产物。构建器在 Node 端将源素材转成二进制，浏览器只下载以下文件和产品外壳。

- `installation-launch.json` 绑定索引摘要、长度、Pack 总字节数和 presentation。
- `installation-index.json` 使用 `application/json`，包含清单和对象索引，最大 16 MiB。
- `packs/<sha256>.bin` 使用 `application/octet-stream`，同源静态 GET 直接返回 200。允许透明 HTTP 压缩，摘要覆盖解压后的字节。

发布整个构建结果，不再传 `bundleParts`，也无需配置 HTTP Range。先部署 Pack 和索引，再切换 launch，避免同一版本混用不同产物。更新检查与冒烟脚本应逐个核对索引引用的文件。浏览器将已校验的 Pack 直接保存在安装目录，重启后可恢复。旧版与新版分别占用磁盘空间。

详见 [V2 下载、续传及原子发布](../../doc/20-modules/pwa-host/bundle-download.md)。
