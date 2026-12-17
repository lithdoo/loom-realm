# PWA 产品组合设计

> 层级：产品组合 / Current Design
> 状态：Implementation Frozen / Implemented
> 代码：`apps/pwa`、`packages/game-launcher-pwa`
> 正式契约：[PWA Launcher Profile v1](../../15-contracts/pwa-launcher-profile-v1.md)、[Renderer Control v2](../../15-contracts/main-renderer-control-v2.md)、[Renderer Data v3](../../15-contracts/renderer-data-profile-v3.md)、[Content API v1](../../15-contracts/content-api-v1.md)
> 最近复核：2026-11-29

本文描述当前 PWA physical composition。历史 M16/M17 plans 与 qualification ledger 只作 provenance；current status 由代码、tests 和同 SHA qualification 决定。

> 非规范性说明　[离线冷启动实验](./offline-cold-start.md#implementation)在产品 bundle 的 SW 增加精确范围的启动资源交付，Window 负责校验安装和确认首个有效投影。该扩展待 ADR 0040 审议，不改变以下冻结职责和资格结论。

## 1. Frozen Topology

```text
Browser Window
  Renderer / Viewport / Web Presentation
       ↕ Control/Data/Window bridge
Session Worker
  Main + SharedStateAuthority + SessionEventHub
  RuntimeHosting
       ↓ dedicated provisioning
Subsystem Workers
  Runtime Control + State/Event/Data/Content clients

Service Worker
  installation Content / executable / runtime-info boundary
```

Window 不拥有 Main/Shared State/Session Event authority。Session Worker 不拥有 DOM/presentation。Service Worker 不成为 Session daemon、game authority 或 mutable business-state owner。

## 2. Installation Artifact

PWA consumes a generic installation bundle produced from validated manifests、executable modules、Content identities and bodies。Artifact identity covers shell generation and complete payload, so a content-only update creates a fresh installation identity。

```text
databasePath + kind + namespace + key
→ exact Content identity
```

Same local key in different databases is legal；duplicate full identity is rejected。Installation transaction writes immutable generation data before making it current；partial install is never exposed as current。

PokeMan is an external consumer of this generic contract。LoomRealm does not ship PokeMan-specific entry、staging path、Map/Battle package or copied product resources。

## 3. Service Worker Gate

Window waits for an active compatible Service Worker generation before Session bootstrap。Worker-side probe proves the current controller can serve the expected runtime-info/installation generation。

Service Worker owns：

- same-origin Content/resource realization；
- executable module retrieval；
- installation/runtime-info lookup；
- generation fencing and cache/OPFS/IndexedDB mechanics。

It does not own Runtime/Frame/Renderer/Data currentness。Update activation must not silently switch a live Session to a different installation generation。

### 3.1 安装存储与 Content 并发读取

批量读取的边界是同一 SW 实例、同一 installationId 的 **下一次只读事务**。Window Renderer 与各 Runner 仍独立发起同源 Fetch。突发请求重复打开 IDB、反序列化整条安装记录并逐级打开 OPFS 目录，这些成本可以在物理交付层分摊。场景预检、首帧和揭幕策略留给调用方。

安装库 `loomrealm-pwa-installations-v2` 只使用一种布局。元数据、启动数据和 Content 索引有不同的读取频率，按下表分开持久化。

| IndexedDB store | 键 | 内容与用途 |
| --- | --- | --- |
| `installations` | installationId | 状态、代际、root、来源、持久化信息及发布后的 256 个桶计数。决定安装可见性，供 Window 选择、退役及 GC 枚举 |
| `launch` | installationId | 两份清单及引用、可执行索引。Session PREPARE 与模块请求在同一事务读取元数据和启动数据 |
| `content` | [installationId, bucket] | 非空桶内存放条目及发布位置。Content 请求只取命中的桶。安装复用和离线验证按发布顺序还原全量，核对桶计数、归属、位置和 manifest，封版路径继续验证 indexHash |

桶号取四元组 `[kind, databasePath, namespace, key]` 的 JSON 文本按 UTF-16 码元计算 FNV-1a 的高 8 位。固定 256 桶限制发布写入次数和计数表大小，避免串行请求反序列化整份索引。碰撞时仍逐字段精确比对。桶分布可能偏斜，最坏扫描量仍受安装条目上限约束。该布局主要改善大索引和小对象请求，小安装在高并发时可能略有额外开销。

- 安装器持共享维护锁，先单独新增 staging，写入 OPFS 并回读校验。核对 staging、代际和 root 后在同一事务新增启动数据、各桶并发布 complete。写入异常中止整笔事务。退役先改状态，GC 在维护锁和使用锁约束下清理 OPFS，成功后复核归属并在单一事务按安装 ID 删除三表数据。中途失败保留不可见记录供重试。
- 打开连接或等待上一批期间收集请求，创建事务前取走整批。事务已经创建后到达的请求必须重新读表，即使旧结果还没交付。否则别的上下文可能已提交退役，后来者却加入旧 Promise。已取得快照的请求可按原语义完成，物理删除仍可能使其失败。空队列即关闭连接，失败释放本批，下一次可重新打开。不同安装互不等待，排队和执行都计入原有 32 个请求的上限。
- 每批在一次只读事务中读取元数据和去重后的目标桶。检查 sourceV1 的 scope 和 complete 后才交付。缺少预期桶或桶计数异常返回 422，按 installationId、generation、rootId 条件失效。正常缺项返回 404。每个请求独立处理条件头和响应，取消不传播到同批其他调用。
- GET、HEAD 和 304 都重新读取对象并检查长度与 SHA-256。每次读取产生独立的字节视图，摘要和 GET 响应使用同一视图，省去两次整文件复制。不要在校验后重新打开文件或延迟读取原文件，否则响应可能与已校验的字节不同。此路径继续交付完整表示，未启用可选 HTTP Range。
- SW 仅跨批保留最多 8 个只读 objects 目录句柄（含打开中的 Promise），按不可复用的 rootId 区分，读失败淘汰。句柄无法证明安装可见，也不持有使用锁。没有跨批的记录、条目、文件或响应缓存。安装写入、启动校验、可执行模块和 GC 仍独立访问存储。
- 受控页面继续绑定原代际，等待中的 SW 不接管现有 Session。相同存储布局内，封版产品的 good、previous、pending、permitted 和活跃文档仍由离线目录和使用锁保护。回退、试运行和离线冷启动仍须通过原有代际、外壳、安装及首投影检查。SW 重启丢失全部读取状态，后续请求直接由持久记录恢复。

**首次切换布局**　新代码只打开新安装库，沿用同源维护锁和 OPFS 随机根目录规则。旧安装不迁移、不复用、不批量清理。离线目录按 scope 校验 installationStore，布局改变时丢弃旧快照与文档绑定，推进撤销代数，保留 appId、最高 release 和摘要以防降级。切换后首次启动需要联网重新安装，无法回退到旧布局的本地快照。对外安装包、Content 路由、Launcher 和 Worker 协议保持原样。

## 4. Launcher PREPARE

`@loomrealm/game-launcher-pwa` validates Game Entry + PWA launch manifest、exact subsystem key join、module identities and prepared Shared State definition before Worker business side effects。

```text
installation source
→ Launcher PREPARE
→ immutable PlatformLaunchPlan
→ Session bootstrap
```

Executable capability is private to trusted Worker bootstrap。Business Definition sees author APIs, not URLs、Service Worker storage or bearer material。

## 5. Session Bootstrap

Session Worker creates one current Session composition：

```text
Main
SharedStateAuthority
SessionEventHub
RuntimeHosting
Data Broker
Window bridge
```

Shared State and Session Events must be READY before business Definition side effects。Main remains the single Control Authority even though it is physically co-located with sibling authorities。

Window bridge transports only the narrow Control/Data/lifecycle capabilities required by the Renderer product；it is not a service locator or generic MessagePort bus。

## 6. RuntimeHosting / Subsystem Worker

Each logical subsystem receives a Dedicated Worker and one launch attempt。Provisioning control installs dedicated carriers and acknowledges them before Definition import where required。

Session Events profile：

```text
Session Worker creates per-Runtime MessageChannel
→ transfers one dedicated Event port in provisioning control
→ Worker validates/installs binding
→ ACK
→ business Definition import
```

Publish/subscribe/delivery stay on the dedicated Event port。Fresh replacement binds the same live logical client, closes old subscriptions and performs no replay。

Runtime Control、Shared State、Session Events、Renderer Data and Content stay logically separate even when browser MessagePorts share common adapter mechanics。

## 7. Window Renderer

Window composes：

- Renderer Control v2 holder；
- per-subsystem Renderer Data `/3` peers；
- Render Store/Web Projector；
- Browser Window Viewport source；
- Web Presentation v3 Event publication；
- trusted Content resource access。

```text
business Web Component custom event
→ owner/session publication via Session Events
OR top-frame publication via Data `/3`
```

Physical Keyboard/Gamepad collection is provided by game-owned components such as `@loomrealm-game/common-controls`。There is no Framework Renderer input producer、`InputTarget`、`InputGate` or `input.*` protocol。

## 8. Reload / Navigation / BFCache

- full Window reload creates a fresh logical Renderer/document；
- same-generation Data replacement preserves Renderer identity but requires fresh child baseline；
- BFCache restore is accepted only if current generation/session bridge remains valid；otherwise the document fails closed/reloads；
- stale Window/Worker/Port callback cannot attach to a new Session or generation；
- presentation/bootstrap failure remains Window-local unless product lifecycle explicitly terminates Session。

## 9. Shutdown

Normal product shutdown stops new provisioning, retires Window Renderer and Runtime clients, asks Main to converge terminal state, closes Worker/Port/Service Worker resources and settles once。

Worker error、messageerror、bridge terminal、Service Worker incompatibility and Window unload each have explicit owner paths；none may independently create a second Main unwind or silently restart business Runtime。

## 10. Source Ownership

```text
window-entry.ts / window-product.ts / renderer-host.ts
  Window Renderer and presentation

session-worker-entry.ts / pwa-platform.ts / runtime-hosting.ts
  Session composition and RuntimeHosting

worker-runner-entry.ts / runner-session-events.ts
  Subsystem Worker bootstrap and runtime bindings

service-worker.ts / service-worker-*.ts / installation-store.ts
  installation/content/executable physical boundary

window-bridge.ts / data-broker.ts / message-port-carrier.ts
  narrow product-private physical adapters
```

Do not materialize generic SessionCoordinator、WorkerManager、TransportManager、Storage SPI、PluginManager or universal message broker。

## 11. Build / Qualification

Current workspace commands：

```text
npm run build -w @loomrealm/pwa
npm run build:qualification -w @loomrealm/pwa
npm run test:unit -w @loomrealm/pwa
npm test -w @loomrealm/pwa
npm run build:bundle -w @loomrealm/pwa
npm run test:regression
```

The retained `test:m16`/`test:m17` aliases are historical command names only。They do not define current product phases。Qualification uses repository-pinned real Playwright Chromium with Service Worker、Dedicated/Nested Workers、MessagePort and IndexedDB/OPFS；mock-only tests are insufficient for the product gate。

## 12. Final Invariants

1. Window / Session Worker / Subsystem Worker / Service Worker each has one narrow physical role；
2. physical co-location does not merge logical authority；
3. PREPARE and required Session services are ready before business side effects；
4. installation generation is immutable and explicitly current；
5. Control v2/Data `/3` currentness is fenced across reload/reconnect；
6. State/Event/Data/Content remain separate planes；
7. no PokeMan-specific product path exists in LoomRealm；
8. device semantics stay game-owned；
9. terminal paths are explicit、idempotent and do not auto-restart；
10. qualification belongs only to the exact candidate SHA/artifact/browser subject。
