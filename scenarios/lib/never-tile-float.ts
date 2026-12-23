// SPDX-License-Identifier: GPL-3.0-or-later

import assert from "node:assert/strict";

import { checkInvariants } from "./invariants.js";
import { type Session, type WindowState } from "./session.js";

export async function setRules(s: Session, ...titles: string[]): Promise<void> {
  await s.setSetting(
    "blacklist-wm-classes",
    "as",
    titles.map((title) => `gjs:${title}`),
  );
}

// Adds a rule for `w` and waits until it is out of the layout.
export async function release(s: Session, w: WindowState): Promise<void> {
  await setRules(s, w.title);
  await s.waitFor(
    () => s.snapshot(),
    (sn) => !sn.tiles.some((tile) => tile.id === w.id),
    { what: `${w.title} released` },
  );
  await s.settled();
}

// Every window but the released one, which the layout no longer places.
export async function assertRestInvariant(s: Session, released: WindowState): Promise<void> {
  const others = (await checkInvariants(s)).filter((v) => !v.includes(`(${released.id})`));
  assert.deepEqual(others, []);
}
