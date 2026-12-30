// SPDX-License-Identifier: GPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  centerAtMost,
  isSizeChange,
  nearer,
  sameRect,
  splitRect,
  truncRect,
  wholeRect,
  withinPixel,
} from "../src/model/Rect.js";

describe("Rect", () => {
  it("truncates fractional input and clamps negative sizes to 0", () => {
    assert.deepEqual(wholeRect({ x: 10.9, y: -3.2, width: -5, height: 99.99 }), {
      x: 10,
      y: -3,
      width: 0,
      height: 99,
    });
  });

  describe("centerAtMost", () => {
    const tile = { x: 100, y: 50, width: 955, height: 1080 };

    it("centers on each axis the maximum is smaller on, at whole pixels", () => {
      const both = centerAtMost(tile, { width: 400, height: 300 });
      assert.deepEqual(both, { x: 377, y: 440, width: 400, height: 300 });
      const wide = centerAtMost(tile, { width: 0, height: 301 });
      assert.deepEqual(wide, { x: 100, y: 439, width: 955, height: 301 });
      const tall = centerAtMost(tile, { width: 400, height: 5000 });
      assert.deepEqual(tall, { x: 377, y: 50, width: 400, height: 1080 });
    });

    it("leaves a rect within the maximum alone, its own result included", () => {
      assert.deepEqual(centerAtMost(tile, { width: 0, height: 0 }), tile);
      assert.deepEqual(centerAtMost(tile, { width: 955, height: 2000 }), tile);
      const max = { width: 400, height: 301 };
      const once = centerAtMost(tile, max);
      assert.deepEqual(centerAtMost(once, max), once);
    });
  });

  describe("splitRect", () => {
    it("gives the first side round(ratio * span) pixels, in pixel-aligned steps", () => {
      // The drag-resize contract: the split lands on the same pixel Mutter's
      // own resize does, so the dragged edge does not jitter.
      const rect = { x: 0, y: 0, width: 1920, height: 1080 };
      for (const ratio of [0.1, 0.25, 0.333, 0.5, 0.61803, 0.9]) {
        const [first, second] = splitRect(rect, "vertical", ratio);
        assert.equal(first.width, Math.round(ratio * 1920), `ratio ${ratio}`);
        assert.equal(first.width + second.width, 1920);
      }
    });

    it("leaves no gap or overlap between the halves on an odd span", () => {
      const rect = { x: 7, y: 11, width: 1001, height: 777 };
      for (const ratio of [0.3, 0.5, 0.7]) {
        const [a, b] = splitRect(rect, "vertical", ratio);
        assert.equal(a.x, 7);
        assert.equal(a.x + a.width, b.x, `vertical seam at ratio ${ratio}`);
        assert.equal(b.x + b.width, 7 + 1001);
        assert.equal(a.height, 777);
        assert.equal(b.height, 777);

        const [c, d] = splitRect(rect, "horizontal", ratio);
        assert.equal(c.y, 11);
        assert.equal(c.y + c.height, d.y, `horizontal seam at ratio ${ratio}`);
        assert.equal(d.y + d.height, 11 + 777);
        assert.equal(c.width, 1001);
      }
    });

    it("keeps at least one pixel on each side at the ratio extremes", () => {
      const rect = { x: 0, y: 0, width: 100, height: 100 };
      assert.deepEqual(
        splitRect(rect, "vertical", 0).map((r) => r.width),
        [1, 99],
      );
      assert.deepEqual(
        splitRect(rect, "vertical", 1).map((r) => r.width),
        [99, 1],
      );
    });

    it("does not split a zero-sized rect into negative pieces", () => {
      const [a, b] = splitRect({ x: 0, y: 0, width: 0, height: 50 }, "vertical", 0.5);
      assert.equal(a.width, 0);
      assert.equal(b.width, 0);
    });
  });
});

describe("truncRect", () => {
  it("drops the fractions and keeps at least a pixel each way", () => {
    assert.deepEqual(truncRect({ x: 10.9, y: -3.5, width: 0.4, height: 99.9 }), {
      x: 10,
      y: -3,
      width: 1,
      height: 99,
    });
  });
});

describe("sameRect", () => {
  it("is exact, and false against no rect", () => {
    const r = { x: 1, y: 2, width: 3, height: 4 };
    assert.equal(sameRect(r, { ...r }), true);
    assert.equal(sameRect(r, { ...r, height: 5 }), false);
    assert.equal(sameRect(null, r), false);
  });
});

describe("withinPixel", () => {
  const frame = { x: 100, y: 100, width: 800, height: 600 };
  it("allows one pixel each way, on every side", () => {
    assert.equal(withinPixel(frame, { x: 101, y: 99, width: 801, height: 599 }), true);
    assert.equal(withinPixel(frame, { ...frame, x: 102 }), false);
    assert.equal(withinPixel(frame, { ...frame, height: 598 }), false);
  });
  it("truncates only the frame asked for, not the one Mutter reports", () => {
    assert.equal(withinPixel(frame, { ...frame, width: 801.9 }), true);
    assert.equal(withinPixel(frame, { ...frame, width: 802.5 }), false);
  });
});

describe("isSizeChange", () => {
  it("needs more than eight pixels on one axis", () => {
    assert.equal(isSizeChange({ width: 800, height: 600 }, { width: 808, height: 592 }), false);
    assert.equal(isSizeChange({ width: 800, height: 600 }, { width: 809, height: 600 }), true);
    assert.equal(isSizeChange({ width: 800, height: 600 }, { width: 800, height: 591 }), true);
  });
});

describe("nearer", () => {
  const narrow = { x: 1348, y: 40, width: 564, height: 1032 };
  const wide = { x: 8, y: 40, width: 1332, height: 1032 };

  it("goes by the side furthest off, a client's rounding aside", () => {
    assert.equal(nearer(narrow, narrow, wide), true);
    assert.equal(nearer({ ...narrow, width: 550 }, narrow, wide), true);
    assert.equal(nearer(wide, narrow, wide), false);
  });

  it("is false between two as near, such as the same tile asked for again", () => {
    assert.equal(nearer(wide, wide, wide), false);
  });
});
