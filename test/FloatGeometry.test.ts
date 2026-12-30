// SPDX-License-Identifier: GPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  type CenteredFrame,
  computeFloatFrame,
  coversMostOfWorkArea,
  floatEntry,
  floatSized,
  floatSizeLimit,
  floatStep,
  isStillAtPlacement,
  nearestByCenter,
  windowUnderCenter,
} from "../src/model/FloatGeometry.js";
import type { WorkAreaRect } from "../src/model/types.js";
import { fakeWindow } from "./helpers.js";

const WA: WorkAreaRect = { x: 0, y: 32, width: 1920, height: 1048 };

const NO_MIN = { width: 0, height: 0 };

describe("computeFloatFrame", () => {
  it("keeps a usable natural size, centered on the work area", () => {
    const result = computeFloatFrame({
      workArea: WA,
      natural: { x: 5, y: 5, width: 800, height: 600 },
      fraction: 0.6,
      min: NO_MIN,
    });
    assert.equal(result.source, "natural");
    assert.deepEqual(result.rect, { x: 560, y: 256, width: 800, height: 600 });
  });

  it("centers the window at its minimum when that is bigger", () => {
    const { rect } = computeFloatFrame({
      workArea: WA,
      natural: null,
      fraction: 0.4,
      min: { width: 0, height: 600 },
    });
    assert.deepEqual(rect, { x: 576, y: 256, width: 768, height: 600 });
  });

  it("starts at the work area's corner when the minimum does not fit in it", () => {
    const { rect } = computeFloatFrame({
      workArea: WA,
      natural: null,
      fraction: 0.4,
      min: { width: 2000, height: 1200 },
    });
    assert.deepEqual(rect, { x: 0, y: 32, width: 2000, height: 1200 });
  });

  it("falls back to the fraction without a capture", () => {
    const result = computeFloatFrame({ workArea: WA, natural: null, fraction: 0.5, min: NO_MIN });
    assert.equal(result.source, "fraction");
    assert.deepEqual(result.rect, { x: 480, y: 294, width: 960, height: 524 });
  });

  it("rejects a natural size under 200px on either axis", () => {
    const result = computeFloatFrame({
      workArea: WA,
      natural: { x: 0, y: 0, width: 800, height: 150 },
      fraction: 0.5,
      min: NO_MIN,
    });
    assert.equal(result.source, "fraction");
  });

  it("rejects a natural size covering 90% of either axis (a maximized capture)", () => {
    for (const natural of [
      { x: 0, y: 0, width: 1728, height: 500 },
      { x: 0, y: 0, width: 500, height: 944 },
    ]) {
      const result = computeFloatFrame({ workArea: WA, natural, fraction: 0.5, min: NO_MIN });
      assert.equal(result.source, "fraction", JSON.stringify(natural));
    }
  });

  it("centers on a second monitor's work area", () => {
    const wa: WorkAreaRect = { x: 1920, y: 0, width: 1920, height: 1080 };
    const result = computeFloatFrame({ workArea: wa, natural: null, fraction: 0.5, min: NO_MIN });
    assert.deepEqual(result.rect, { x: 2400, y: 270, width: 960, height: 540 });
  });

  it("raises a tiny fraction to the 200px floor", () => {
    const result = computeFloatFrame({ workArea: WA, natural: null, fraction: 0.01, min: NO_MIN });
    assert.equal(result.rect.width, 200);
    assert.equal(result.rect.height, 200);
  });

  it("lets a degenerate work area win over the floor rather than overflow it", () => {
    const tiny: WorkAreaRect = { x: 10, y: 10, width: 150, height: 120 };
    const result = computeFloatFrame({ workArea: tiny, natural: null, fraction: 0.5, min: NO_MIN });
    assert.deepEqual(result.rect, { x: 10, y: 10, width: 150, height: 120 });
  });
});

describe("isStillAtPlacement", () => {
  const placed = { x: 100, y: 100, width: 800, height: 600 };

  it("tolerates 2px of drift in position", () => {
    assert.equal(isStillAtPlacement(placed, { x: 102, y: 98, width: 800, height: 600 }), true);
    assert.equal(isStillAtPlacement(placed, { x: 103, y: 100, width: 800, height: 600 }), false);
  });

  it("ignores size changes, which clients make on their own", () => {
    assert.equal(isStillAtPlacement(placed, { x: 100, y: 100, width: 793, height: 588 }), true);
  });
});

describe("coversMostOfWorkArea", () => {
  it("needs 90% on both axes", () => {
    assert.equal(coversMostOfWorkArea({ x: 0, y: 0, width: 1728, height: 944 }, WA), true);
    assert.equal(coversMostOfWorkArea({ x: 0, y: 0, width: 1728, height: 900 }, WA), false);
    assert.equal(coversMostOfWorkArea({ x: 0, y: 0, width: 1700, height: 1048 }, WA), false);
  });
});

describe("floatStep", () => {
  const frame = { x: 640, y: 356, width: 640, height: 400 };

  it("moves 5% of the work area's width or height, keeping the size", () => {
    assert.deepEqual(floatStep(frame, WA, "left"), { ...frame, x: 544 });
    assert.deepEqual(floatStep(frame, WA, "right"), { ...frame, x: 736 });
    assert.deepEqual(floatStep(frame, WA, "up"), { ...frame, y: 304 });
    assert.deepEqual(floatStep(frame, WA, "down"), { ...frame, y: 408 });
  });

  it("stops at the edge", () => {
    assert.deepEqual(floatStep({ ...frame, x: 1270 }, WA, "right"), { ...frame, x: 1280 });
    assert.deepEqual(floatStep({ ...frame, y: 40 }, WA, "up"), { ...frame, y: 32 });
  });

  it("is null at the edge or past it", () => {
    assert.equal(floatStep({ ...frame, x: 1280 }, WA, "right"), null);
    assert.equal(floatStep({ ...frame, x: -5 }, WA, "left"), null);
    assert.equal(floatStep({ ...frame, y: 680 }, WA, "down"), null);
    assert.equal(floatStep({ ...frame, width: 3000 }, WA, "right"), null);
  });
});

describe("floatEntry", () => {
  const frame = { x: 1280, y: 600, width: 640, height: 400 };
  const next = { x: 1920, y: 0, width: 1280, height: 720 };

  it("comes in by the near edge, the other coordinate kept inside", () => {
    assert.deepEqual(floatEntry(frame, next, "right"), { ...frame, x: 1920, y: 320 });
    assert.deepEqual(floatEntry(frame, next, "left"), { ...frame, x: 2560, y: 320 });
    assert.deepEqual(floatEntry(frame, next, "down"), { ...frame, x: 1920, y: 0 });
    assert.deepEqual(floatEntry(frame, next, "up"), { ...frame, x: 1920, y: 320 });
  });

  it("keeps the top left corner of a window that does not fit", () => {
    const large = { ...frame, width: 1600, height: 900 };
    assert.deepEqual(floatEntry(large, next, "left"), { ...large, x: 1920, y: 0 });
  });
});

describe("nearestByCenter", () => {
  const [left, right, low] = ["left", "right", "low"].map((name) => fakeWindow(name));
  const frames = [
    { window: left, x: 0, y: 0, width: 960, height: 1000 },
    { window: right, x: 960, y: 0, width: 960, height: 500 },
    { window: low, x: 960, y: 500, width: 960, height: 500 },
  ];
  // Over all three, its center at (900, 500).
  const from = { x: 100, y: 100, width: 1600, height: 800 };

  it("goes by centers, the nearest along the axis then across it", () => {
    assert.equal(nearestByCenter(from, frames, "left"), left);
    assert.equal(nearestByCenter(from, frames, "up"), right);
    assert.equal(nearestByCenter(from, frames, "down"), low);
    assert.equal(nearestByCenter({ ...from, y: 0 }, frames, "right"), right);
  });

  it("finds nothing when no center lies that way", () => {
    assert.equal(nearestByCenter(from, frames.slice(0, 1), "right"), null);
  });

  // 641px wide, centered on 1920px: its center is at 959.5.
  it("takes centers half a pixel apart as level", () => {
    const odd = { x: 639, y: 300, width: 641, height: 401 };
    const wide = [{ window: left, x: 0, y: 0, width: 1920, height: 1000 }];
    for (const direction of ["left", "right", "up", "down"] as const) {
      assert.equal(nearestByCenter(odd, wide, direction), null, direction);
    }
  });

  it("finds the window under the center", () => {
    assert.equal(windowUnderCenter(from, frames), left);
    assert.equal(windowUnderCenter({ ...from, x: 200 }, frames), low);
    assert.equal(windowUnderCenter({ ...from, x: 2000 }, frames), null);
  });
});

describe("resizing a float", () => {
  const frame = { x: 640, y: 356, width: 640, height: 400 };
  const from = { frame, center: { x: 960, y: 556 } };
  const free = { min: { width: 0, height: 0 }, max: { width: 0, height: 0 } };

  it("grows and shrinks one side around the center", () => {
    assert.deepEqual(floatSized(from, WA, "width", 736).frame, { ...frame, x: 592, width: 736 });
    assert.deepEqual(floatSized(from, WA, "height", 348).frame, { ...frame, y: 382, height: 348 });
  });

  it("returns to the same frame through odd sizes, any number of times", () => {
    let at: CenteredFrame = from;
    for (let i = 0; i < 9; i++) {
      for (const width of [693, 747, 801, 747, 693, 640]) at = floatSized(at, WA, "width", width);
    }
    assert.deepEqual(at, from);
  });

  it("pushes it back inside at an edge, and goes on from there", () => {
    const right = { frame: { ...frame, x: 1270 }, center: { x: 1590, y: 556 } };
    const pushed = floatSized(right, WA, "width", 736);
    assert.deepEqual(pushed, { frame: { ...frame, x: 1184, width: 736 }, center: { x: 1552, y: 556 } });
    assert.deepEqual(floatSized(pushed, WA, "width", 640).frame.x, 1232);
    const top = { frame: { ...frame, y: 32 }, center: { x: 960, y: 232 } };
    assert.equal(floatSized(top, WA, "height", 452).frame.y, 32);
  });

  it("is limited by the client's sizes and the work area", () => {
    const limits = { min: { width: 300, height: 100 }, max: { width: 800, height: 0 } };
    assert.equal(floatSizeLimit(frame, WA, limits, "width", 1), 800);
    assert.equal(floatSizeLimit(frame, WA, limits, "width", -1), 300);
    assert.equal(floatSizeLimit(frame, WA, limits, "height", 1), WA.height);
    assert.equal(floatSizeLimit(frame, WA, limits, "height", -1), 100);
    assert.equal(floatSizeLimit(frame, WA, free, "width", -1), 200, "no minimum declared");
  });

  it("never shrinks a window past the limit to grow it, nor the reverse", () => {
    assert.equal(floatSizeLimit({ ...frame, width: 2500 }, WA, free, "width", 1), 2500);
    assert.equal(floatSizeLimit({ ...frame, width: 150 }, WA, free, "width", -1), 150);
  });
});
