// SPDX-License-Identifier: GPL-3.0-or-later

// Multi-step driving helpers built on Session.

import assert from "node:assert/strict";

import type { Session, WindowState } from "./session.js";

// Presses a resize chord on the focused window, one step at a time, until
// `done` holds for the window titled `title`. Each press must change its
// frame, or the resize has hit a bound and the helper fails.
export async function resizeUntil(
  s: Session,
  title: string,
  chord: string[],
  done: (w: WindowState) => boolean,
  maxSteps = 12,
): Promise<WindowState> {
  await s.focus(title);
  let w = await s.window(title);
  for (let step = 0; !done(w); step++) {
    assert.ok(step < maxSteps, `${title} stopped resizing at ${w.frame.width}x${w.frame.height}`);
    const prev = JSON.stringify(w.frame);
    await s.keys(...chord);
    await s.waitFor(() => s.window(title), (x) => JSON.stringify(x.frame) !== prev, {
      what: `${chord.join("+")} to resize ${title}`,
    });
    await s.settled();
    w = await s.window(title);
  }
  return w;
}

// Puts the window titled `title` on the right of a side-by-side pair (by
// swapping, Super+Shift+L) and returns the pair as [left, right]. Which side
// a new window opens on depends on focus at its arrival, so scenarios that
// need a given window on a given side arrange it first.
export async function putOnRight(s: Session, title: string): Promise<[WindowState, WindowState]> {
  let [left, right] = (await s.settled()).sort((a, b) => a.frame.x - b.frame.x);
  if (left.title === title) {
    await s.focus(title);
    await s.keys("Super_L", "Shift_L", "l");
    await s.waitFor(() => s.window(title), (w) => w.frame.x > left.frame.x, { what: `${title} on the right` });
    [left, right] = (await s.settled()).sort((a, b) => a.frame.x - b.frame.x);
  }
  assert.equal(right.title, title, "arranged on the right");
  return [left, right];
}
