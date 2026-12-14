// SPDX-License-Identifier: GPL-3.0-or-later

import assert from "node:assert/strict";
import { test } from "node:test";

import { LayoutModes, nextMode, renumbering } from "../src/LayoutModes.js";

test("a mode's shortcut enters it from any mode and leaves it for tiling", () => {
  assert.equal(nextMode("tiling", "none"), "none");
  assert.equal(nextMode("focus", "none"), "none");
  assert.equal(nextMode("none", "none"), "tiling");
  assert.equal(nextMode("tiling", "focus"), "focus");
  assert.equal(nextMode("none", "focus"), "focus");
  assert.equal(nextMode("focus", "focus"), "tiling");
});

test("tiling is off per workspace and monitor, with one scatter each time", () => {
  const modes = new LayoutModes<string>();
  modes.turnTilingOff("a", 1);
  assert.equal(modes.isNoTiling("a", 1), true);
  assert.equal(modes.isNoTiling("a", 0), false);
  assert.equal(modes.isNoTiling("b", 1), false);
  assert.equal(modes.takePendingScatter("a", 1), true);
  assert.equal(modes.takePendingScatter("a", 1), false);
  modes.turnTilingOn("a", 1);
  assert.equal(modes.isNoTiling("a", 1), false);
  assert.equal(modes.takePendingScatter("a", 1), false);
});

test("prune forgets monitors that are gone", () => {
  const modes = new LayoutModes<string>();
  modes.turnTilingOff("a", 0);
  modes.turnTilingOff("a", 1);
  modes.turnTilingOff("b", 1);
  modes.prune(1);
  assert.deepEqual(modes.entries(), [{ workspace: "a", monitor: 0 }]);
});

test("renumbering follows each workspace to its new index", () => {
  const indexOf = renumbering(["a", "b", "c"], ["c", "a"]);
  assert.deepEqual([0, 1, 2, 3].map(indexOf), [1, null, 0, null]);
});

test("retain forgets workspaces that are gone", () => {
  const modes = new LayoutModes<string>();
  modes.turnTilingOff("a", 0);
  modes.turnTilingOff("b", 0);
  modes.retain(["b"]);
  assert.deepEqual(modes.entries(), [{ workspace: "b", monitor: 0 }]);
});
