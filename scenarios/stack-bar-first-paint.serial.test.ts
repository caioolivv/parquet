// SPDX-License-Identifier: GPL-3.0-or-later

// stack-bar-first-paint.test.ts with a client that commits late, but within
// the transition's 100ms wait. Serial: under load it commits past that wait
// and a different path is taken.

import { test } from "node:test";

import { CASES, paintsOf } from "./lib/stack-bar-first-paint.js";

for (const { name, keys } of CASES) {
  test(`stack bar: in its place at every paint of ${name} of a slow client`, async (t) => {
    await paintsOf(t, ["--slow-commit", "70"], keys);
  });
}
