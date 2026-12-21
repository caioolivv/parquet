// SPDX-License-Identifier: GPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { LayoutModel } from "../src/model/LayoutModel.js";
import { leaf, shape, split, windows } from "./helpers.js";

describe("LayoutModel.placeAlone", () => {
  it("moves a window out of its tile, alone onto another screen", () => {
    const [a, b] = windows("a", "b");
    const model = new LayoutModel();
    model.setTree(0, 0, split("vertical", 0.5, leaf(a), leaf(b)));
    model.placeAlone(b, 0, 1);
    assert.equal(shape(model.treeFor(0, 0)), "a");
    assert.equal(shape(model.treeFor(0, 1)), "b");
  });

  it("places a window that was in no tree", () => {
    const [a] = windows("a");
    const model = new LayoutModel();
    model.placeAlone(a, 2, 0);
    assert.equal(shape(model.treeFor(2, 0)), "a");
  });
});
