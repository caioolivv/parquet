// SPDX-License-Identifier: GPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { originIn } from "../src/model/FloatingState.js";
import { LayoutModel } from "../src/model/LayoutModel.js";
import { extractWindows, type LeafNode, type TreeNode } from "../src/model/LayoutTree.js";
import type { FitEnv } from "../src/model/Refit.js";
import { fakeWindow, leaf, nameOf, seedTree, shape, split, windows, type FakeWindow } from "./helpers.js";

describe("LayoutModel.placeAlone", () => {
  it("moves a window out of its tile, alone onto another screen", () => {
    const [a, b] = windows("a", "b");
    const model = new LayoutModel();
    seedTree(model, 0, 0, split("vertical", 0.5, leaf(a), leaf(b)));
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
    seedTree(model, 0, 0, split("vertical", 0.5, leaf(a), leaf(b)));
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
    seedTree(model, 0, 0, split("vertical", 0.3, leaf(a), leaf(b)));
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
    seedTree(model, 0, 1, leaf(c));
    assert.equal(model.restoreOrigin(0, 1, a, origin), false);
    assert.equal(shape(model.treeFor(0, 1)), "c");
  });
});

describe("LayoutModel.moveSplit", () => {
  it("moves the split to the ratio given, in the tree the model holds", () => {
    const [a, b] = windows("a", "b");
    const model = new LayoutModel();
    const root = split("vertical", 0.5, leaf(a), leaf(b));
    seedTree(model, 0, 0, root);
    model.moveSplit(root, 0.3);
    assert.equal(shape(model.treeFor(0, 0)), "V@0.3(a, b)");
  });
});

describe("LayoutModel.cycleStack", () => {
  it("shows the member that many places along, wrapping, and returns it", () => {
    const [a, b, c] = windows("a", "b", "c");
    const model = new LayoutModel();
    const stack: LeafNode = { ...leaf(a), stack: [a, b, c] };
    seedTree(model, 0, 0, stack);
    assert.equal(nameOf(model.cycleStack(stack, -1)), "c");
    assert.equal(nameOf(model.leafOf(a)?.window), "c");
  });

  it("changes nothing outside a stack", () => {
    const [a] = windows("a");
    const model = new LayoutModel();
    const alone = leaf(a);
    seedTree(model, 0, 0, alone);
    assert.equal(model.cycleStack(alone, 1), null);
    assert.equal(nameOf(alone.window), "a");
  });
});

describe("LayoutModel.showInStack", () => {
  it("shows a window hidden in a stack, in whichever tree it is", () => {
    const [a, b, c] = windows("a", "b", "c");
    const model = new LayoutModel();
    const stack: LeafNode = { ...leaf(b), stack: [b, c] };
    seedTree(model, 0, 0, leaf(a));
    seedTree(model, 1, 0, stack);
    assert.equal(model.showInStack(c), true);
    assert.equal(nameOf(stack.window), "c");
  });

  it("changes nothing for a window already shown or in no stack", () => {
    const [a, b, c] = windows("a", "b", "c");
    const model = new LayoutModel();
    seedTree(model, 0, 0, split("vertical", 0.5, leaf(a), { ...leaf(b), stack: [b, c] }));
    assert.equal(model.showInStack(a), false);
    assert.equal(model.showInStack(b), false);
    assert.equal(nameOf(model.leafOf(c)?.window), "b");
  });
});

describe("LayoutModel.fitInserted", () => {
  const workArea = { x: 0, y: 0, width: 1920, height: 1080 };

  it("moves the inserted window's split so its minimum size fits", () => {
    const [a, b] = windows("a", "b");
    const model = new LayoutModel();
    const root = split("vertical", 0.5, leaf(a), leaf(b));
    seedTree(model, 0, 0, root);
    const env: FitEnv = {
      minSize: (w) => ({ width: w === b ? 1200 : 0, height: 0 }),
      gapInner: 0,
      gapOuter: 0,
    };
    assert.equal(model.fitInserted(0, 0, root.second as LeafNode, workArea, env), "refit");
    assert.equal(shape(model.treeFor(0, 0)), "V@0.375(a, b)");
  });
});

describe("LayoutModel.rehome", () => {
  const workArea = { x: 0, y: 0, width: 1920, height: 1080 };
  const workAreaOf = (): typeof workArea => workArea;
  // Titled: the merge logs each group.
  const titled = (...names: string[]): FakeWindow[] =>
    names.map((name) => fakeWindow(name, { get_title: () => name }));

  it("moves the windows of a monitor that is gone to where Mutter put them", () => {
    const [a, b, c] = titled("a", "b", "c");
    const model = new LayoutModel();
    seedTree(model, 0, 0, leaf(a));
    seedTree(model, 0, 1, split("vertical", 0.5, leaf(b), leaf(c)));
    model.rehome(1, [a, b, c], () => ({ workspaceId: 0, monitorIndex: 0 }), workAreaOf);
    assert.deepEqual(model.keys(), [{ workspaceId: 0, monitorIndex: 0 }]);
    assert.deepEqual(extractWindows(model.treeFor(0, 0)).map(nameOf).sort(), ["a", "b", "c"]);
  });

  it("moves a window whose tree is not where it now is", () => {
    const [a, b, c] = titled("a", "b", "c");
    const model = new LayoutModel();
    seedTree(model, 0, 0, split("vertical", 0.5, leaf(a), leaf(b)));
    seedTree(model, 0, 1, leaf(c));
    const where = new Map([
      [a, 0],
      [b, 1],
      [c, 1],
    ]);
    model.rehome(
      2,
      [a, b, c],
      (w) => ({ workspaceId: 0, monitorIndex: where.get(w as FakeWindow) ?? 0 }),
      workAreaOf,
    );
    assert.equal(shape(model.treeFor(0, 0)), "a");
    // c's tree kept: only b, which drifted, joins it.
    assert.equal(shape(model.treeFor(0, 1)), "V(c, b)");
  });

  it("merges a gone monitor's windows in their tree's depth-first order", () => {
    const [b, c, d] = titled("b", "c", "d");
    const merged = (tree: TreeNode): string => {
      const model = new LayoutModel();
      seedTree(model, 0, 1, tree);
      model.rehome(1, [], () => ({ workspaceId: 0, monitorIndex: 0 }), workAreaOf);
      return shape(model.treeFor(0, 0));
    };
    assert.equal(
      merged(split("vertical", 0.5, leaf(b), split("horizontal", 0.5, leaf(c), leaf(d)))),
      "V(b, H(c, d))",
    );
    assert.equal(
      merged(split("vertical", 0.5, split("horizontal", 0.5, leaf(d), leaf(c)), leaf(b))),
      "V(d, H(c, b))",
    );
  });

  it("moves a stack whole, with the window it shows", () => {
    const [a, b, c] = titled("a", "b", "c");
    const model = new LayoutModel();
    seedTree(model, 0, 0, leaf(a));
    seedTree(model, 0, 1, { ...leaf(b), stack: [b, c] });
    model.rehome(1, [a, b, c], () => ({ workspaceId: 0, monitorIndex: 0 }), workAreaOf);
    const moved = model.leafOf(b);
    assert.deepEqual(moved?.stack?.map(nameOf), ["b", "c"]);
    assert.deepEqual(extractWindows(model.treeFor(0, 0)).map(nameOf).sort(), ["a", "b", "c"]);
  });
});
