// SPDX-License-Identifier: GPL-3.0-or-later

import assert from "node:assert/strict";
import { test } from "node:test";

import { animationsSince, FrameMeter, recordAnimation } from "../src/model/Stats.js";

test("FrameMeter: first frame, count, longest gap and length", () => {
  const meter = new FrameMeter(1_000_000);
  for (const us of [1_020_000, 1_036_700, 1_103_400, 1_120_000]) meter.tick(us);
  assert.deepEqual(meter.summary(1_250_000), { firstFrameMs: 20, frames: 4, longestGapMs: 66.7, ranMs: 250 });
});

test("FrameMeter: an ease stopped before its first frame", () => {
  assert.deepEqual(new FrameMeter(0).summary(5_000), {
    firstFrameMs: null,
    frames: 0,
    longestGapMs: 0,
    ranMs: 5,
  });
});

test("animation records are read from a mark, and only the last ones are kept", () => {
  const push = (): number =>
    recordAnimation({
      kind: "hold",
      window: "w",
      monitor: 0,
      waitMs: 1,
      trigger: "cap",
      snapshotUs: null,
      frames: null,
    }).seq;
  const mark = push();
  const next = push();
  assert.deepEqual(
    animationsSince(mark).map((r) => r.seq),
    [next],
  );
  for (let i = 0; i < 600; i++) push();
  assert.equal(animationsSince(0).length, 500);
});
