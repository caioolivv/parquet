// SPDX-License-Identifier: GPL-3.0-or-later

import assert from "node:assert/strict";
import { test } from "node:test";

import { pickWindowAt } from "../src/model/WindowPick.js";

test("a pick takes the topmost window under the point (PR-70)", () => {
  const candidates = [
    { window: "bottom", rect: { x: 0, y: 0, width: 100, height: 100 } },
    { window: "top", rect: { x: 50, y: 50, width: 100, height: 100 } },
  ];
  assert.equal(pickWindowAt(candidates, 75, 75), "top");
  assert.equal(pickWindowAt(candidates, 10, 10), "bottom");
  assert.equal(pickWindowAt(candidates, 149, 149), "top");
  // The right and bottom edges are outside.
  assert.equal(pickWindowAt(candidates, 150, 150), null);
  assert.equal(pickWindowAt([], 0, 0), null);
});
