// SPDX-License-Identifier: GPL-3.0-or-later

import type { WorkAreaRect } from "./types.js";

// Where a window is *drawn*, as opposed to where Mutter has it. Our animations
// scale the actor about its top-left corner, so the frame is drawn offset from
// the buffer corner by its margin *times the scale* (see docs/mutter.md,
// "Window actors and visibility"). Code that reasons in frame rects goes
// through these two conversions, or is off by margin x (scale - 1). Pure.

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
  return (
    Math.abs(t.translationX) < 0.5 &&
    Math.abs(t.translationY) < 0.5 &&
    Math.abs(t.scaleX - 1) < 1e-3 &&
    Math.abs(t.scaleY - 1) < 1e-3
  );
}
