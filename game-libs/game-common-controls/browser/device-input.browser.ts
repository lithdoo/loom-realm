import { DEFAULT_SWAPS, remapPublication, remapState, type ButtonSwaps } from "../src/controls-remap.js";
import { loadSwaps, saveSwaps } from "./controls-preferences.js";
import { ControlsSettings } from "./controls-settings.js";
import type { ControlsPublication } from "../src/controls-machine.js";
import {
  CONTROLS_STATE_REFRESH_MS, DEVICE_STATE_REFRESH_MS, EMPTY_CONTROLS_STATE_V1, isNonEmptyDeviceState,
  type ControlsStatePayloadV1, type DeviceInputChange, type DeviceStateChannel, type JsonObject, type JsonValue,
} from "../src/model.js";
import { createControlsInputSource } from "./controls-source.js";
import { createGamepadInputSource } from "./gamepad-source.js";
import { createKeyboardInputSource } from "./keyboard-source.js";
import { createPointerInputSource } from "./pointer-source.js";
import type { DeviceInputSource } from "./source-types.js";

interface PresentationContext {
  emitCustomEvent(
    name: string,
    data?: Readonly<Record<string, JsonValue>>,
    options?: { readonly broadcast?: boolean | "top-frame"; readonly channel?: string },
  ): void;
}

const owners = new WeakMap<Window, Map<string, HTMLElement>>();
const SELECT_HOLD_MS = 800;

abstract class DeviceInputElement extends HTMLElement {
  private context?: PresentationContext;
  private stopSource?: () => void;
  private refreshTimer?: ReturnType<typeof setInterval>;
  private refresh?: { readonly channel: DeviceStateChannel; readonly payload: JsonObject };
  private claimed = false;
  protected abstract readonly device: string;
  protected abstract source(target: Window): DeviceInputSource;

  receiveRenderContext(context: PresentationContext): void {
    if (context === null || typeof context !== "object" || typeof context.emitCustomEvent !== "function") {
      throw new TypeError("Invalid WebPresentationContext");
    }
    this.context = context;
    this.startIfReady();
  }

  connectedCallback(): void { this.startIfReady(); }

  disconnectedCallback(): void {
    this.stopSource?.(); this.stopSource = undefined;
    this.stopRefresh();
    const target = this.ownerDocument.defaultView;
    if (target !== null && this.claimed) {
      const registry = owners.get(target);
      if (registry?.get(this.device) === this) registry.delete(this.device);
    }
    this.claimed = false;
  }

  private startIfReady(): void {
    if (!this.isConnected || this.context === undefined || this.stopSource !== undefined) return;
    const target = this.ownerDocument.defaultView;
    if (target === null) return;
    const registry = owners.get(target) ?? new Map<string, HTMLElement>();
    if (!owners.has(target)) owners.set(target, registry);
    const current = registry.get(this.device);
    if (current !== undefined && current !== this) {
      this.setAttribute("data-input-disabled", "duplicate");
      return;
    }
    this.removeAttribute("data-input-disabled");
    registry.set(this.device, this);
    this.claimed = true;
    this.stopSource = this.source(target).start((change) => this.emit(change));
  }

  private emit(change: DeviceInputChange): void {
    this.context?.emitCustomEvent(
      change.kind === "state" ? "input.state" : "input.event",
      change.payload,
      { broadcast: true, channel: change.channel },
    );
    if (change.kind !== "state") return;
    if (!isNonEmptyDeviceState(change.channel, change.payload)) { this.stopRefresh(); return; }
    this.refresh = { channel: change.channel, payload: change.payload };
    if (this.refreshTimer !== undefined) return;
    this.refreshTimer = setInterval(() => {
      const current = this.refresh;
      if (current !== undefined && this.isConnected) {
        this.context?.emitCustomEvent("input.state", current.payload, { broadcast: true, channel: current.channel });
      }
    }, DEVICE_STATE_REFRESH_MS);
  }

  private stopRefresh(): void {
    if (this.refreshTimer !== undefined) clearInterval(this.refreshTimer);
    this.refreshTimer = undefined; this.refresh = undefined;
  }
}

class GameKeyboardInputElement extends DeviceInputElement {
  protected readonly device = "keyboard";
  protected source(target: Window): DeviceInputSource { return createKeyboardInputSource(target); }
}
class GamePointerInputElement extends DeviceInputElement {
  protected readonly device = "pointer";
  protected source(target: Window): DeviceInputSource { return createPointerInputSource(target); }
}
class GameGamepadInputElement extends DeviceInputElement {
  protected readonly device = "gamepad";
  protected source(target: Window): DeviceInputSource { return createGamepadInputSource(target); }
}

class GameControlsInputElement extends HTMLElement {
  private context?: PresentationContext;
  private stopSource?: () => void;
  private refreshTimer?: ReturnType<typeof setInterval>;
  private refreshPayload?: ControlsStatePayloadV1;
  private selectTimer?: ReturnType<typeof setTimeout>;
  private selectDown = false;
  private selectTriggered = false;
  private settings?: ControlsSettings;
  private swaps = DEFAULT_SWAPS;
  private storageFailed = false;
  private rawState = EMPTY_CONTROLS_STATE_V1;
  private claimed = false;

  receiveRenderContext(context: PresentationContext): void {
    if (context === null || typeof context !== "object" || typeof context.emitCustomEvent !== "function") {
      throw new TypeError("Invalid WebPresentationContext");
    }
    this.context = context;
    this.startIfReady();
  }

  connectedCallback(): void { this.startIfReady(); }

  disconnectedCallback(): void {
    // A projector insertBefore disconnects this element and reconnects it in the
    // same turn. That move must keep the open menu; only a real removal tears it down.
    queueMicrotask(() => {
      if (this.isConnected) return;
      this.stopSource?.();
      this.stopSource = undefined;
      this.stopRefresh();
      this.resetSelectHold();
      this.settings?.destroy();
      this.settings = undefined;
      this.rawState = EMPTY_CONTROLS_STATE_V1;
      const target = this.ownerDocument.defaultView;
      if (target !== null && this.claimed) {
        const registry = owners.get(target);
        if (registry?.get("controls") === this) registry.delete("controls");
      }
      this.claimed = false;
    });
  }

  private startIfReady(): void {
    if (!this.isConnected || this.context === undefined || this.stopSource !== undefined) return;
    const target = this.ownerDocument.defaultView;
    if (target === null) return;
    const registry = owners.get(target) ?? new Map<string, HTMLElement>();
    if (!owners.has(target)) owners.set(target, registry);
    const current = registry.get("controls");
    if (current !== undefined && current !== this) {
      this.setAttribute("data-input-disabled", "duplicate");
      return;
    }
    this.removeAttribute("data-input-disabled");
    registry.set("controls", this);
    this.claimed = true;
    ({ swaps: this.swaps, storageFailed: this.storageFailed } = loadSwaps(target));
    this.stopSource = createControlsInputSource(target, this).start((publication) => {
      if (publication.state !== null) this.rawState = publication.state;
      this.emit(remapPublication(publication, this.swaps));
    });
  }

  private toggleSwap(key: keyof ButtonSwaps): void {
    const target = this.ownerDocument.defaultView;
    if (!target || !this.isConnected) return;
    this.swaps = { ...this.swaps, [key]: !this.swaps[key] };
    this.storageFailed = !saveSwaps(target, this.swaps);
    this.settings?.syncSwaps(this.swaps, this.storageFailed);

    // A layout change reconciles held state without fabricating button edges.
    const next = remapState(this.rawState, this.swaps);
    const previous = this.refreshPayload ?? EMPTY_CONTROLS_STATE_V1;
    if (next.down.some((button, index) => button !== previous.down[index])) {
      this.emit({ state: next, events: [] });
    }
  }

  private emit(publication: ControlsPublication): void {
    if (publication.state !== null) {
      const state = publication.state;
      this.updateSelectHold(state.down.includes("select"));
      this.context?.emitCustomEvent("input.state", state, { broadcast: "top-frame", channel: "controls.state" });
      if (state.down.length === 0) this.stopRefresh();
      else {
        this.refreshPayload = state;
        if (this.refreshTimer === undefined) {
          this.refreshTimer = setInterval(() => {
            const current = this.refreshPayload;
            if (current !== undefined && this.isConnected) {
              this.context?.emitCustomEvent("input.state", current, { broadcast: "top-frame", channel: "controls.state" });
            }
          }, CONTROLS_STATE_REFRESH_MS);
        }
      }
    }
    for (const event of publication.events) {
      this.context?.emitCustomEvent("input.event", event, { broadcast: "top-frame", channel: "controls.event" });
    }
  }

  private stopRefresh(): void {
    if (this.refreshTimer !== undefined) clearInterval(this.refreshTimer);
    this.refreshTimer = undefined;
    this.refreshPayload = undefined;
  }

  private updateSelectHold(pressed: boolean): void {
    if (pressed === this.selectDown) return;
    this.selectDown = pressed;
    if (!pressed) {
      this.cancelSelectTimer();
      this.selectTriggered = false;
      return;
    }
    this.selectTriggered = false;
    this.selectTimer = setTimeout(() => {
      this.selectTimer = undefined;
      if (!this.isConnected || !this.selectDown || this.selectTriggered) return;
      this.selectTriggered = true;
      this.openOverlay();
    }, SELECT_HOLD_MS);
  }

  private cancelSelectTimer(): void {
    if (this.selectTimer !== undefined) clearTimeout(this.selectTimer);
    this.selectTimer = undefined;
  }

  private resetSelectHold(): void {
    this.cancelSelectTimer();
    this.selectDown = false;
    this.selectTriggered = false;
  }

  private openOverlay(): void {
    this.settings ??= new ControlsSettings(this.ownerDocument, (key) => this.toggleSwap(key));
    this.settings.syncSwaps(this.swaps, this.storageFailed);
    this.settings.open();
  }
}

customElements.define("game-keyboard-input", GameKeyboardInputElement);
customElements.define("game-pointer-input", GamePointerInputElement);
customElements.define("game-gamepad-input", GameGamepadInputElement);
customElements.define("game-controls-input", GameControlsInputElement);
