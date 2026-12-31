# Viewport State v1 Conformance

> 层级：正式契约 / Conformance Specification
> 状态：Active / Executable / Qualified
> Contract：[Viewport State v1](./viewport-state-v1.md) · [Renderer Data Profile `/3`](./renderer-data-profile-v3.md)
> 最近复核：2026-11-29

Conformance belongs to the exact executable/qualification-input subject。Historical `/1` fixture results do not qualify current `/3` code。

## 1. Representation / Direction

Fixtures must prove：

- only Renderer → Subsystem exact `{ type:"viewport.state", width, height }` accepted；
- positive safe integers accepted；fraction/zero/negative/unsafe/string rejected；
- extra/missing fields、wrong type/direction、invalid JSON/representation reject before mutation；
- 本地非法尺寸只拒绝本次调用，不写入载体。随后合法尺寸仍可在同一连接发送。
- recognized invalid Viewport reports protocol family `viewport`；unknown/common profile error reports `profile`；
- protocol terminal retires Data only, not Runtime/Frame/RenderDomain。

## 2. Retained API

```text
start: current=null
subscribe L1 → synchronous L1(null)
accept A → current already A inside L1(A), exactly once
accept A again → no duplicate
accept B → current already B, exactly once
subscribe L2 after B → synchronous L2(B)
```

Snapshot is detached/immutable。Listener synchronous throw and rejected thenable are contained。Unsubscribe is idempotent。After Runtime terminal, retained references allow no initial or later listener delivery；`current` if readable is historical only。

## 3. Bounded Publisher

With physical send blocked, generate more legal geometry changes than historical queue thresholds and interleave Render/Presentation traffic。Prove：

- at most one admitted/in-flight Viewport unit；
- at most one pending latest value；
- no linear Viewport queue growth or peer retirement from resize burst；
- admitted order preserved；
- release converges to latest value；
- old pending/in-flight does not migrate to replacement carrier；
- fresh carrier independently publishes latest baseline。

## 4. Currentness Matrix

| Scenario | Required result |
| --- | --- |
| no valid observation | no synthetic wire; current null |
| first A | publish/accept A; notify once |
| current carrier retired | retain author value; old sender/receiver inert |
| same generation fresh carrier, still A | fresh wire baseline; no duplicate author callback |
| same generation fresh carrier, B | fresh B; update-before-notify |
| fresh generation/Renderer | old source/carrier fenced; new matching baseline only |
| source has no valid sample | no zero/null/default |
| Runtime terminal | no late callback or fresh subscription delivery |

## 5. Authority Independence

Use multiple synthetic Frames/Activations and prove Viewport continues according to Data currentness, not Top Frame or Presentation Interest。Viewport receive must not mutate Stack/Activation/DataAuthority、Render Store or business RenderDomain。Focus/blur/device producer state cannot gate legal geometry；only product source usability decides whether a valid sample exists。

## 6. Product Physical Evidence

Desktop/PWA browser qualification additionally proves layout viewport sampling、flooring、hidden/visible resample、queued callback fencing、DPR-only invariance and source teardown in real Chromium。These product fixtures do not make DOM APIs part of the Core contract。

## 7. Required Current Regression

Run current Data/Subystem/Renderer package tests plus product browser gates on the same candidate SHA。Record command、environment、artifact/profile identity and subject SHA。Map/camera/menu/product performance belongs to the consuming game repository, not Core Viewport conformance。
