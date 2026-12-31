# Hostra Desktop Composition

> 状态：Current Physical SSOT / Implemented
> 代码：`apps/desktop`、`packages/game-launcher-hostra`
> 决策：[ADR 0034](../../decisions/0034-hostra-owned-desktop-composition.md)
> 资格规则：[Qualification 与 Subject](../../30-development/qualification.md)
> 最近复核：2026-11-29

本文描述当前 Hostra-owned Desktop physical composition。历史 standalone Electron 计划、M15 slice 和 exact-subject PASS 保留在 Git/legacy qualification evidence，不是当前实现指令。

## 1. Ownership

```text
Hostra shell
├─ Electron / BrowserWindow / preload
├─ bounded Hostra JSON-RPC
└─ HOSTRA_SUBCMD direct child
   ↓
LoomRealm Desktop plain Node process
├─ Main / SharedStateAuthority / SessionEventHub
├─ RuntimeHosting → Node Runner
├─ Desktop Data Broker
├─ Content Service + trusted shell
├─ Renderer Control listener
├─ Data settlement listener
└─ Runtime State/Event bindings
```

Hostra shell is the only Electron/BrowserWindow/process-lifecycle owner。`apps/desktop` must not import Electron or create an alternate Window owner。LoomRealm Desktop owns only LoomRealm physical services and product policy。

Hostra JSON-RPC is host-control only：open/close window、lifecycle/event notification。It is not a generic application bus and does not carry Renderer Control/Data、Content、Shared State、Session Events or Presentation payload。

## 2. Pinned Host Baseline

Current qualification is pinned to：

```text
hostra@1.0.1-beta.1
source d863beab3c59c3bd4f271514a228fa8fee0bf5b6
Electron 44.1.1
shutdown grace 1000 ms
```

Do not follow `latest` or a moving branch。Changing Hostra source/package/Electron/lifecycle creates a new qualification subject and requires fresh evidence。

## 3. Startup

```text
Hostra launches HOSTRA_SUBCMD
→ Desktop validates product env/token/source
→ Launcher PREPARE validates Game + Hostra manifest
→ create Main/State/Event/RuntimeHosting services
→ start loopback Content/Control/Data/Session-service listeners
→ open trusted Hostra BrowserWindow
→ top-level navigation acquires document bootstrap
→ Renderer Control v2 hello/current snapshot
→ Data `/3` settlement
→ presentation starts after current baseline
```

PREPARE failure happens before Runner/business Definition side effect。Partial startup failure enters the same idempotent termination funnel。

产品通过 [Desktop 入口](../../../apps/desktop/README.md) 指定窗口标题与尺寸。只转交固定 Hostra 版本支持的外观字段，拒绝不支持的原生图标或全屏请求。窗口身份、可信 URL、调试权限由宿主掌握。Main 和 Runner 共用产品给出的帧看门狗，保留平台计时器可表示范围及退出顺序校验。

## 4. Trusted Document / Renderer Identity

Only trusted top-level navigation can acquire one document bootstrap material and create a Renderer candidate。Subresource、fetch/XHR、iframe or replay cannot mint a participant。

```text
Window reload
→ same physical Hostra Window
→ fresh document + fresh logical Renderer
→ fresh Control participant and Data bindings

same-generation Data reconnect
→ same logical Renderer
→ replace one physical Data pair
→ fresh Registry/Snapshot/Interest baseline
```

Document material contains only narrow one-time connection facts。Bearer/capability material must be consumed and removed from page-visible bootstrap state before business scripts run。

### Content 授权和读取

运行会话只获得 records、groups、resources 权限。文档仅获得 resources。Content 服务在宿主仍持有有效会话或文档时按请求续租，允许设备休眠后恢复。Renderer Control 物理连接关闭、文档被替换或宿主结束时撤销相应令牌并取消在途读取。独立的显式到期授权不续租。HTTP 共享缓存不能跳过授权。

FSDB 打开时校验目录和文件身份。Content 对首次请求的条目增量计算 SHA-256 并记录 schema 结果，随后每次读取都校验字节数和摘要。GET 先在内存或独占临时文件中暂存，经验证后通过原文件句柄按背压发送。HEAD 与 304 同样校验，无需暂存正文。单个文件没有框架字节预算，临时空间不足会导致读取失败。

Content 在鉴权后按到达顺序调度读取。内部工作窗口限制同时占用文件句柄与暂存区的请求数，窗口满时等待，轮到后重新核查授权有效期。断连、撤销和服务关闭都会取消排队和在途工作，释放读租约、关闭临时文件并清理路径。

JSONL 按行验证，单条 JSON 记录仍需要容纳该记录的解析空间。Renderer 对小资源按最近使用顺序淘汰，超出缓存空间的单项直接交给调用者。文档结束释放缓存与 Blob URL。调用方取得的字节数组独立可改。

## 5. Renderer / Presentation

Browser side composes：

- Renderer Control v2；
- Renderer Data `/3`；
- Render Store/Web Projector；
- Browser Window Viewport source；
- Web Presentation v3 Event publication；
- trusted Content resource client。

Physical Keyboard/Gamepad components belong to `@loomrealm-game/common-controls` and are loaded as business presentation resources。Desktop Renderer has no Framework `InputTarget`、`InputGate` or `input.*` Data family。

## 6. Runtime Session Services

Each Runtime receives separate logical clients and private carriers：

```text
Runtime Control
Shared State
Session Events
Renderer Data
Content
```

Current Session Events uses a dedicated loopback WebSocket capability path。RuntimeHosting creates the listener before spawn, passes `LOOMREALM_HOSTRA_SESSION_EVENTS_ENDPOINT`, Runner copies/scrubs it, completes binding, then imports business Definition。Source identity comes from the launch Runtime binding, never publisher payload。

Runner 的启动 JSON 由父进程通过一次性标准输入管道写入，结束后再解析。Data 从 Browser 经 Broker 中继到 Runner，使用 Wire 分片、确认和有序重组。中继只排队物理帧。未消费消息积压会终止对应 Data 连接，沿既有同代替换流程恢复。每条 Control、State、Session Events 和 Presentation Events 连接独立调度，不复用 Data 的队列或关闭状态。

Carrier loss follows each contract independently；it does not create a generic reconnect coordinator or reset unrelated authority。

## 7. Security

- non-empty `HOSTRA_RPC_TOKEN` required by LoomRealm product policy；
- listeners bind loopback and use unguessable one-time/capability paths；
- ordinary requests cannot acquire Renderer/Runtime capability；
- credentials/endpoints are not exposed to business Definition or DOM global state；
- logs must redact token、bearer、capability path and private payload。

## 8. Termination

Window close、Hostra RPC terminal、signal、startup failure、Main terminal and child failure converge into one product-owned idempotent termination funnel：

```text
stop new acquisition
→ retire Renderer/Runtime bindings
→ request Main/Runtime shutdown
→ close Content/Data/State/Event listeners
→ wait bounded Hostra grace
→ exit once
```

Late callbacks after terminal are inert and cannot recreate current authority。

## 9. Current Qualification

在同一个候选提交上验证 Desktop 与 Hostra 集成。将 `HOSTRA_SOURCE_DIR` 指向固定版本的 Hostra 源码，具体版本由[基线测试](../../../test/m15-boundary.test.mjs)核对。

```sh
npm run test:scope -- desktop hostra
```

日常 CI 和完整资格工作流都通过 `node scripts/ci/run-capability.mjs desktop` 验证桌面路径。工作流另外准备固定的 Hostra 运行时、图形环境及沙箱。其他测试范围和发布要求见[测试策略](../../30-development/testing.md)。

## 10. Final Invariants

1. Hostra owns Electron/Window/direct child；LoomRealm Desktop is plain Node；
2. Main remains the only logical Control Authority；
3. Hostra RPC remains host-control only；
4. trusted top-level navigation alone creates document/Renderer lifetime；
5. reload replaces Renderer identity；Data-only reconnect preserves it；
6. State/Event/Data/Content use separate narrow semantics and credentials；
7. physical device input stays game-owned；
8. all terminal paths converge through one bounded idempotent funnel；
9. qualification PASS belongs only to its exact code + Hostra subject。
