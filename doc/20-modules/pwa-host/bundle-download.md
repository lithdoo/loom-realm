# PWA Installation V2

[构建与封版](../../../apps/pwa/README.md)生成同一种安装产物。Window 负责安装，SW 绑定外壳、按需交付对象和控制版本切换。新版本采用独立 scope、安装库 `loomrealm-pwa-installations-v3`、离线目录 `loomrealm-pwa-offline-v2`、OPFS 根 `loomrealm-pwa-v2/installations/<id>/packs`。不读取旧发行包、旧检查点或旧快照。

## 数据格式

- 构建器按数据库、种类、命名空间分组并按 key 排序，模块另组。每组按 4 MiB 目标连续拼接原始字节，对象不跨文件。超过目标的对象独占文件，单项上限 64 MiB。逻辑索引保留源顺序。相同文件按摘要合并。
- `installation-index.json` 的 version 为 2。它包含两份源清单、presentation、Pack 表及 Content 与 executable 索引。每个引用的 pack 是文件 SHA-256，offset 和 size 为字节，contentVersion 是带 `sha256:` 前缀的对象摘要。索引最大 16 MiB。部署限制仍为 16,384 项 Content、1,024 个模块和 512 MiB 逻辑安装总量。
- launch 的 index 是包含 path、mime、bytes、sha256 的描述符。bundleId 是 `loomrealm-pwa-v2-` 加 UTF-8 编码的 generation、NUL 与索引 SHA-256 小写十六进制串连接后的 SHA-256。摘要覆盖解码后的 HTTP 实体字节。封版在 launch 中加入 version 2 的 offlineRelease，核对构建回执、索引及每个 Pack。
- 生产安装不使用源素材的 Base64。封版时不再切片。索引和 Pack 直接走网络，不进入 SW 外壳缓存。

## 下载、恢复和更新

1. 已安装版本启动不等待下载和全局清理。优先查找同一已验证安装。缺失时取得对应 bundleId 锁，核对目标，清理过期 staging，校验索引摘要、presentation、逻辑身份、引用范围、清单、数量和容量。构建和安装预检都核对启动脚本、样式的资源引用与 MIME，预检失败不请求 Pack。
2. 同一 scope 和 bundleId 复用 staging。预检剩余 Pack、公开清单、启动清单、索引及临时余量。空间不足时停止，保留已有进度和当前完整安装。文件大小仅用于预估，每个文件复用前仍要核对摘要。写入期间仍可能遇到配额错误。
3. 串行检查每个文件。优先复用本次 staging 的有效文件，其次从同产品上次完整安装校验并复制，缺失或损坏才从网络下载。每次只打开一个写入器。封版更新在相邻 Pack 间重新检查目标，已被新发行版取代时停止。超大文件分块摘要，结构化正文和模块按单个对象解析。逻辑引用还要验证自身摘要。只有元数据和依赖边进入发布记录。
4. 每个请求最多四次尝试，整次下载共用十二次额外重试。网络中断、提前 EOF、30 秒读超时和 408、429、500、502、503、504 触发退避。每次从当前文件零偏移覆盖，校验错误直接停止。取消、传输中断或配额不足时保留已有进度的 staging，下次先验文件再继续。七天后或同 scope 开始其他目标时由维护锁内的 GC 回收。
5. 完成执行图验证后写入公开清单和启动清单，再次确认目标。单个 IDB 事务检查 staging 所有权，发布元数据、启动数据和 256 桶索引。不可续传的失败、过期回收和卸载都先核对记录归属并标记 invalid，再清理 OPFS，最后删除记录。单个目录删除失败保留失效记录，后续清理重试，其他目录继续处理。进程被终止时，留下的未发布记录不对运行时可见。
6. SW 和 Session 按引用读取 File.slice 并校验实际响应字节。已确认版本、候选许可、等待激活、试运行与首帧确认仍独立于安装发布。启动必需对象缺失、截短或摘要错误时使安装失效，在线启动可重新安装。暂时的存储访问错误不使安装失效。
7. SW 导航时尝试取得维护锁，忙时跳过清理。普通交付保留同 scope 最新完整安装供更新复制。已关闭页面的绑定超过 60 秒且不再持锁后，后续清理可回收没有引用和占用锁的旧版本。

## 定向验证

在 `apps/pwa` 完成 `npm run build:qualification` 后，可运行以下检查。

```sh
node --test test/pwa-bundle*.test.mjs test/offline-release.test.mjs test/installation-limits.test.mjs
node --test --test-concurrency=1 test/bundle-download.e2e.test.mjs test/offline-cold-start.e2e.test.mjs
node scripts/run-e2e.mjs m16 test/installation-content.e2e.test.mjs
node scripts/run-e2e.mjs m16 test/installation-buckets.e2e.test.mjs
```

`pwa-pack-ready` PerformanceMark 的 detail 提供完成数、总数及下载、恢复、复制的成品字节数。标记立即清除，使用 PerformanceObserver 实时接收。独立记录 renderer 工作集、堆与后备存储，不将三者相加。
