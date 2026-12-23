// SPDX-License-Identifier: GPL-3.0-or-later

import assert from "node:assert/strict";
import { test } from "node:test";

import { dropOnTile } from "../src/model/Drop.js";
import { fakeWindow } from "./helpers.js";

const area = { x: 0, y: 0, width: 1000, height: 800 };
const hit = { ...area, window: fakeWindow("target") };

test("drop zones choose swap or stack at the center", () => {
  assert.equal(dropOnTile(hit, 500, 400, false, [hit], area, 0, 0, 1).kind, "swap");
  assert.equal(dropOnTile(hit, 500, 400, true, [hit], area, 0, 0, 1).kind, "stack");
});

test("drop zones insert at the edge even with Ctrl", () => {
  assert.deepEqual(dropOnTile(hit, 500, 750, true, [hit], area, 0, 0, 1), {
    kind: "split-insert",
    axis: "horizontal",
    place: "after",
    targetMon: 1,
    target: hit.window,
    previewRect: { x: 0, y: 400, width: 1000, height: 400 },
  });
});
