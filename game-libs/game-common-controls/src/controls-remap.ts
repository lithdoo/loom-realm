import type { ControlsPublication } from "./controls-machine.js";
import { CONTROLS_BUTTONS_V1, type ControlsButtonV1, type ControlsStatePayloadV1 } from "./model.js";

export interface ButtonSwaps {
  readonly swapShoulders: boolean;
  readonly swapFaceButtons: boolean;
}

export const DEFAULT_SWAPS: ButtonSwaps = Object.freeze({ swapShoulders: false, swapFaceButtons: false });

const shoulders: Partial<Record<ControlsButtonV1, ControlsButtonV1>> = {
  leftTrigger: "leftBumper", leftBumper: "leftTrigger",
  rightTrigger: "rightBumper", rightBumper: "rightTrigger",
};
const faces: Partial<Record<ControlsButtonV1, ControlsButtonV1>> = {
  north: "west", west: "north", south: "east", east: "south",
};

function remap(button: ControlsButtonV1, swaps: ButtonSwaps): ControlsButtonV1 {
  if (swaps.swapShoulders && shoulders[button]) return shoulders[button];
  if (swaps.swapFaceButtons && faces[button]) return faces[button];
  return button;
}

export function remapState(state: ControlsStatePayloadV1, swaps: ButtonSwaps): ControlsStatePayloadV1 {
  if (!swaps.swapShoulders && !swaps.swapFaceButtons) return state;
  // Each swap is its own inverse. Walk output positions to preserve canonical order.
  const down = CONTROLS_BUTTONS_V1.filter((button) => state.down.includes(remap(button, swaps)));
  return Object.freeze({ down: Object.freeze(down) });
}

export function remapPublication(raw: ControlsPublication, swaps: ButtonSwaps): ControlsPublication {
  if (!swaps.swapShoulders && !swaps.swapFaceButtons) return raw;
  const events = raw.events.map((event) => Object.freeze({ ...event, button: remap(event.button, swaps) }));
  events.sort((a, b) => CONTROLS_BUTTONS_V1.indexOf(a.button) - CONTROLS_BUTTONS_V1.indexOf(b.button));
  return {
    state: raw.state === null ? null : remapState(raw.state, swaps),
    events: Object.freeze(events),
  };
}
