# `<game-controls-input>` CustomEvent 输入源

> 状态：Active / Normative Extension / Implemented / Qualified
> 所属包：`@loomrealm-game/common-controls`
> 相邻实现：[统一操控输入 Web Component](./game-controls-input.md)
> 现行契约：[Game Common Controls Input v1](../../doc/15-contracts/game-common-controls-input-v1.md)
> 资格证据：[Custom Controls Input Qualification](../../doc/30-implementation/game-controls-custom-input-qualification.md)
> 最近复核：2026-11-29

该扩展为 `<game-controls-input>` 增加一个 component-local CustomEvent source，主要供自动化、CDP 或可访问性适配器注入完整的 14 键 held snapshot。它与 trusted Keyboard 和 standard Gamepad 状态进入同一个 Controls Machine，最终只产生现有 `controls.state` / `controls.event`。

这不是新的 Subsystem/Framework input protocol。CustomEvent 不进入 Session Events、Renderer Data 或 Web Presentation routing；Map、Dialogue 和其他业务消费者不知道 snapshot 来自 Keyboard、Gamepad 还是 custom source。

## 1. Event Shape

```ts
const target = document.querySelector("game-controls-input");

target.dispatchEvent(new CustomEvent("loomrealm:debug-input", {
  detail: {
    version: 1,
    down: ["north", "confirm"],
  },
}));
```

Admission 必须同时满足：

- `event` 是 `CustomEvent`；
- exact type `loomrealm:debug-input`；
- exact direct target 是当前 active component；
- `bubbles === false`、`composed === false`、`cancelable === false`；
- `detail` 是 exact plain object `{ version, down }`；
- `version === 1`；
- `down` 是无重复、仅包含 `CONTROLS_BUTTONS_V1` 的数组。

任何非法 detail/flag/target 都原子忽略，不改变 held state，不发部分 publication，也不 throw 到 caller。

## 2. State Composition

Custom source 是第三个 held-state source：

```text
effective(button)
= keyboard(button)
OR any standard gamepad(button)
OR custom(button)
```

只有 effective aggregate 0→1 产生 down，1→0 产生 up；同一 snapshot 重复是 no-op。一次 snapshot 中多个按钮变化只产生一份 canonical State，Events 按 `CONTROLS_BUTTONS_V1` canonical order。

Custom 与 Keyboard/Gamepad 同按一键时，任一来源先释放不得产生 false up。Custom 未使用时，Keyboard/Gamepad observable behavior 必须与既有 contract 等价。

## 3. Lifetime / Freshness

- Component duplicate-disabled 或 disconnected 时不接收；
- Window blur/hidden/unusable 清空 custom held state，只产生 reconciliation State，不合成 up Event；
- Window regain 不恢复旧 custom snapshot，必须 fresh dispatch；
- stop/disconnect 移除 listener并使 late event inert；
- keyboard focus capture 被表单控件阻挡时，custom source 仍可使用；
- custom snapshot 不跨 component、document 或 Renderer lifetime。

## 4. Security Boundary

事件名中的 `debug` 表示它是 product-private injection seam，不是跨 origin 或远程控制协议。它没有认证、授权、network transport 或 production automation discovery。产品若暴露 CDP/remote bridge，bridge 自己负责访问控制并只向目标 active element dispatch exact event。

不要把该 seam 挂到 `window`/`document`，不要允许 bubbling/composed，也不要把任意对象 truthy-coerce 成按钮状态。

## 5. Implementation Owner

```text
browser/controls-source.ts
  validates direct CustomEvent
  maps exact snapshot to machine.applyCustomState

src/controls-machine.ts
  owns source aggregation、canonical publication、freshness

browser/device-input.browser.ts
  passes the active component as eventTarget
```

Built consumer entry：

```text
@loomrealm-game/common-controls/browser/device-input.browser.js
```

PokeMan 或其他产品通过正常 package/artifact consumption 获取 bundle；LoomRealm 不维护 PokeMan-specific staged copies。

## 6. Required Verification

```text
npm run build -w @loomrealm-game/common-controls
npm test -w @loomrealm-game/common-controls
npm run test:game-controls-input:qualification
npm run test:game-common-controls-input:qualification
npm run docs:check-links
npm run docs:build
git diff --check
```

Qualification 必须覆盖 valid/invalid event shape、direct target、duplicate/disconnect、source overlap、reconciliation、canonical ordering，以及 custom-unused backward compatibility。

## 7. Non-goals

- new Framework Renderer Data kind；
- Session Event or Presentation Event channel；
- business semantic command；
- Map/Dialogue/PokeMan ownership；
- remote-control authentication protocol；
- second Controls Machine or alternate button vocabulary。
