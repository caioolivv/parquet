// SPDX-License-Identifier: GPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { computeFocusLayout, FOCUS_SIDES, parseFocusSide, type FocusLayoutInputs } from "../src/FocusLayout.js";
import type { WorkAreaRect } from "../src/types.js";

// A 1920x1080 monitor's work area under the top bar, inset by an 8px outer gap.
const AREA: WorkAreaRect = { x: 8, y: 40, width: 1904, height: 1032 };
const GAP = 8;
const BASE: FocusLayoutInputs = { area: AREA, side: "right", thumbnailSize: 200, fraction: 0.9, gap: GAP };

function overlaps(a: WorkAreaRect, b: WorkAreaRect): boolean {
  return a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;
}

function inside(inner: WorkAreaRect, outer: WorkAreaRect): boolean {
  return inner.x >= outer.x && inner.y >= outer.y &&
    inner.x + inner.width <= outer.x + outer.width && inner.y + inner.height <= outer.y + outer.height;
}

describe("computeFocusLayout", () => {
  it("puts a strip of the thumbnail size on the chosen side, and the window beside it", () => {
    const l = computeFocusLayout(BASE, 3);
    assert.deepEqual(l.strip, { x: 8 + 1904 - 200, y: 40, width: 200, height: 1032 });
    // 90% of the 1696x1032 left of the strip and its gap, centred there.
    assert.deepEqual(l.centred, { x: 8 + Math.trunc((1696 - 1526) / 2), y: 40 + Math.trunc((1032 - 928) / 2), width: 1526, height: 928 });
  });

  for (const side of FOCUS_SIDES) {
    for (let count = 1; count <= 8; count += 1) {
      it(`${side}, ${count} thumbnail(s): squares in the strip, clear of the window and of each other`, () => {
        const l = computeFocusLayout({ ...BASE, side }, count);
        assert.equal(l.slots.length, count);
        assert.ok(inside(l.strip, AREA), "strip inside the area");
        assert.ok(inside(l.centred, AREA), "window inside the area");
        assert.ok(!overlaps(l.strip, l.centred), "strip clear of the window");
        for (const [i, slot] of l.slots.entries()) {
          assert.equal(slot.width, slot.height, `slot ${i} square`);
          assert.ok(inside(slot, l.strip), `slot ${i} in the strip ${JSON.stringify(slot)}`);
          for (const [j, other] of l.slots.entries()) {
            if (j > i) assert.ok(!overlaps(slot, other), `slots ${i} and ${j} overlap`);
          }
        }
      });
    }
  }

  it("keeps squares at the thumbnail size while they fit, centred along the strip", () => {
    const l = computeFocusLayout(BASE, 2);
    for (const s of l.slots) assert.equal(s.width, 200);
    const top = l.slots[0].y - AREA.y;
    const bottom = AREA.y + AREA.height - (l.slots[1].y + l.slots[1].height);
    assert.ok(Math.abs(top - bottom) <= 1, `${top} vs ${bottom}`);
  });

  it("shrinks the squares when too many to fit along the strip", () => {
    const l = computeFocusLayout(BASE, 8);
    const size = l.slots[0].width;
    assert.equal(size, Math.trunc((1032 - 7 * GAP) / 8));
    assert.ok(size < 200);
  });

  it("gives hidden windows a square frame centred on the window", () => {
    const l = computeFocusLayout(BASE, 1);
    assert.equal(l.hidden.width, l.hidden.height);
    assert.equal(l.hidden.width, Math.min(l.centred.width, l.centred.height));
    assert.ok(inside(l.hidden, l.centred));
  });

  it("caps the strip at a third of the area across it", () => {
    const l = computeFocusLayout({ ...BASE, side: "top", thumbnailSize: 900 }, 1);
    assert.equal(l.strip.height, Math.trunc(1032 / 3));
  });

  it("never makes the window smaller than half the rest of the area", () => {
    const l = computeFocusLayout({ ...BASE, fraction: 0.1 }, 1);
    assert.equal(l.centred.width, Math.trunc(1696 / 2));
  });

  it("leaves room for each icon below its square, on every side", () => {
    const overhang = 30;
    for (const side of FOCUS_SIDES) {
      for (let count = 1; count <= 8; count += 1) {
        const l = computeFocusLayout({ ...BASE, side, iconOverhang: overhang }, count);
        const icons = l.slots.map((s) => ({ x: s.x, y: s.y + s.height, width: s.width, height: overhang }));
        for (const [i, icon] of icons.entries()) {
          assert.ok(inside(icon, l.strip), `${side} ${count}: icon ${i} inside the strip`);
          for (const [j, slot] of l.slots.entries()) {
            assert.ok(!overlaps(icon, slot), `${side} ${count}: icon ${i} over square ${j}`);
          }
        }
        if (side === "top" || side === "bottom") {
          assert.equal(l.strip.height, 200 + overhang, `${side}: the strip grows by the overhang`);
        }
      }
    }
  });

  it("has no slots without thumbnails", () => {
    assert.deepEqual(computeFocusLayout(BASE, 0).slots, []);
  });
});

describe("parseFocusSide", () => {
  it("accepts the four sides and falls back to right", () => {
    for (const side of FOCUS_SIDES) assert.equal(parseFocusSide(side), side);
    assert.equal(parseFocusSide("middle"), "right");
    assert.equal(parseFocusSide(undefined), "right");
  });
});
