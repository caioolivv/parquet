// SPDX-License-Identifier: GPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  clampFirst,
  computeFocusLayout,
  FOCUS_SIDES,
  type FocusLayoutInputs,
  OVERFLOW_MARK_PX,
  parseFocusSide,
  revealFirst,
  THUMBNAIL_GAP_PX,
} from "../src/model/FocusLayout.js";
import type { WorkAreaRect } from "../src/model/types.js";

// A 1920x1080 monitor's work area under the top bar, inset by an 8px outer gap.
const AREA: WorkAreaRect = { x: 8, y: 40, width: 1904, height: 1032 };
const GAP = 8;
const BASE: FocusLayoutInputs = { area: AREA, side: "right", thumbnailSize: 200, gap: GAP };

function overlaps(a: WorkAreaRect, b: WorkAreaRect): boolean {
  return a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;
}

function inside(inner: WorkAreaRect, outer: WorkAreaRect): boolean {
  return (
    inner.x >= outer.x &&
    inner.y >= outer.y &&
    inner.x + inner.width <= outer.x + outer.width &&
    inner.y + inner.height <= outer.y + outer.height
  );
}

describe("computeFocusLayout", () => {
  it("puts a strip of the thumbnail size on the chosen side, and the window beside it", () => {
    const l = computeFocusLayout(BASE, 3);
    assert.deepEqual(l.strip, { x: 8 + 1904 - 200, y: 40, width: 200, height: 1032 });
    // All of the 1696x1032 left of the strip and its gap.
    assert.deepEqual(l.centered, { x: 8, y: 40, width: 1696, height: 1032 });
  });

  for (const side of FOCUS_SIDES) {
    for (let count = 1; count <= 8; count += 1) {
      it(`${side}, ${count} thumbnail(s): squares in the strip, clear of the window and of each other`, () => {
        const l = computeFocusLayout({ ...BASE, side }, count);
        assert.equal(l.slots.length, count);
        assert.ok(inside(l.strip, AREA), "strip inside the area");
        assert.ok(inside(l.centered, AREA), "window inside the area");
        assert.ok(!overlaps(l.strip, l.centered), "strip clear of the window");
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

  it("keeps squares at the thumbnail size while they fit, centered along the strip", () => {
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

  it("has no overflow marks while every thumbnail fits", () => {
    const l = computeFocusLayout(BASE, 8);
    assert.equal(l.capacity, 8);
    assert.equal(l.marks, null);
  });

  it("stops shrinking at half the thumbnail size, and shows as many as fit between the marks", () => {
    // 1032px along: 100px squares 8px apart, between two marks and their gaps.
    const l = computeFocusLayout(BASE, 20);
    const length = 1032 - 2 * (OVERFLOW_MARK_PX + GAP);
    const capacity = Math.trunc((length + GAP) / (100 + GAP));
    assert.equal(l.capacity, capacity);
    assert.equal(l.slots.length, capacity);
    for (const s of l.slots) assert.equal(s.width, 100);
    assert.ok(l.marks, "overflow marks");
    const { before, after } = l.marks;
    assert.ok(inside(before, l.strip) && inside(after, l.strip), "marks in the strip");
    assert.ok(before.y + before.height <= l.slots[0].y, "before mark ahead of the first slot");
    const last = l.slots[l.slots.length - 1];
    assert.ok(after.y >= last.y + last.height, "after mark past the last slot");
  });

  for (const side of FOCUS_SIDES) {
    it(`${side}, overflowing: slots and marks in the strip, clear of each other`, () => {
      const l = computeFocusLayout({ ...BASE, side, iconOverhang: 30 }, 40);
      assert.ok(l.capacity < 40 && l.capacity >= 1);
      assert.ok(l.marks);
      const rects = [l.marks.before, ...l.slots, l.marks.after];
      for (const [i, r] of rects.entries()) {
        assert.ok(inside(r, l.strip), `rect ${i} in the strip ${JSON.stringify(r)}`);
        for (const [j, other] of rects.entries()) {
          if (j > i) assert.ok(!overlaps(r, other), `rects ${i} and ${j} overlap`);
        }
      }
    });
  }

  it("never shows fewer than one thumbnail", () => {
    const l = computeFocusLayout({ ...BASE, area: { ...AREA, height: 120 } }, 5);
    assert.equal(l.capacity, 1);
    assert.equal(l.slots.length, 1);
  });

  it("caps the strip at a third of the area across it", () => {
    const l = computeFocusLayout({ ...BASE, side: "top", thumbnailSize: 900 }, 1);
    assert.equal(l.strip.height, Math.trunc(1032 / 3));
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

  it("spaces the thumbnails the same whatever the gap, which only parts them from the window", () => {
    for (const side of ["right", "bottom"] as const)
      for (const count of [3, 40]) {
        const inputs = { ...BASE, side, iconOverhang: 30 };
        const reference = computeFocusLayout(inputs, count);
        for (const gap of [0, 8, 48]) {
          const l = computeFocusLayout({ ...inputs, gap }, count);
          const where = `${side}, ${count} thumbnails, gap ${gap}`;
          assert.deepEqual(l.strip, reference.strip, where);
          assert.deepEqual(l.slots, reference.slots, where);
          assert.equal(l.capacity, reference.capacity, where);
          assert.deepEqual(l.marks, reference.marks, where);
          const [a, b] = l.slots;
          assert.equal(
            side === "right" ? b.y - (a.y + a.height) - 30 : b.x - (a.x + a.width),
            THUMBNAIL_GAP_PX,
            where,
          );
          assert.equal(
            side === "right"
              ? l.strip.x - (l.centered.x + l.centered.width)
              : l.strip.y - (l.centered.y + l.centered.height),
            gap,
            where,
          );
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

describe("strip scrolling", () => {
  it("clampFirst keeps a full strip in view", () => {
    assert.equal(clampFirst(-3, 20, 7), 0);
    assert.equal(clampFirst(5, 20, 7), 5);
    assert.equal(clampFirst(18, 20, 7), 13);
    assert.equal(clampFirst(4, 5, 7), 0, "everything fits");
  });

  it("revealFirst scrolls as little as possible", () => {
    assert.equal(revealFirst(0, 3, 20, 7), 0, "already shown");
    assert.equal(revealFirst(0, 7, 20, 7), 1, "one past the end");
    assert.equal(revealFirst(0, 19, 20, 7), 13, "the last");
    assert.equal(revealFirst(10, 4, 20, 7), 4, "before the first");
  });
});
