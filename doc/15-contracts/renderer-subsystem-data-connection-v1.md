# Renderer ⇄ Subsystem Data Connection Contract v1

> 层级：正式契约
> 状态：Active / Normative / Frozen
> Contract 标识：`loomrealm.renderer-subsystem-connection / 1`
> 上游 authority：[Main ⇄ Renderer Control v2](./main-renderer-control-v2.md)
> Current application profile：[Renderer Data Profile `/3`](./renderer-data-profile-v3.md)
> Conformance：[Data Connection v1 Conformance](./renderer-subsystem-data-connection-conformance-v1.md)
> 最近复核：2026-11-29

Connection v1 不定义 application message。Main 的 DataAuthority 决定什么 `(subsystemKey, generation, dataProfile)` 被授权；Platform Broker 决定如何准备 paired physical carrier；Connection v1 只定义哪一个安全安装的 pair 此刻 current，以及替换/退役边界。

## 1. Identity

```ts
interface DataCurrentBindingV3 {
  readonly carrier: MessageCarrier;
  readonly subsystemKey: string;
  readonly generation: number;
  readonly dataProfile: "loomrealm.renderer-data/3";
}
```

Logical identity：

```text
(current Renderer participant, subsystemKey, generation, dataProfile)
```

Carrier、socket/port、candidate token、process/worker identity 都不是 logical identity。Current deployment only accepts `/3`; no `/1` or `/2` negotiation/fallback。

## 2. Roles

```text
Main
  commits current Renderer + DataAuthority

Platform Data Broker
  prepares candidate pair
  correlates one-time settlement
  installs/retires physical pair

Renderer / Subsystem Data peers
  validate trusted binding
  claim one reader + serialized writer
  run Profile `/3`
```

Broker does not inspect/translate application payload、create generation、decide profile or own business currentness。Data peers do not create Main authority merely by connecting。

## 3. Candidate / Install / Current

```text
absent
→ candidate prepared
→ both endpoints bound to exact authority identity
→ paired install commit
→ current
→ retired (terminal)
```

Candidate is private and one-shot。Before paired install commit, neither half may admit application messages。Install must verify exact subsystemKey/generation/profile and current Renderer correlation before consuming a reader。

At most one current pair exists for one logical identity on each Renderer participant。A candidate for stale/removed authority fails closed and cannot retire an unrelated current pair。

## 4. Replacement

Same-generation replacement：

```text
authority identity unchanged
→ prepare fresh pair
→ atomically make fresh pair current
→ retire old pair exactly once
```

The replacement does not：

- create a new Renderer participant；
- bump generation by itself；
- reset Runtime/Frame/Shared State/Session Events；
- migrate old reader/writer queues、Render baseline、Presentation Interest/Event or Viewport cursor；
- replay ambiguous application work。

Profile `/3` establishes all fresh child baselines after install。Connection v1 does not define a unified ready snapshot or cross-child barrier。

Fresh generation/Session/Renderer identity never adopts a pair from the old universe。

## 5. Retirement / Failure

A pair retires on explicit replacement、authority removal、Renderer retirement、carrier terminal or protocol terminal。Retirement is first-wins/idempotent：

- stop admitting new work；
- settle/abort pending operations according to Profile/DataRuntime semantics；
- release retained carrier/payload references；
- make late read/send/callback inert；
- report physical/protocol fact to the owning layer。

Data retirement alone does not fail Runtime/Frame/Main Session or destroy business RenderDomain。Platform may provision a later pair only while matching authority remains current。

## 6. Ordering

Connection provides ordered application units through one logical reader and one serialized writer。It does not provide：

- Control/Data global total order；
- cross-child transaction；
- application ACK；
- replay/idempotency journal；
- business priority/fairness policy beyond the current Profile/DataRuntime contract。

Control authority can change while Data units are queued；each child protocol must recheck applicability/currentness before commit/delivery。

## 7. Platform Equivalence

Hostra may realize the pair with loopback WebSocket；PWA may use MessagePort。Both must preserve exact string application unit、direction/order、identity preflight、single reader/writer、terminal and replacement semantics。Physical endpoint/token/port stays private and never enters business payload。

## 8. Final Invariants

1. DataAuthority != carrier != candidate != current connection != application profile；
2. only Main commit establishes logical authority；
3. candidate/settlement are one-shot and exact-identity；
4. at most one current pair per logical identity；
5. replacement uses fresh carrier-local state and no replay；
6. stale callback cannot install or mutate current pair；
7. Connection does not interpret Render/Viewport/Presentation payload；
8. Data failure remains isolated unless another owner explicitly commits broader failure；
9. Hostra/PWA physical differences do not change observable contract。
