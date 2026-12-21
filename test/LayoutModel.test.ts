// SPDX-License-Identifier: GPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { originIn } from "../src/model/FloatingState.js";
import { LayoutModel } from "../src/model/LayoutModel.js";
import { fakeWindow, leaf, shape, split, windows } from "./helpers.js";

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

describe("LayoutModel.insertAt", () => {
  const workArea = { x: 0, y: 0, width: 1920, height: 1080 };

  it("splits the tile the frame sits over, on the side it sits on", () => {
    // Titled: the split it picks is logged.
    const [a, b, c] = ["a", "b", "c"].map((name) => fakeWindow(name, { get_title: () => name }));
    const model = new LayoutModel();
    model.setTree(0, 0, split("vertical", 0.5, leaf(a), leaf(b)));
    // Over the top of b's tile.
    model.insertAt(0, 0, c, { x: 1200, y: 0, width: 400, height: 200 }, workArea);
    assert.equal(shape(model.treeFor(0, 0)), "V(a, H(c, b))");
  });

  it("puts a window alone on an empty screen", () => {
    const [a] = windows("a");
    const model = new LayoutModel();
    model.insertAt(0, 1, a, { x: 0, y: 0, width: 100, height: 100 }, workArea);
    assert.equal(shape(model.treeFor(0, 1)), "a");
  });
});

describe("LayoutModel.restoreOrigin", () => {
  it("puts a window back beside the root it was split from, as the new root", () => {
    const [a, b] = windows("a", "b");
    const model = new LayoutModel();
    model.setTree(0, 0, split("vertical", 0.3, leaf(a), leaf(b)));
    const origin = originIn(model.treeFor(0, 0)!, a);
    assert.ok(origin);
    model.removeWindow(a);
    assert.equal(model.restoreOrigin(0, 0, a, origin), true);
    assert.equal(shape(model.treeFor(0, 0)), "V@0.3(a, b)");
  });

  it("changes nothing on a screen without what it went back beside", () => {
    const [a, b, c] = windows("a", "b", "c");
    const model = new LayoutModel();
    const origin = originIn(split("vertical", 0.5, leaf(a), leaf(b)), a);
    assert.ok(origin);
    model.setTree(0, 1, leaf(c));
    assert.equal(model.restoreOrigin(0, 1, a, origin), false);
    assert.equal(shape(model.treeFor(0, 1)), "c");
  });
});
