// SPDX-License-Identifier: GPL-3.0-or-later

import assert from "node:assert/strict";
import { test } from "node:test";

import { LayoutModes, nextMode, renumbering } from "../src/model/LayoutModes.js";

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

test("focus can be wanted per workspace and monitor until it is entered", () => {
  const modes = new LayoutModes<string>();
  assert.equal(modes.hasFocusWanted(), false);
  modes.setFocusWanted("a", 1, true);
  assert.equal(modes.wantsFocus("a", 1), true);
  assert.equal(modes.wantsFocus("a", 0), false);
  modes.prune(1);
  assert.equal(modes.wantsFocus("a", 1), false);
  modes.setFocusWanted("a", 0, true);
  modes.retain(["b"]);
  assert.equal(modes.hasFocusWanted(), false);
  modes.setFocusWanted("b", 0, true);
  modes.setFocusWanted("b", 0, false);
  assert.equal(modes.hasFocusWanted(), false);
});

test("a snapshot comes back on the workspaces still there, with what is left to scatter", () => {
  const modes = new LayoutModes<string>();
  modes.turnTilingOff("a", 0);
  modes.turnTilingOff("b", 1);
  modes.takePendingScatter("b", 1);
  modes.turnTilingOff("c", 0);
  modes.setFocusWanted("a", 1, true);
  const indexOf = (w: string): number | null => ["a", "b", "c"].indexOf(w);
  const saved = modes.snapshot(indexOf);

  // Workspace "c" (index 2) is gone by the restore.
  const restored = new LayoutModes<string>();
  restored.turnTilingOff("x", 0);
  restored.restore(saved, (index) => ["a", "b"][index] ?? null);
  assert.deepEqual(restored.entries(), [
    { workspace: "a", monitor: 0 },
    { workspace: "b", monitor: 1 },
  ]);
  assert.equal(restored.takePendingScatter("a", 0), true, "a's windows are still to be scattered");
  assert.equal(restored.takePendingScatter("b", 1), false, "b's were scattered already");
  assert.equal(restored.wantsFocus("a", 1), true);
});
