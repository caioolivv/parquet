// SPDX-License-Identifier: GPL-3.0-or-later

import assert from "node:assert/strict";

import { treeOn } from "./assert.js";
import { type Session, type WindowState } from "./session.js";
import { openInTurn } from "./steps.js";

export const hold = (s: Session, key = "l"): Promise<void> => s.press("Super_L", "Control_L", key);

export const letGo = (s: Session, key = "l"): Promise<void> => s.release(key, "Control_L", "Super_L");

export async function ratio(s: Session): Promise<number> {
  const root = treeOn(await s.snapshot(), 0);
  assert.ok(root && "ratio" in root, "two tiles side by side");
  return root.ratio;
}

// Two windows side by side, the left one focused: [left, right].
export async function pair(
  s: Session,
  flags: string[] = [],
  lastFlags: string[] = [],
): Promise<WindowState[]> {
  const ws = (await openInTurn(s, 2, flags, lastFlags)).sort((a, b) => a.frame.x - b.frame.x);
  await s.focus(ws[0].title);
  await s.settled();
  return ws;
}

// The hold has carried the split past the step.
export async function moving(s: Session, from: number): Promise<void> {
  await s.waitFor(
    () => ratio(s),
    (r) => r > from + 0.08,
    { what: "the held shortcut to carry the split on" },
  );
}

export async function atRest(s: Session): Promise<void> {
  await s.settled();
  await s.waitFor(
    () => s.cost(),
    (c) => c.report?.pending === 0,
    { what: "no work armed after the hold" },
  );
}
