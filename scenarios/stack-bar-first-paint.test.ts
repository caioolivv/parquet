// SPDX-License-Identifier: GPL-3.0-or-later

// A stack's tab bar is in its place above its window at every paint of a move,
// a swap and a rotation, the first included (#213): the same height, the same
// offset from the window as at rest and as wide, the only one drawn, with its
// tabs opaque and its text not stretched, and the focus border is on the
// window.

import { test } from "node:test";

import { CASES, paintsOf } from "./lib/stack-bar-first-paint.js";

for (const { name, keys } of CASES) {
  test(`stack bar: in its place at every paint of ${name}`, async (t) => {
    await paintsOf(t, [], keys);
  });
}
