// SPDX-License-Identifier: GPL-3.0-or-later

import { strict as assert } from "node:assert";
import { describe, it } from "node:test";

import { stripSlots, type StripSlotsInputs } from "../src/StripLayout.js";

describe("stripSlots", () => {
  // Focus mode's strip along the bottom of a 960px-wide area; its own
  // layout's tests (FocusLayout) cover the rest.
  const STRIP: StripSlotsInputs = {
    strip: { x: 0, y: 900, width: 960, height: 100 },
    vertical: false,
    room: 100,
    size: 100,
    minShare: 1 / 2,
    gap: 8,
    overhang: 0,
    markPx: 36,
  };

  it("gives square slots, centred along the strip", () => {
    const s = stripSlots(STRIP, 3);
    assert.equal(s.capacity, 3);
    assert.equal(s.marks, null);
    for (const slot of s.slots) assert.equal(slot.width, slot.height);
    const left = s.slots[0].x - STRIP.strip.x;
    const right = STRIP.strip.x + STRIP.strip.width - (s.slots[2].x + s.slots[2].width);
    assert.ok(Math.abs(left - right) <= 1, `centred: ${left} vs ${right}`);
  });
});
