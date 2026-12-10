// SPDX-License-Identifier: GPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { Coordinate } from "../src/Coordinate.js";

describe("Coordinate", () => {
  it("truncates fractional input and clamps negative sizes to 0", () => {
    const c = new Coordinate(10.9, -3.2, -5, 99.99);
    assert.deepEqual(c.toRect(), { x: 10, y: -3, width: 0, height: 99 });
  });

  describe("splitByRatio", () => {
    it("gives the first side round(ratio * span) pixels, in pixel-aligned steps", () => {
      // The drag-resize contract: the split lands on the same pixel Mutter's
      // own resize does, so the dragged edge does not jitter (PR-14).
      const rect = new Coordinate(0, 0, 1920, 1080);
      for (const ratio of [0.1, 0.25, 0.333, 0.5, 0.61803, 0.9]) {
        const [first, second] = rect.splitByRatio("vertical", ratio);
        assert.equal(first.width, Math.round(ratio * 1920), `ratio ${ratio}`);
        assert.equal(first.width + second.width, 1920);
      }
    });

    it("leaves no gap or overlap between the halves on an odd span", () => {
      const rect = new Coordinate(7, 11, 1001, 777);
      for (const ratio of [0.3, 0.5, 0.7]) {
        const [a, b] = rect.splitByRatio("vertical", ratio);
        assert.equal(a.x, 7);
        assert.equal(a.x + a.width, b.x, `vertical seam at ratio ${ratio}`);
        assert.equal(b.x + b.width, 7 + 1001);
        assert.equal(a.height, 777);
        assert.equal(b.height, 777);

        const [c, d] = rect.splitByRatio("horizontal", ratio);
        assert.equal(c.y, 11);
        assert.equal(c.y + c.height, d.y, `horizontal seam at ratio ${ratio}`);
        assert.equal(d.y + d.height, 11 + 777);
        assert.equal(c.width, 1001);
      }
    });

    it("keeps at least one pixel on each side at the ratio extremes", () => {
      const rect = new Coordinate(0, 0, 100, 100);
      assert.deepEqual(rect.splitByRatio("vertical", 0).map((r) => r.width), [1, 99]);
      assert.deepEqual(rect.splitByRatio("vertical", 1).map((r) => r.width), [99, 1]);
    });

    it("does not split a zero-sized rect into negative pieces", () => {
      const [a, b] = new Coordinate(0, 0, 0, 50).splitByRatio("vertical", 0.5);
      assert.equal(a.width, 0);
      assert.equal(b.width, 0);
    });
  });

  describe("splitByCounts", () => {
    it("floors the first side, so the second gets the odd pixel", () => {
      const [a, b] = new Coordinate(0, 0, 1921, 10).splitByCounts("vertical", 1, 2);
      assert.equal(a.width, 960);
      assert.equal(b.width, 961);
    });
  });
});
