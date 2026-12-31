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
    await s.waitFor(
      () => s.window(title),
      (x) => JSON.stringify(x.frame) !== prev,
      {
        what: `${chord.join("+")} to resize ${title}`,
      },
    );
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
    await s.waitFor(
      () => s.window(title),
      (w) => w.frame.x > left.frame.x,
      { what: `${title} on the right` },
    );
    [left, right] = (await s.settled()).sort((a, b) => a.frame.x - b.frame.x);
  }
  assert.equal(right.title, title, "arranged on the right");
  return [left, right];
}

// Opens test windows w1 to wN one at a time, each once the last has settled
// (and so holds the focus), so each opens beside the one before it; opened in
// a burst, the layout would depend on timing. A slow client's window exists
// well before it is shown, and until then the next one is not placed beside
// it: each is waited for until its actor is on screen. `flags` go to every window,
// `lastFlags` only to the last, as spawn-windows.js does for --min-width,
// --min-height and --fixed. Returns the windows at rest.
export async function openInTurn(
  s: Session,
  count: number,
  flags: string[] = [],
  lastFlags: string[] = [],
): Promise<WindowState[]> {
  let ws: WindowState[] = [];
  for (let i = 1; i <= count; i++) {
    s.spawn("1", "0", "1", "--first-index", String(i), ...flags, ...(i === count ? lastFlags : []));
    await s.waitFor(
      () => s.windows(),
      (all) => all.filter((w) => w.title.startsWith("test-window") && w.actor?.visible).length === i,
      { what: `${i} test windows shown` },
    );
    ws = await s.settled();
  }
  return ws;
}

// A closed window's actor can outlive the window through the close animation.
export async function closeAndSettle(s: Session, id: number): Promise<WindowState[]> {
  await s.eval(`globalThis.__parquetCloseDone = false;
    global.get_window_actors().find(a => Number(a.meta_window.get_id()) === ${id})
      .connect("destroy", () => { globalThis.__parquetCloseDone = true; }); 0`);
  await s.closeWindow(id);
  await s.waitFor(
    () => s.eval<boolean>("globalThis.__parquetCloseDone"),
    (done) => done,
    { what: "the closing window's actor to be destroyed" },
  );
  return s.settled();
}
