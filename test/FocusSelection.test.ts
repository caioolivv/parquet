// SPDX-License-Identifier: GPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { computeFocusLayout, FOCUS_SIDES } from "../src/model/FocusLayout.js";
import { alongStrip, awayFromStrip, nearestSlot, step, towardStrip } from "../src/model/FocusSelection.js";
import type { WorkAreaRect } from "../src/model/types.js";

const AREA: WorkAreaRect = { x: 8, y: 40, width: 1904, height: 1032 };

describe("towardStrip and alongStrip", () => {
  it("points at the strip on each side", () => {
    assert.equal(towardStrip("right"), "right");
    assert.equal(towardStrip("left"), "left");
    assert.equal(towardStrip("top"), "up");
    assert.equal(towardStrip("bottom"), "down");
    assert.deepEqual(
      ["left", "right", "top", "bottom"].map((side) => awayFromStrip(side as never)),
      ["right", "left", "down", "up"],
    );
  });

  it("walks a vertical strip with up and down, a horizontal one with left and right", () => {
    assert.deepEqual(
      ["up", "down", "left", "right"].map((d) => alongStrip("right", d as never)),
      [-1, 1, 0, 0],
    );
    assert.deepEqual(
      ["up", "down", "left", "right"].map((d) => alongStrip("left", d as never)),
      [-1, 1, 0, 0],
    );
    assert.deepEqual(
      ["up", "down", "left", "right"].map((d) => alongStrip("top", d as never)),
      [0, 0, -1, 1],
    );
    assert.deepEqual(
      ["up", "down", "left", "right"].map((d) => alongStrip("bottom", d as never)),
      [0, 0, -1, 1],
    );
  });
});

describe("nearestSlot", () => {
  for (const side of FOCUS_SIDES) {
    for (let count = 1; count <= 6; count += 1) {
      it(`picks the middle slot of ${count} on the ${side}`, () => {
        const l = computeFocusLayout({ area: AREA, side, thumbnailSize: 200, fraction: 0.9, gap: 8 }, count);
        // The slots are centered along the strip, as the window is beside it.
        assert.equal(nearestSlot(side, l.slots, l.centered), Math.floor((count - 1) / 2));
      });
    }
  }

  it("breaks a tie within a pixel toward the first slot", () => {
    const slots = [
      { x: 0, y: 0, width: 10, height: 10 },
      { x: 0, y: 20, width: 10, height: 10 },
    ];
    // Centers 5 and 25; the window's, 15.5, is half a pixel nearer the second.
    assert.equal(nearestSlot("right", slots, { x: 20, y: 0, width: 10, height: 31 }), 0);
    assert.equal(nearestSlot("right", slots, { x: 20, y: 0, width: 10, height: 34 }), 1);
  });

  it("is -1 with no slot", () => {
    assert.equal(nearestSlot("right", [], AREA), -1);
  });
});

describe("step", () => {
  it("walks along the strip and stops at its ends", () => {
    assert.deepEqual(step("right", 1, 3, "down"), { kind: "select", index: 2 });
    assert.deepEqual(step("right", 2, 3, "down"), { kind: "none" });
    assert.deepEqual(step("right", 1, 3, "up"), { kind: "select", index: 0 });
    assert.deepEqual(step("right", 0, 3, "up"), { kind: "none" });
    assert.deepEqual(step("bottom", 0, 2, "right"), { kind: "select", index: 1 });
    assert.deepEqual(step("top", 1, 2, "left"), { kind: "select", index: 0 });
  });

  it("ends on the key pointing back at the centered window", () => {
    assert.deepEqual(step("right", 1, 3, "left"), { kind: "end" });
    assert.deepEqual(step("left", 1, 3, "right"), { kind: "end" });
    assert.deepEqual(step("top", 1, 3, "down"), { kind: "end" });
    assert.deepEqual(step("bottom", 1, 3, "up"), { kind: "end" });
  });

  it("does nothing on the key pointing further into the strip", () => {
    assert.deepEqual(step("right", 1, 3, "right"), { kind: "none" });
    assert.deepEqual(step("bottom", 1, 3, "down"), { kind: "none" });
  });
});
