import Clutter from "gi://Clutter";
import type { MetaWindowActor } from "./types.js";

const CASCADE_DURATION_MS = 200;

// Slide the actor from its old position to its new position.
// Call immediately after move_resize_frame so the client already renders
// at the target size; the translation offsets the actor back to where it was
// visually and then eases it to (0,0).
// Resets any leftover scale_x/y from a prior animateResize so cross-type
// contamination can't leave an actor visually stretched.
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

// Scale the actor from its old size to its new size, anchored at the top-left
// corner. Used when a tile grows/shrinks in place without moving — the actor
// has already been resized by move_resize_frame; this eases the scale back to
// 1.0 so the expansion looks animated rather than instantaneous.
// Resets any leftover translation_x/y from a prior animateCascade and uses
// onComplete to guarantee a clean scale=1.0 final state, so a future relayout
// that hits the isEqual-skip branch can't see a stuck non-unit scale.
export function animateResize(
  actor: MetaWindowActor,
  fromWidth: number,
  fromHeight: number,
  toWidth: number,
  toHeight: number,
): void {
  // Skip animation for sub-2px changes — these are floating-point rounding
  // artefacts from the BSP layout, not meaningful user-visible resizes. The
  // frame is still updated by move_resize_frame; we just don't animate it.
  if (Math.abs(fromWidth - toWidth) < 2 && Math.abs(fromHeight - toHeight) < 2) return;
  const sx = fromWidth / Math.max(1, toWidth);
  const sy = fromHeight / Math.max(1, toHeight);
  if (Math.abs(sx - 1) < 0.001 && Math.abs(sy - 1) < 0.001) return;

  actor.remove_all_transitions?.();
  // Anchor at top-left so growth appears to expand rightward / downward.
  actor.set_pivot_point?.(0, 0);
  actor.translation_x = 0;
  actor.translation_y = 0;
  actor.scale_x = sx;
  actor.scale_y = sy;
  actor.ease({
    scale_x: 1.0,
    scale_y: 1.0,
    duration: CASCADE_DURATION_MS,
    mode: Clutter.AnimationMode.EASE_OUT_QUAD,
    onComplete: () => {
      // Snap to exact 1.0 to guard against floating-point drift in the
      // interpolation. Without this, repeated relayouts can leave scale at
      // 0.9998 etc. and the next animateResize starts from a slightly
      // wrong baseline — visible as a subtle pulse.
      actor.scale_x = 1.0;
      actor.scale_y = 1.0;
    },
  });
}

// Animates the actor from `from` to `to` and only then applies the real
// geometry, via `commit`. Returns false if the change is too small to animate,
// in which case the caller should just apply the geometry itself.
//
// Every other helper here is called *after* move_resize_frame, on the
// assumption that the actor is already at its new size — so scaling it by
// old/new lands on the old size. That assumption does not hold across a large
// change: a Wayland client commits its new buffer a few frames later, so the
// scale multiplies content that is still the old size. Un-floating a 684x381
// float into a 428x477 tile scaled the old content by (1.6, 0.8) and painted
// it at roughly 1094x305 — wider than either rect, which reads as the window
// flashing bigger before it settles.
//
// Animating first avoids the question entirely: the actor is transformed from
// geometry it genuinely has, and the resize lands on the last frame, when the
// actor is already visually at the target. The swap from scaled-old to real-new
// content happens at identical geometry.
export function animateGrowThenCommit(
  actor: MetaWindowActor,
  from: { x: number; y: number; width: number; height: number },
  to: { x: number; y: number; width: number; height: number },
  commit: () => void,
): boolean {
  const dx = to.x - from.x;
  const dy = to.y - from.y;
  const sx = to.width / Math.max(1, from.width);
  const sy = to.height / Math.max(1, from.height);
  const moved = dx !== 0 || dy !== 0;
  const scaled = Math.abs(sx - 1) >= 0.001 || Math.abs(sy - 1) >= 0.001;
  if (!moved && !scaled) return false;

  actor.remove_all_transitions?.();
  // Pivot at the top-left so scale and translation compose predictably: the
  // actor scales about its own origin, and the translation carries that origin
  // to the target position.
  actor.set_pivot_point?.(0, 0);
  actor.translation_x = 0;
  actor.translation_y = 0;
  actor.scale_x = 1.0;
  actor.scale_y = 1.0;
  actor.ease({
    translation_x: dx,
    translation_y: dy,
    scale_x: sx,
    scale_y: sy,
    duration: CASCADE_DURATION_MS,
    mode: Clutter.AnimationMode.EASE_OUT_QUAD,
    onComplete: () => {
      // Reset before committing: the actor must be back at identity by the
      // time it is painted at its real new geometry, or the transform would
      // apply on top of it.
      actor.translation_x = 0;
      actor.translation_y = 0;
      actor.scale_x = 1.0;
      actor.scale_y = 1.0;
      commit();
    },
  });
  return true;
}
