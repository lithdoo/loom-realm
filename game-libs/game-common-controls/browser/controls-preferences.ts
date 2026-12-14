import { DEFAULT_SWAPS, type ButtonSwaps } from "../src/controls-remap.js";

const STORAGE_KEY = "loomrealm:game-controls:button-swaps:v1";

export function loadSwaps(target: Window): { swaps: ButtonSwaps; storageFailed: boolean } {
  let stored: string | null;
  try {
    stored = target.localStorage.getItem(STORAGE_KEY);
  } catch {
    return { swaps: DEFAULT_SWAPS, storageFailed: true };
  }
  if (stored !== null) {
    try {
      const value = JSON.parse(stored);
      if (value !== null && typeof value === "object" && !Array.isArray(value)) {
        return {
          swaps: { swapShoulders: value.swapShoulders === true, swapFaceButtons: value.swapFaceButtons === true },
          storageFailed: false,
        };
      }
    } catch {
      // Leave an unreadable record untouched until the player changes a setting.
    }
  }
  return { swaps: DEFAULT_SWAPS, storageFailed: false };
}

export function saveSwaps(target: Window, swaps: ButtonSwaps): boolean {
  try {
    target.localStorage.setItem(STORAGE_KEY, JSON.stringify(swaps));
    return true;
  } catch {
    return false;
  }
}
