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

// Slide *and* scale the actor from one rect to another, anchored at the
// top-left. Call immediately after move_resize_frame: the actor is already at
// the target geometry, so setting translation and scale together puts it back
// exactly over `from`, and easing both to identity grows it into place.
//
// animateCascade and animateResize each handle one axis of change and reset
// the other, which is right for a tile that moves *or* resizes. A transition
// that does both at once — floating a tile to the centre of the screen, or
// un-floating it back — needs them combined: sliding alone drags the window at
// the wrong size and reads as a flash into the corner rather than as motion.
export function animateGrow(
  actor: MetaWindowActor,
  from: { x: number; y: number; width: number; height: number },
  to: { x: number; y: number; width: number; height: number },
): void {
  const dx = from.x - to.x;
  const dy = from.y - to.y;
  const sx = from.width / Math.max(1, to.width);
  const sy = from.height / Math.max(1, to.height);
  const moved = dx !== 0 || dy !== 0;
  const scaled = Math.abs(sx - 1) >= 0.001 || Math.abs(sy - 1) >= 0.001;
  if (!moved && !scaled) return;

  actor.remove_all_transitions?.();
  // Pivot at the top-left so scale and translation compose predictably: the
  // actor scales about its own origin, then the translation carries that
  // origin to where the window used to be.
  actor.set_pivot_point?.(0, 0);
  actor.translation_x = dx;
  actor.translation_y = dy;
  actor.scale_x = sx;
  actor.scale_y = sy;
  actor.ease({
    translation_x: 0,
    translation_y: 0,
    scale_x: 1.0,
    scale_y: 1.0,
    duration: CASCADE_DURATION_MS,
    mode: Clutter.AnimationMode.EASE_OUT_QUAD,
    onComplete: () => {
      // Snap to exact identity so a later isEqual-skip can't inherit drift.
      actor.translation_x = 0;
      actor.translation_y = 0;
      actor.scale_x = 1.0;
      actor.scale_y = 1.0;
    },
  });
}
