# Renderer / Subsystem 协议分层

> 层级：系统架构
> 状态：Active Design
> 稳定程度：Implemented / Qualified
> 主要定义：Renderer Control v2、DataAuthority、Renderer Data `/3`、Render、Viewport、Presentation Event 与 Platform Broker 的分层关系
> 正式化：[Renderer Control v2](../15-contracts/main-renderer-control-v2.md)、[Renderer Data Profile v3](../15-contracts/renderer-data-profile-v3.md)、[Data Connection v1](../15-contracts/renderer-subsystem-data-connection-v1.md)、[Render Update v1](../15-contracts/render-update-v1.md)、[Viewport State v1](../15-contracts/viewport-state-v1.md)、[Frame-targeted Presentation Event v1](../15-contracts/frame-targeted-presentation-event-v1.md)
> 最近复核：2026-11-29

## 1. Layer Map

```text
Main
│ Renderer Control v2
│   Session / Runtime / Frame stack / Activation / DataAuthority
▼
Renderer
│ Renderer Data Connection v1
│   trusted binding: subsystemKey + generation + dataProfile
│
│ Renderer Data Profile `/3`
├── Render Update v1
├── Viewport State v1
└── Presentation Interest/Event v1
▼
Subsystem
```

Main 不转发 ordinary Render/Viewport/Presentation payload。Control 与 Data 可以由同一产品组合承载，但 logical authority、ordering 与 failure plane 独立。

旧 Renderer Control v1、Renderer Data `/1`/`/2` 与 Framework User Input v1 是历史合同，不属于 current deployment。

## 2. Authority Separation

```text
Main
  Session / Runtime / Frame / Activation
  current Renderer / AuthorityRevision / DataAuthority

Subsystem
  authoritative Render Domains
  desired Presentation Interest for its live Frames

Renderer
  current Control/Data replica
  Viewport observation source
  Presentation destination/provenance binding
  mechanical Web projection

Platform Broker
  one-time physical carrier provisioning and settlement
```

Renderer 不拥有 authoritative game state；Subsystem 不拥有 DOM/Viewport；Broker 不拥有 generation/profile/currentness；Main 不拥有 device schema 或 Presentation payload。

## 3. Renderer Control v2

Control v2 hello negotiates only protocol version 2 and publishes one exact current authority snapshot. Snapshot changes are monotonic by revision and contain current Session, runtimes, stack and DataAuthorities.

Removed v1 `InputTarget` is not a tolerated compatibility field：extra fields fail exact validation。Top Frame destination is derived from `stack.at(-1)` and its current Activation, not from a separate input authority object。

Control terminal does not synthesize an empty authoritative snapshot。Renderer may preserve the last managed DOM while the physical Window remains alive, but cannot admit fresh Data/Presentation work without current authority。

## 4. DataAuthority / Connection

```ts
interface DataAuthority {
  readonly subsystemKey: string;
  readonly generation: number;
  readonly dataProfile: "loomrealm.renderer-data/3";
}
```

Data Connection v1 authenticates and binds a physical carrier to that identity。A carrier does not create authority；it can only realize a committed current authority。

Same-generation replacement：

- preserves logical Renderer and wire-node universe；
- retires old reader/writer exactly once；
- requires fresh child baselines/Interest；
- does not reset Shared State、Session Events、Runtime or Frame。

Fresh generation or Session creates a fresh identity universe；stale callbacks cannot install or mutate it。

## 5. Renderer Data Profile `/3`

Closed message set：

```text
Subsystem → Renderer
  render.domains
  render.snapshot
  render.patch
  render.event
  presentation.interest

Renderer → Subsystem
  viewport.state
  presentation.event
```

Unknown type、wrong direction、extra field、authority/revision violation are protocol-fatal for the current peer。Business handler failure is isolated and must not become Data protocol-fatal。

One peer owns one reader and one serialized writer。Render、Viewport、Presentation share transport ordering only；they do not merge authority or create a cross-plane transaction。

## 6. Render

Subsystem owns the authoritative Render tree；Renderer Store owns only the current replica。Fresh carrier requires registry then complete baseline for every current Domain before projection resumes。

`render.event` is transient presentation intent：it is applicable/currentness-gated, delivered to the exact live receiver and never enters Store snapshot/history。It is not Session Events and not reverse Presentation Event。

## 7. Viewport

Renderer product composition designates one logical surface and observes CSS logical size。`viewport.state` flows Renderer → Subsystem and updates readonly `scope.viewport`。

Viewport observation：

- does not require Presentation Interest；
- does not create Frame/Activation/DataAuthority；
- does not write Render Store；
- may retain last observation across Data loss, but current applicability still follows the new carrier/baseline。

## 8. Presentation Interest / Event

Subsystem registers Frame-scoped channel Interest。Renderer receives the full desired Interest set for each current frame and uses it together with the accepted Top Frame lease。

```text
Web Presentation v3 event with broadcast="top-frame"
∧ source context current
∧ destination Top Frame lease still current
∧ matching Data `/3` carrier/generation
∧ matching Frame/channel Interest
→ presentation.event
```

Destination and source provenance are Framework-derived。Business supplies only name/channel/data。Event accepted for one destination can be sent or dropped；it cannot be redirected after stack/Activation changes。

Fresh carrier inherits no Interest、queue or in-flight publication。Subsystem automatically republishes full desired Interest；old Event is never replayed。

## 9. Platform Provisioning

Desktop may use loopback sockets/direct in-process bindings；PWA may use transferred MessagePorts。Platform differences must not change：

- binding identity validation；
- one reader / serialized writer；
- fresh carrier no replay；
- child protocol direction/currentness；
- terminal first-wins and cleanup。

Provisioning control may transfer/ack a carrier, but application payload stays on the Data carrier。Hostra RPC、Runtime Control、Shared State、Session Events、Content are not alternative Renderer Data buses。

## 10. Final Invariants

1. Control v2 owns current topology；Data `/3` carries Render/Viewport/Presentation；
2. Main/Renderer/Subsystem/Broker do not duplicate each other's authority；
3. current deployment does not negotiate `/1` or `/2`；
4. no Framework `input.*` message、`InputTarget` or `InputGate` exists；
5. Top Frame Presentation Event requires current Control lease × Data binding × Interest；
6. fresh carrier starts with fresh baseline/Interest and no transient replay；
7. shared transport ordering is not a cross-plane transaction or global ordering guarantee；
8. physical topology never appears in business identity or payload。
