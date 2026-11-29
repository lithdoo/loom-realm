# Renderer → Subsystem Viewport State v1

> 层级：正式契约 / Child Protocol
> 状态：Active / Normative / Frozen / Implemented / Qualified
> 标识：`loomrealm.viewport-state/1`
> Parent：[Renderer Data Profile `/3`](./renderer-data-profile-v3.md)
> Conformance：[Viewport State v1 Conformance](./viewport-state-conformance-v1.md)
> 最近复核：2026-11-29

本协议定义 single logical presentation surface 的 CSS logical size、wire、retention/currentness、bounded publication 与 Subsystem author API。Desktop/PWA DOM sampling 和 game layout/camera/performance 不属于 wire contract。

## 1. Surface Observation

Current Renderer composition designates exactly one stable logical presentation surface。Observation uses CSS logical pixels：raw finite positive numbers are normalized with `Math.floor`；both results must be positive safe integers。No valid sample means no synthetic zero/null/default publication。

The contract does not require DOM `Window`；current Desktop/PWA products use layout viewport `innerWidth/innerHeight`。DPR、focus、visibility、device input、Frame、map/camera metadata are not part of Viewport identity or payload。

## 2. Exact Message

```ts
interface ViewportStateV1 {
  readonly type: "viewport.state";
  readonly width: number;
  readonly height: number;
}
```

Exact own keys `{ type, width, height }`。Width/height are positive safe integers。No DPR、focus、timestamp、revision、surfaceId、Frame/Activation or business metadata。

Direction is Renderer → Subsystem only。Wrong direction、extra/missing field or invalid value is Data protocol-fatal family `viewport`；it retires that Data peer, not Runtime/Frame/Session。

## 3. Publisher

Each current carrier has：

```text
≤ 1 viewport unit admitted/in-flight
≤ 1 pending latest normalized size
```

New observation replaces the not-yet-admitted pending value；equal normalized size may suppress。Admitted unit is never withdrawn/reordered。When send settles, publisher admits the latest pending value if different from the last submitted value。

Fresh carrier has a fresh cursor and publishes the latest legal observation as its baseline。Old pending/in-flight work never migrates。Viewport shares Profile `/3` serialized writer but does not add a generic priority scheduler or cross-child transaction。

## 4. Subsystem Author API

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

The object is Runtime-scoped。Initial current is null。On legal changed value：update detached/immutable current first, then notify。Equal value causes no duplicate callback。Subscribe synchronously delivers the current value including null；throw/rejection is isolated；unsubscribe is idempotent。

Carrier loss retains last observation as historical value and causes no null callback。That retained value does not prove current Renderer/carrier/paintability。Fresh matching baseline may converge without callback if equal。Runtime terminal makes existing/future listener delivery inert。

## 5. Authority Independence

Viewport publication/receive is independent of Frame active/suspended、Activation、Presentation Interest、device focus/source and business mutation gate。Receiving geometry does not create or modify Main authority and cannot directly write Renderer Store/DOM。Business may react only through its existing RenderDomain APIs。

## 6. Failure

- malformed wire/schema/direction → Data protocol-fatal `viewport`；
- local source has no valid sample → no publication, peer remains healthy；
- listener throw/reject → local containment, reader continues；
- send/carrier failure → retire that Data carrier；
- stale source/carrier callback → discard without mutating current author value。

## 7. Non-goals

Multiple surfaces/router、DPR bundle、focus/visibility protocol、camera/map policy、Frame-specific Viewport Interest、ACK/revision/history、direct DOM/Store mutation、cross-child atomic snapshot。

## 8. Invariants

1. one current Renderer participant designates one logical surface；
2. wire is exact Renderer → Subsystem full latest state；
3. publisher storage is bounded latest-wins before writer admission；
4. fresh carrier publishes fresh baseline with no old queue migration；
5. author API is Runtime-scoped readonly retained observation；
6. stale source/peer cannot mutate newer identity；
7. geometry never grants control or business mutation authority。
