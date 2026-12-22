// SPDX-License-Identifier: GPL-3.0-or-later

import assert from "node:assert/strict";
import { test } from "node:test";

import {
  advanceHeld,
  heldRatio,
  HOLD_DELAY_MS,
  HOLD_RATE,
  LONGEST_TICK_MS,
} from "../src/model/HeldResize.js";

test("a key held no longer than the delay leaves the split where the step put it", () => {
  assert.equal(heldRatio(0.55, 1, 0), 0.55);
  assert.equal(heldRatio(0.55, 1, HOLD_DELAY_MS), 0.55);
});

test("past the delay the split moves at the hold rate, either way", () => {
  assert.equal(heldRatio(0.5, 1, HOLD_DELAY_MS + 200), 0.5 + HOLD_RATE * 0.2);
  assert.equal(heldRatio(0.5, -1, HOLD_DELAY_MS + 200), 0.5 - HOLD_RATE * 0.2);
});

test("a tick counts the time since the last, up to the longest", () => {
  assert.equal(advanceHeld(100, 16), 116);
  assert.equal(advanceHeld(100, 700), 100 + LONGEST_TICK_MS);
});
