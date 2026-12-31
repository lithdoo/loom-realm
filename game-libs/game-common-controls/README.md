# @loomrealm-game/common-controls

Reusable LoomRealm game control ports, Subsystem helpers, and browser device-input adapters.

```sh
npm install @loomrealm-game/common-controls@beta
```

The package exports its root API, `subsystem`, the browser device-input module and an optional settings panel. See [Game Control Ports](../../doc/10-architecture/game-control-ports.md) and the [Game Common Controls Input contract](../../doc/15-contracts/game-common-controls-input-v1.md). This API is Beta.

Some browsers hide gamepads until the first button press. Use `<game-controls-input initial-gamepad-press="emit">` to receive that press as a non-repeating down event after the state update. This applies only to the first nonempty poll of supported pads when none were visible at initialization. A neutral pad also consumes this opportunity. Initialization, focus rescans and subsequent connections remain state-only. Omit the attribute for the default state-only baseline.

## Product preferences

The default device input has no settings panel, long-press shortcut or local storage access. A product can read `input.buttonSwaps`, call `input.setButtonSwaps({ swapShoulders: true, swapFaceButtons: false })` and listen for `buttonswapschange`. A layout change reconciles held state without sending synthetic button events.

For persistence, supply a product-owned `preferences-key` on `game-controls-input`. Omit it to keep changes in memory. The `persistence` getter reports `disabled`, `enabled` or `failed`.

To use the optional Chinese panel, load `browser/controls-settings.browser.js` after `browser/device-input.browser.js` before mounting the element. Dispatch `new Event("game-controls:open-settings")` on it to open the panel. For an optional Select shortcut, set `settings-select-hold-ms` to the desired duration. Fullscreen requests require a direct user action in the panel.
