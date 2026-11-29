# Renderer → Subsystem Viewport Capability

> 层级：系统架构
> 状态：Active Design
> 稳定程度：Implemented / Qualified
> Formal SSOT：[Viewport State v1](../15-contracts/viewport-state-v1.md) · [Renderer Data Profile v3](../15-contracts/renderer-data-profile-v3.md)
> 最近复核：2026-11-29

Viewport 是 Renderer 观察、Subsystem 只读消费的 current presentation-environment fact。本文只定义 authority、role、lifetime 与 author surface；exact wire/diagnostic/callback 以正式契约为准，DOM source 由产品 composition 拥有。

## 1. Flow

```text
Renderer product designates one logical surface
→ observes CSS logical width/height
→ `viewport.state` over Renderer Data `/3`
→ Subsystem retains last accepted observation
→ readonly `scope.viewport`
→ business decides presentation policy
→ RenderDomain → Renderer Store/Projector
```

Viewport 不属于 device input，也不需要 Presentation Interest。接收尺寸不创建 Frame/Activation/DataAuthority、mutation permit 或 Render commit。

## 2. Ownership

| Owner | Owns | Does not own |
| --- | --- | --- |
| Main | Session/Renderer/Frame/Activation/DataAuthority identity | geometry sample、camera/layout policy |
| Renderer + trusted composition | designated surface、raw observation/publication | business layout、map camera、device semantics |
| Data `/3` | exact direction/schema、single reader/writer、terminal/currentness | geometry interpretation、cross-child transaction |
| Subsystem host | Runtime-scoped last observation + subscriber delivery | physical DOM/Window、business layout |
| Business runtime | projection decision using its own facts | physical geometry authority |

Current deployment only uses `loomrealm.renderer-data/3`。旧 `/1`/`/2` profile 及其 qualification 是历史 provenance，不是 compatibility target。

## 3. Surface 与 Physical Source

Current Renderer participant 只有一个由 product composition 明确指定、同 logical identity 内稳定的 surface。发布 positive safe integer CSS logical width/height；不携带 DPR、focus、device input、map facts 或 `surfaceId`。

Desktop/PWA 当前使用 document layout viewport，并以 `Window.innerWidth/innerHeight` 的合法整数样本发布。Source stop、queued callback、fresh Renderer/source identity 都必须 fenced。其他实现可以不用 DOM，但必须保持相同 observable contract。

## 4. Author Surface 与 Lifetime

```ts
interface ViewportSize {
  readonly width: number;
  readonly height: number;
}

interface Viewport {
  readonly current: ViewportSize | null;
  subscribe(listener: (value: ViewportSize | null) => void | Promise<void>): () => void;
}
```

Viewport object 与 Runtime 同 lifetime，初始 `current = null`。合法异值先更新再通知；同值不重复通知；subscribe 同步首发 current（可为 null）；listener throw/rejection 隔离；unsubscribe 幂等；Runtime terminal 后旧引用 inert。

Data loss 可以保留 last observation，但该值不证明 current carrier、Renderer 或 paintability。Fresh carrier 建立自己的 publisher cursor并发送最新 baseline；旧 carrier/source callback 不得更新新 identity。

Publisher 保持一个 writer-admitted/in-flight unit 与一个 pending latest size；未 admitted burst 可以 latest-wins coalesce。它不能绕过 shared serialized writer 或改变 Render/Presentation ordering semantics。

## 5. Permission Boundary

Receiving geometry never grants business mutation authority。Viewport callback 如果需要改变 presentation，只能调用业务已有的 RenderDomain API。本文不定义 camera、collision、menu pause、transition、multi-pane/router、DPR bundle 或 map-specific fast path。

## 6. Invariants

1. one Renderer participant → one designated logical surface；
2. Renderer publishes observation；Subsystem/business interprets it；
3. Viewport is readonly and independent of Frame Presentation Interest；
4. fresh Data carrier has fresh publisher cursor/baseline；
5. stale source/carrier callback cannot mutate new identity；
6. geometry does not create control authority or direct DOM/Store write permission。
