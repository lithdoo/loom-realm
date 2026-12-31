import type { GameControlsInputElement } from "./device-input.browser.js";
import { ControlsSettings } from "./controls-settings.js";

// This optional panel is a separate bootstrap resource. A product can
// instead drive the input's buttonSwaps API from its own settings UI.
const Input = customElements.get("game-controls-input") as typeof GameControlsInputElement | undefined;
if (!Input || Input.attach) throw new Error("Load controls settings once, after device input");
Input.attach = input => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let down = false;
  let settings: ControlsSettings | undefined;
  const sync = () => settings?.syncSwaps(input.buttonSwaps, input.persistence);
  const open = () => {
    if (!input.isConnected) return;
    settings ??= new ControlsSettings(input.ownerDocument, key => {
      const swaps = input.buttonSwaps;
      input.setButtonSwaps({ ...swaps, [key]: !swaps[key] });
    });
    sync();
    settings.open();
  };
  input.addEventListener("game-controls:open-settings", open);
  input.addEventListener("buttonswapschange", sync);
  return {
    state(payload) {
      const pressed = payload.down.includes("select");
      if (pressed === down) return;
      down = pressed;
      clearTimeout(timer);
      const delay = Number(input.getAttribute("settings-select-hold-ms"));
      if (pressed && Number.isFinite(delay) && delay > 0) {
        timer = setTimeout(() => {
          if (Number(input.getAttribute("settings-select-hold-ms")) === delay) open();
        }, delay);
      }
    },
    destroy() {
      clearTimeout(timer);
      input.removeEventListener("game-controls:open-settings", open);
      input.removeEventListener("buttonswapschange", sync);
      settings?.destroy();
    },
  };
};
