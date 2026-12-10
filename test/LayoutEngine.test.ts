// SPDX-License-Identifier: GPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { applyGaps, LayoutEngine } from "../src/LayoutEngine.js";
import { flattenToFrames } from "../src/LayoutTree.js";
import type { WorkAreaRect } from "../src/types.js";
import { framesByName, leaf, split, windows } from "./helpers.js";

const WA: WorkAreaRect = { x: 0, y: 0, width: 1920, height: 1080 };

describe("applyGaps", () => {
  // a | (b / c) on 1920x1080: a = [0,0,960,1080], b = [960,0,960,540],
  // c = [960,540,960,540].
  const [a, b, c] = windows("a", "b", "c");
  const tree = split("vertical", 0.5, leaf(a), split("horizontal", 0.5, leaf(b), leaf(c)));
  const raw = flattenToFrames(tree, WA);

  it("returns the frames untouched when both gaps are 0", () => {
    assert.equal(applyGaps(raw, WA, 0, 0), raw);
  });

  it("splits an odd inner gap floor/ceil so every internal seam is exactly gapInner", () => {
    const gapped = framesByName(applyGaps(raw, WA, 9, 0));
    // Left/top of an inner edge take floor(9/2) = 4, right/bottom take 5.
    assert.deepEqual(gapped.a, [0, 0, 955, 1080]);
    assert.deepEqual(gapped.b, [964, 0, 956, 535]);
    assert.deepEqual(gapped.c, [964, 544, 956, 536]);
    // The vertical seam between a and b/c, and the horizontal one between b and c.
    assert.equal(gapped.b[0] - (gapped.a[0] + gapped.a[2]), 9);
    assert.equal(gapped.c[1] - (gapped.b[1] + gapped.b[3]), 9);
  });

  it("insets edges on the work area by gapOuter", () => {
    const gapped = framesByName(applyGaps(raw, WA, 0, 12));
    assert.deepEqual(gapped.a, [12, 12, 948, 1056]);
    assert.deepEqual(gapped.b, [960, 12, 948, 528]);
    assert.deepEqual(gapped.c, [960, 540, 948, 528]);
  });

  it("treats an edge within 1px of the work area as flush", () => {
    const [w] = windows("w");
    const frames = [{ window: w, x: 1, y: 0, width: 1918, height: 1081 }];
    assert.deepEqual(framesByName(applyGaps(frames, WA, 10, 6)).w, [7, 6, 1906, 1069]);
  });

  it("works on a work area that does not start at the origin", () => {
    const wa: WorkAreaRect = { x: 1920, y: 32, width: 1920, height: 1048 };
    const [p, q] = windows("p", "q");
    const frames = flattenToFrames(split("vertical", 0.5, leaf(p), leaf(q)), wa);
    const gapped = framesByName(applyGaps(frames, wa, 8, 4));
    assert.deepEqual(gapped.p, [1924, 36, 952, 1040]);
    assert.deepEqual(gapped.q, [2884, 36, 952, 1040]);
  });

  it("never produces a negative size", () => {
    const [w] = windows("w");
    const frames = [{ window: w, x: 500, y: 500, width: 4, height: 4 }];
    const [out] = applyGaps(frames, WA, 20, 0);
    assert.equal(out.width, 0);
    assert.equal(out.height, 0);
  });
});

describe("LayoutEngine.calculateFrames", () => {
  it("returns nothing for no windows", () => {
    assert.deepEqual(new LayoutEngine().calculateFrames([], WA), []);
  });

  it("gives a single window the whole work area", () => {
    const [a] = windows("a");
    assert.deepEqual(framesByName(new LayoutEngine().calculateFrames([a], WA)).a, [0, 0, 1920, 1080]);
  });

  it("splits 50/50 in pixels and alternates the axis with depth", () => {
    const ws = windows("a", "b", "c");
    const frames = framesByName(new LayoutEngine().calculateFrames(ws, WA));
    assert.deepEqual(frames, {
      a: [0, 0, 960, 1080],
      b: [960, 0, 960, 540],
      c: [960, 540, 960, 540],
    });
  });

  it("starts with a horizontal split on a portrait work area", () => {
    const [a, b] = windows("a", "b");
    const frames = framesByName(new LayoutEngine().calculateFrames([a, b], { x: 0, y: 0, width: 1080, height: 1920 }));
    assert.deepEqual(frames, { a: [0, 0, 1080, 960], b: [0, 960, 1080, 960] });
  });
});
