# @loomrealm-game/common-controls

Reusable LoomRealm game control ports, Subsystem helpers, and browser device-input adapters.

```sh
npm install @loomrealm-game/common-controls@beta
```

The package exports its root API, `subsystem`, and the browser device-input module. See [Game Control Ports](../../doc/10-architecture/game-control-ports.md) and the [Game Common Controls Input contract](../../doc/15-contracts/game-common-controls-input-v1.md). This API is Beta.

Some browsers hide gamepads until the first button press. Use `<game-controls-input initial-gamepad-press="emit">` to receive that press as a non-repeating down event after the state update. This applies only to the first nonempty poll of supported pads when none were visible at initialization. A neutral pad also consumes this opportunity. Initialization, focus rescans and subsequent connections remain state-only. Omit the attribute for the default state-only baseline.
