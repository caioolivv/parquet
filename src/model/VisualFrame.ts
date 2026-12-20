// SPDX-License-Identifier: GPL-3.0-or-later

import type { WorkAreaRect } from "./types.js";

// Where a window is *drawn*, as opposed to where Mutter has it (PR-48).
//
// A window actor is allocated at the window's buffer rect, which on a
// client-side-decorated window is the frame plus its shadow margins, and our
// animations transform it about its top-left corner (pivot (0, 0)): a cascade
// translates it, a WindowTransition also scales it. So the frame is drawn
// offset from the buffer corner by its margin *times the scale*, not by the
// margin alone. Anything that reasons in frame rects (the transition's `from`
// and target, the clone it puts over the frame) has to go through these two
// conversions, or it is off by margin x (scale - 1): up to a few dozen pixels
// for a window halving or doubling, which shows as the window and its clone
// failing to line up.
//
// Kept free of gi:// imports so the arithmetic is unit-tested under Node.

export type ActorTransform = {
  translationX: number;
  translationY: number;
  scaleX: number;
  scaleY: number;
};

export const IDENTITY: ActorTransform = { translationX: 0, translationY: 0, scaleX: 1, scaleY: 1 };

// The rect `frame` is drawn at, for an actor allocated at `buffer` and
// transformed by `t` about its top-left corner.
export function drawnFrame(frame: WorkAreaRect, buffer: WorkAreaRect, t: ActorTransform): WorkAreaRect {
  return {
    x: buffer.x + t.translationX + (frame.x - buffer.x) * t.scaleX,
    y: buffer.y + t.translationY + (frame.y - buffer.y) * t.scaleY,
    width: frame.width * t.scaleX,
    height: frame.height * t.scaleY,
  };
}

// The transform that draws `frame` (allocated at `buffer`) exactly over
// `onto`: the inverse of drawnFrame. A WindowTransition starts the real
// window here, superimposed on its snapshot, and eases it to IDENTITY.
export function transformOnto(frame: WorkAreaRect, buffer: WorkAreaRect, onto: WorkAreaRect): ActorTransform {
  const scaleX = frame.width > 0 ? onto.width / frame.width : 1;
  const scaleY = frame.height > 0 ? onto.height / frame.height : 1;
  return {
    scaleX,
    scaleY,
    translationX: onto.x - buffer.x - (frame.x - buffer.x) * scaleX,
    translationY: onto.y - buffer.y - (frame.y - buffer.y) * scaleY,
  };
}

// Whether a transform moves or scales anything, within half a pixel of the
// frame's size (a finished ease can leave a float a hair off its target).
export function isIdentity(t: ActorTransform): boolean {
  return Math.abs(t.translationX) < 0.5 && Math.abs(t.translationY) < 0.5 &&
    Math.abs(t.scaleX - 1) < 1e-3 && Math.abs(t.scaleY - 1) < 1e-3;
}
