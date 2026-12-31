import { DEFAULT_SWAPS, type ButtonSwaps } from "../src/controls-remap.js";

export function loadSwaps(target: Window, key: string): { swaps: ButtonSwaps; storageFailed: boolean } {
  let stored: string | null;
  try {
    stored = target.localStorage.getItem(key);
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

export function saveSwaps(target: Window, key: string, swaps: ButtonSwaps): boolean {
  try {
    target.localStorage.setItem(key, JSON.stringify(swaps));
    return true;
  } catch {
    return false;
  }
}
