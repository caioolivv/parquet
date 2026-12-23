// SPDX-License-Identifier: GPL-3.0-or-later

// The overview copy follows a stack bar moving under it (#240).
// Serial: a slow commit under load can land after the overview has closed.

import { test } from "node:test";

import { needs, withSession } from "./lib/session.js";
import { assertMovingCopy, assertTabPositions } from "./lib/stack-tabs-margin.js";

test(
  "stack bar: overview copy follows a moving bar with shadow margins, slow client",
  { skip: !needs.command("blackbox-terminal").ok() && "needs Black Box" },
  async (t) => {
    await withSession(t, {}, (s) => assertMovingCopy(s, ["--slow-commit", "150"]));
  },
);

// The normal-client Alt+Tab can miss the focus handoff under load.
test(
  "stack bar: tabs stay in place across different margins",
  { skip: !needs.command("blackbox-terminal").ok() && "needs Black Box" },
  async (t) => {
    await withSession(t, {}, (s) => assertTabPositions(s, []));
  },
);
