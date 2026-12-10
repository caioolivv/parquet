// SPDX-License-Identifier: GPL-3.0-or-later

import Clutter from "gi://Clutter";
import type { MetaWindowActor } from "./types.js";

const CASCADE_DURATION_MS = 200;

// Slide the actor from its old position to its new position.
// Call immediately after move_resize_frame: the translation offsets the actor
// back to where it was visually and then eases it to (0,0). `from` is where
// the window was *drawn* before the move, which is not its old frame when a
// cascade was still in flight: starting from the frame there made the window
// jump back for a frame before easing on (PR-48).
//
// For placements that only *move* a window. A size change cannot be animated
// on the actor alone — its pixels are the wrong size for part of the flight
// whichever way you scale it — and goes through WindowTransitions instead.
// Resets any leftover scale_x/y so a transition interrupted mid-flight can't
// leave an actor visually stretched.
export function animateCascade(
  actor: MetaWindowActor,
  fromX: number,
  fromY: number,
  toX: number,
  toY: number,
): void {
  const dx = fromX - toX;
  const dy = fromY - toY;
  if (dx === 0 && dy === 0) return;

  actor.remove_all_transitions?.();
  actor.scale_x = 1.0;
  actor.scale_y = 1.0;
  actor.translation_x = dx;
  actor.translation_y = dy;
  actor.ease({
    translation_x: 0,
    translation_y: 0,
    duration: CASCADE_DURATION_MS,
    mode: Clutter.AnimationMode.EASE_OUT_QUAD,
    onComplete: () => {
      // Snap to exact zero to guard against floating-point drift in
      // the interpolation.
      actor.translation_x = 0;
      actor.translation_y = 0;
    },
  });
}
