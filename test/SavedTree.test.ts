// SPDX-License-Identifier: GPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { LayoutModel } from "../src/model/LayoutModel.js";
import { type LeafNode, membersOf } from "../src/model/LayoutTree.js";
import { loadTree, nodeHolding, saveTree } from "../src/model/SavedTree.js";
import type { MetaWindow, WindowId } from "../src/model/types.js";
import {
  assertTreeConsistent,
  fakeWindow,
  type FakeWindow,
  leaf,
  nameOf,
  seedTree,
  shape,
  split,
} from "./helpers.js";

const all = ["a", "b", "c", "d", "e"].map((name) => fakeWindow(name, { get_title: () => name }));
const [a, b, c, d, e] = all;
const idOf = (w: MetaWindow): WindowId => all.indexOf(w as FakeWindow);
// The windows still there, by id.
const only =
  (...left: FakeWindow[]) =>
  (id: WindowId): MetaWindow | null =>
    left.includes(all[id]) ? all[id] : null;

function stack(shown: MetaWindow, ...members: MetaWindow[]): LeafNode {
  return { ...leaf(shown), stack: members };
}

describe("saved trees", () => {
  it("come back with their shape, ratios and stacks", () => {
    const tree = split("vertical", 0.3, leaf(a), split("horizontal", 0.7, stack(c, b, c, d), leaf(e)));
    const loaded = loadTree(saveTree(tree, idOf), only(...all));
    assertTreeConsistent(loaded);
    assert.equal(shape(loaded), "V@0.3(a, H@0.7(c, e))");
    const s = nodeHolding(loaded!, [b, c, d]) as LeafNode;
    assert.deepEqual(membersOf(s).map(nameOf), ["b", "c", "d"]);
    assert.equal(nameOf(s.window), "c");
  });

  it("leave out a window that is gone, its sibling taking the split's place", () => {
    const tree = split("vertical", 0.3, leaf(a), split("horizontal", 0.7, leaf(b), leaf(c)));
    const loaded = loadTree(saveTree(tree, idOf), only(a, c));
    assertTreeConsistent(loaded);
    assert.equal(shape(loaded), "V@0.3(a, c)");
    assert.equal(loadTree(saveTree(tree, idOf), only()), null);
  });

  it("show the next member of a stack whose shown window is gone, or the one before the last", () => {
    const tree = stack(b, a, b, c, d);
    const next = loadTree(saveTree(tree, idOf), only(a, d)) as LeafNode;
    assert.deepEqual(membersOf(next).map(nameOf), ["a", "d"]);
    assert.equal(nameOf(next.window), "d");
    const last = loadTree(saveTree(stack(c, a, b, c), idOf), only(a, b)) as LeafNode;
    assert.equal(nameOf(last.window), "b");
    const alone = loadTree(saveTree(tree, idOf), only(c)) as LeafNode;
    assert.equal(alone.stack, undefined, "a stack of one is a plain leaf");
    assert.equal(nameOf(alone.window), "c");
  });

  it("find a node by exactly the windows it holds", () => {
    const right = split("horizontal", 0.5, leaf(b), stack(c, c, d));
    const tree = split("vertical", 0.5, leaf(a), right);
    assert.equal(nodeHolding(tree, [d, b, c]), right);
    assert.equal(nodeHolding(tree, [b, c]), null, "a stack's hidden member counts");
    assert.equal(nodeHolding(tree, [a, e]), null);
  });

  it("replace every tree of the model", () => {
    const model = new LayoutModel();
    seedTree(model, 0, 0, split("vertical", 0.6, leaf(a), leaf(b)));
    seedTree(model, 1, 1, leaf(c));
    const saved = model.snapshot(idOf);
    const restored = new LayoutModel();
    seedTree(restored, 0, 0, leaf(e));
    restored.restore(saved, only(a, b));
    assert.deepEqual(
      restored
        .keys()
        .map(({ workspaceId, monitorIndex }) => [
          workspaceId,
          monitorIndex,
          shape(restored.treeFor(workspaceId, monitorIndex)),
        ]),
      [[0, 0, "V@0.6(a, b)"]],
    );
  });
});
