// SPDX-License-Identifier: GPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { SplitNode } from "../src/model/LayoutTree.js";
import {
  clampRatio,
  constrainRatio,
  containFrame,
  leafGapFor,
  type MinFrameSize,
  ratioBounds,
  subtreeMinSpan,
} from "../src/model/MinSize.js";
import type { MetaWindow } from "../src/model/types.js";
import { fakeWindow, type FakeWindow, leaf, split } from "./helpers.js";

// Minimum frame sizes by window name; unlisted windows have none.
function minSizes(table: Record<string, { width?: number; height?: number }>): MinFrameSize {
  return (window: MetaWindow) => {
    const entry = table[(window as FakeWindow).name] ?? {};
    return { width: entry.width ?? 0, height: entry.height ?? 0 };
  };
}

const [w1, w2, w3, w4] = ["w1", "w2", "w3", "w4"].map((n) => fakeWindow(n));

describe("leafGapFor", () => {
  it("is twice the larger of ceil(gapInner / 2) and gapOuter", () => {
    assert.equal(leafGapFor(0, 0), 0);
    assert.equal(leafGapFor(9, 0), 10);
    assert.equal(leafGapFor(10, 0), 10);
    assert.equal(leafGapFor(9, 8), 16);
    assert.equal(leafGapFor(-4, -4), 0);
  });
});

describe("subtreeMinSpan", () => {
  it("is 0 for a leaf without a minimum on that axis, even with gaps", () => {
    const sizes = minSizes({ w1: { height: 300 } });
    assert.equal(subtreeMinSpan(leaf(w1), "vertical", sizes, 16), 0);
    assert.equal(subtreeMinSpan(leaf(w1), "horizontal", sizes, 16), 316);
  });

  it("takes the larger child across a split that stacks its children", () => {
    const sizes = minSizes({ w1: { width: 500 }, w2: { width: 360 } });
    const stacked = split("horizontal", 0.5, leaf(w1), leaf(w2));
    assert.equal(subtreeMinSpan(stacked, "vertical", sizes, 0), 500);
  });

  it("divides each child's minimum by its share along the split's own axis", () => {
    const sizes = minSizes({ w1: { width: 300 }, w2: { width: 300 } });
    // At 0.25 the first child's 300px must fit in a quarter: span >= 1200.
    const node = split("vertical", 0.25, leaf(w1), leaf(w2));
    assert.equal(subtreeMinSpan(node, "vertical", sizes, 0), 1200);
  });

  it("lays a movable same-axis split's sides end to end instead of using its share", () => {
    const sizes = minSizes({ w1: { width: 300 }, w2: { width: 300 } });
    const node = split("vertical", 0.25, leaf(w1), leaf(w2));
    assert.equal(subtreeMinSpan(node, "vertical", sizes, 0, new Set([node])), 600);
    // Across the axis a movable split still takes the larger child.
    assert.equal(subtreeMinSpan(node, "horizontal", sizes, 0, new Set([node])), 0);
  });

  it("is infinite when a constrained child has no share at all", () => {
    const sizes = minSizes({ w1: { width: 100 } });
    assert.equal(subtreeMinSpan(split("vertical", 0, leaf(w1), leaf(w2)), "vertical", sizes, 0), Infinity);
  });
});

describe("ratioBounds", () => {
  it("returns the full range for a degenerate span", () => {
    const s = split("vertical", 0.5, leaf(w1), leaf(w2));
    assert.deepEqual(ratioBounds(s, 0, minSizes({}), 0, 0), { lo: 0, hi: 1 });
  });

  it("bounds a plain split by each side's minimum plus gaps", () => {
    const sizes = minSizes({ w1: { width: 360 }, w2: { width: 500 } });
    const s = split("vertical", 0.5, leaf(w1), leaf(w2));
    const { lo, hi } = ratioBounds(s, 1920, sizes, 8, 8);
    assert.equal(lo, (360 + 16) / 1920);
    assert.equal(hi, 1 - (500 + 16) / 1920);
  });

  it("protects w4 in dwindle's w1 | (w2 / (w3 | w4)) by its share, not the sum", () => {
    // w4 sits in the right half of a nested vertical split at 0.5, so the
    // root's second side needs 2 * 500 = 1000px, not 500. Summing the
    // minimums would let w1 grow until w4 was squeezed to 250px.
    const sizes = minSizes({ w4: { width: 500 } });
    const root = split(
      "vertical",
      0.5,
      leaf(w1),
      split("horizontal", 0.5, leaf(w2), split("vertical", 0.5, leaf(w3), leaf(w4))),
    );
    const { lo, hi } = ratioBounds(root, 1920, sizes, 0, 0);
    assert.equal(lo, 0);
    assert.equal(hi, 1 - 1000 / 1920);
    // At hi, w4 gets exactly its minimum.
    const w4Span = 1920 * (1 - hi) * 0.5;
    assert.ok(Math.abs(w4Span - 500) < 1e-9, `w4 gets ${w4Span}px`);
  });

  it("reports lo > hi when the minimums cannot both fit", () => {
    const sizes = minSizes({ w1: { width: 1200 }, w2: { width: 1000 } });
    const s: SplitNode = split("vertical", 0.5, leaf(w1), leaf(w2));
    const { lo, hi } = ratioBounds(s, 1920, sizes, 0, 0);
    assert.ok(lo > hi, `lo ${lo} should exceed hi ${hi}`);
  });
});

describe("constrainRatio", () => {
  const bounds = { lo: 0.2, hi: 0.7 };

  it("passes a move that stays inside the bounds", () => {
    assert.equal(constrainRatio(0.5, 0.6, bounds), 0.6);
    assert.equal(constrainRatio(0.5, 0.4, bounds), 0.4);
  });

  it("stops a move at the bound it crosses", () => {
    assert.equal(constrainRatio(0.5, 0.9, bounds), 0.7);
    assert.equal(constrainRatio(0.5, 0.1, bounds), 0.2);
  });

  it("lets a split already out of bounds move back toward them, never further out", () => {
    // Opened into a tile too small for it, at 0.8 > hi.
    assert.equal(constrainRatio(0.8, 0.75, bounds), 0.75);
    assert.equal(constrainRatio(0.8, 0.85, bounds), 0.8);
    assert.equal(constrainRatio(0.1, 0.15, bounds), 0.15);
    assert.equal(constrainRatio(0.1, 0.05, bounds), 0.1);
  });

  it("returns current when nothing moves", () => {
    assert.equal(constrainRatio(0.5, 0.5, bounds), 0.5);
  });
});

describe("clampRatio", () => {
  it("moves a ratio outside its bounds to the nearest one, whichever way", () => {
    assert.equal(clampRatio(0.2, { lo: 0.4, hi: 0.8 }), 0.4);
    assert.equal(clampRatio(0.85, { lo: 0.2, hi: 0.6 }), 0.6);
    assert.equal(clampRatio(0.5, { lo: 0.2, hi: 0.6 }), 0.5);
  });

  it("stays within the resize paths' 0.1..0.9 when the bounds allow it", () => {
    assert.equal(clampRatio(0.05, { lo: 0, hi: 1 }), 0.1);
    assert.equal(clampRatio(0.97, { lo: 0.5, hi: 1 }), 0.9);
  });

  it("goes outside 0.1..0.9 only when the bounds leave no room inside it", () => {
    assert.equal(clampRatio(0.5, { lo: 0.92, hi: 0.95 }), 0.92);
  });

  it("leaves the ratio alone when no ratio fits", () => {
    assert.equal(clampRatio(0.3, { lo: 0.7, hi: 0.4 }), 0.3);
  });
});

describe("containFrame", () => {
  // Monitor 0 of the sandbox: 1920 wide, the top bar's 32px off the top,
  // with the default 8px outer gap taken off.
  const area = { x: 8, y: 40, width: 1904, height: 1032 };

  it("leaves a frame whose minimum fits where it is unchanged", () => {
    const frame = { x: 964, y: 40, width: 948, height: 1032 };
    assert.equal(containFrame(frame, { width: 900, height: 0 }, area), frame);
    assert.equal(containFrame(frame, { width: 0, height: 0 }, area), frame);
  });

  it("shifts a right-hand tile back by its minimum's excess", () => {
    // The repro: a 1200px minimum in the right half would reach x=2164.
    const frame = { x: 964, y: 40, width: 948, height: 1032 };
    assert.deepEqual(containFrame(frame, { width: 1200, height: 0 }, area), {
      x: 712,
      y: 40,
      width: 948,
      height: 1032,
    });
  });

  it("shifts a bottom tile up by its minimum's excess", () => {
    const frame = { x: 8, y: 560, width: 1904, height: 512 };
    assert.deepEqual(containFrame(frame, { width: 0, height: 700 }, area), {
      x: 8,
      y: 372,
      width: 1904,
      height: 512,
    });
  });

  it("leaves a left-hand tile alone: it grows over its neighbour, inside the area", () => {
    const frame = { x: 8, y: 40, width: 948, height: 1032 };
    assert.equal(containFrame(frame, { width: 1200, height: 0 }, area), frame);
  });

  it("pins a minimum larger than the area to its near edge", () => {
    const frame = { x: 964, y: 560, width: 948, height: 512 };
    assert.deepEqual(containFrame(frame, { width: 2400, height: 1200 }, area), {
      x: 8,
      y: 40,
      width: 948,
      height: 512,
    });
  });

  it("keeps the frame's other fields", () => {
    const frame = { window: w1, x: 964, y: 40, width: 948, height: 1032 };
    const contained = containFrame(frame, { width: 1200, height: 0 }, area);
    assert.equal(contained.window, w1);
    assert.equal(contained.x, 712);
  });
});
