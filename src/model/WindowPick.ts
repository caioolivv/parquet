// SPDX-License-Identifier: GPL-3.0-or-later

// Which window a click lands on, for picking one from the top bar's button.
// Pure: no gi:// imports, so it is unit-tested under Node.

import type { WorkAreaRect } from "./types.js";

export type PickCandidate<Window> = { window: Window; rect: WorkAreaRect };

// The topmost window whose frame holds (x, y), from candidates in stacking
// order, bottom first (as the shell lists its window actors); null if none.
export function pickWindowAt<Window>(
  candidates: readonly PickCandidate<Window>[],
  x: number,
  y: number,
): Window | null {
  for (let i = candidates.length - 1; i >= 0; i -= 1) {
    const { window, rect } = candidates[i];
    if (x >= rect.x && x < rect.x + rect.width && y >= rect.y && y < rect.y + rect.height) return window;
  }
  return null;
}
