// SPDX-License-Identifier: GPL-3.0-or-later

import assert from "node:assert/strict";
import { test } from "node:test";

import { freeSlot, scatterRects } from "../src/model/Scatter.js";

const area = { x: 1920, y: 32, width: 1920, height: 1048 };
const size = { width: 600, height: 400 };

test("the first window is centered and keeps its size", () => {
  const [first] = scatterRects(area, [size, size]);
  assert.deepEqual(first, { x: 1920 + 660, y: 32 + 324, ...size });
});

test("the others sit on both sides of it, each in a place of its own", () => {
  const rects = scatterRects(
    area,
    Array.from({ length: 6 }, () => size),
  );
  const [first, second, third] = rects;
  assert.ok(second.x < first.x && second.y < first.y);
  assert.ok(third.x > first.x && third.y > first.y);
  assert.equal(new Set(rects.map((r) => `${r.x},${r.y}`)).size, 6);
});

test("every window stays within the area, an oversized one cut to it", () => {
  const sizes = [
    { width: 4000, height: 3000 },
    ...Array.from({ length: 30 }, () => ({ width: 1800, height: 1000 })),
  ];
  for (const r of scatterRects(area, sizes)) {
    assert.ok(r.x >= area.x && r.y >= area.y);
    assert.ok(r.x + r.width <= area.x + area.width && r.y + r.height <= area.y + area.height);
  }
});

test("a free slot is the first, from the center out, that no other window sits at", () => {
  const slots = scatterRects(area, [size, size, size]);
  assert.deepEqual(freeSlot(area, size, []), slots[0]);
  assert.deepEqual(freeSlot(area, size, [slots[0]]), slots[1]);
  assert.deepEqual(freeSlot(area, size, [slots[1], slots[0]]), slots[2]);
  assert.deepEqual(freeSlot(area, size, [slots[1]]), slots[0], "the center is free again");
});

test("a window of another size holds the slot that size would be put in", () => {
  const slots = scatterRects(area, [size, size]);
  const [big] = scatterRects(area, [{ width: 900, height: 600 }]);
  assert.deepEqual(freeSlot(area, size, [big]), slots[1]);
  assert.deepEqual(freeSlot(area, size, [{ ...slots[0], x: slots[0].x + 40 }]), slots[0], "moved");
  assert.deepEqual(freeSlot(area, size, [area, slots[0]]), slots[1], "one as large as the area");
});
