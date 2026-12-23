// SPDX-License-Identifier: GPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { type EditScope, type EditTrees, tryLayoutChange } from "../src/model/LayoutEdits.js";
import { LayoutModel } from "../src/model/LayoutModel.js";
import { type LeafNode, membersOf } from "../src/model/LayoutTree.js";
import type { MetaWindow, WorkAreaRect } from "../src/model/types.js";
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

const AREAS: WorkAreaRect[] = [
  { x: 0, y: 0, width: 1920, height: 1080 },
  { x: 1920, y: 0, width: 1920, height: 1080 },
];

// Windows with a title, which a refusal logs, and the minimum widths given.
function setup(minWidths: Record<string, number>): {
  model: LayoutModel;
  scope: EditScope;
  trees: EditTrees;
  w: Record<string, FakeWindow>;
} {
  const model = new LayoutModel();
  const w: Record<string, FakeWindow> = {};
  for (const name of ["a", "b", "c", "d"]) w[name] = fakeWindow(name, { get_title: () => name });
  const scope: EditScope = {
    workspaceId: 0,
    monitorCount: AREAS.length,
    workAreaFor: (m) => AREAS[m],
    fit: {
      minSize: (window: MetaWindow) => ({ width: minWidths[nameOf(window) ?? ""] ?? 0, height: 0 }),
      gapInner: 0,
      gapOuter: 0,
    },
  };
  // Workspace 0's trees, as LayoutModel hands them to an edit.
  const trees: EditTrees = {
    treeFor: (m) => model.treeFor(0, m),
    setTree: (m, root) => seedTree(model, 0, m, root),
    removeWindow: (window) => model.removeWindow(window),
  };
  return { model, scope, trees, w };
}

function shapes(model: LayoutModel): string[] {
  return AREAS.map((_, m) => {
    const tree = model.treeFor(0, m);
    assertTreeConsistent(tree);
    return shape(tree);
  });
}

describe("tryLayoutChange", () => {
  it("moves the splits the change returns so every window fits", () => {
    const { model, scope, trees, w } = setup({ b: 1200 });
    const root = split("vertical", 0.5, leaf(w.a), leaf(w.b));
    seedTree(model, 0, 0, root);
    assert.equal(
      tryLayoutChange(
        trees,
        scope,
        "test",
        [0],
        () => [root],
        () => assert.fail("reverted"),
      ),
      true,
    );
    assert.equal(root.ratio, 0.375);
  });

  it("reverts the change and keeps the ratios when nothing fits", () => {
    const { model, scope, trees, w } = setup({ a: 1000, b: 1000 });
    const root = split("horizontal", 0.5, leaf(w.a), leaf(w.b));
    seedTree(model, 0, 0, root);
    let reverted = false;
    const ok = tryLayoutChange(
      trees,
      scope,
      "rotate",
      [0],
      () => {
        root.axis = "vertical";
        return [root];
      },
      () => {
        root.axis = "horizontal";
        reverted = true;
      },
    );
    assert.equal(ok, false);
    assert.equal(reverted, true);
    assert.equal(shape(root), "H(a, b)");
  });
});

describe("LayoutModel.trySwap", () => {
  it("swaps two windows on different monitors", () => {
    const { model, scope, w } = setup({});
    seedTree(model, 0, 0, split("vertical", 0.5, leaf(w.a), leaf(w.b)));
    seedTree(model, 0, 1, leaf(w.c));
    assert.equal(model.trySwap(scope, "swap", w.a, w.c), true);
    assert.deepEqual(shapes(model), ["V(c, b)", "a"]);
  });

  it("refuses a swap that would push a window over its neighbor, and changes nothing", () => {
    const { model, scope, w } = setup({ a: 1500, c: 600 });
    // a fits alone, but not beside c: 1500 and 600 are more than 1920.
    seedTree(model, 0, 0, leaf(w.a));
    seedTree(model, 0, 1, split("vertical", 0.5, leaf(w.c), leaf(w.d)));
    const before = shapes(model);
    assert.equal(model.trySwap(scope, "swap", w.a, w.d), false);
    assert.deepEqual(shapes(model), before);
  });

  it("refuses a window that is in no tree", () => {
    const { model, scope, w } = setup({});
    seedTree(model, 0, 0, split("vertical", 0.5, leaf(w.a), leaf(w.b)));
    assert.equal(model.trySwap(scope, "swap", w.a, w.c), false);
    assert.deepEqual(shapes(model), ["V(a, b)", "null"]);
  });
});

describe("LayoutModel.tryInsertNextTo", () => {
  it("moves a window beside the target, on the side asked for", () => {
    const { model, scope, w } = setup({});
    seedTree(model, 0, 0, split("vertical", 0.5, leaf(w.a), leaf(w.b)));
    seedTree(model, 0, 1, leaf(w.c));
    assert.equal(model.tryInsertNextTo(scope, "move", w.c, 0, w.b, "horizontal", "before"), true);
    assert.deepEqual(shapes(model), ["V(a, H(c, b))", "null"]);
  });

  it("puts the window back where it was, ratios and all, when it does not fit", () => {
    const { model, scope, w } = setup({ a: 900, b: 900, c: 900 });
    seedTree(model, 0, 0, split("vertical", 0.5, leaf(w.a), leaf(w.b)));
    seedTree(model, 0, 1, split("vertical", 0.6, leaf(w.c), leaf(w.d)));
    const before = shapes(model);
    assert.equal(model.tryInsertNextTo(scope, "move", w.c, 0, w.b, "vertical", "after"), false);
    assert.deepEqual(shapes(model), before);
    assert.deepEqual(before, ["V(a, b)", "V@0.6(c, d)"]);
  });

  it("puts a window back in the stack it left when it does not fit", () => {
    const { model, scope, w } = setup({ a: 900, b: 900, c: 900 });
    const stack: LeafNode = { ...leaf(w.c), stack: [w.c, w.d] };
    seedTree(model, 0, 0, split("vertical", 0.5, leaf(w.a), leaf(w.b)));
    seedTree(model, 0, 1, stack);
    assert.equal(model.tryInsertNextTo(scope, "move", w.c, 0, w.b, "vertical", "after"), false);
    assert.equal(model.treeFor(0, 1), stack);
    assert.equal(nameOf(stack.window), "c");
    assert.deepEqual(membersOf(stack).map(nameOf), ["c", "d"]);
  });

  it("changes nothing when the target is in no tree", () => {
    const { model, scope, w } = setup({});
    seedTree(model, 0, 0, split("vertical", 0.5, leaf(w.a), leaf(w.b)));
    assert.equal(model.tryInsertNextTo(scope, "move", w.a, 1, w.c, "vertical", "after"), false);
    assert.deepEqual(shapes(model), ["V(a, b)", "null"]);
  });
});

describe("LayoutModel.tryMoveLeaf", () => {
  it("moves the original stack beside a non-sibling on its own screen", () => {
    const { model, scope, w } = setup({});
    const stack: LeafNode = { ...leaf(w.b), stack: [w.a, w.b] };
    seedTree(model, 0, 0, split("vertical", 0.4, stack, split("horizontal", 0.6, leaf(w.c), leaf(w.d))));
    assert.equal(
      model.tryMoveLeaf(scope, "move", w.b, 0, { target: w.c, axis: "vertical", place: "before" }),
      true,
    );
    assert.deepEqual(shapes(model), ["H@0.6(V(b, c), d)", "null"]);
    assert.equal(model.leafOf(w.a), stack);
    assert.equal(model.leafOf(w.b), stack);
    assert.deepEqual(stack.stack, [w.a, w.b]);
    assert.equal(stack.window, w.b);
  });

  it("moves the same stack to an empty screen and back beside a tile", () => {
    const { model, scope, w } = setup({});
    const stack: LeafNode = { ...leaf(w.b), stack: [w.a, w.b] };
    seedTree(model, 0, 0, split("vertical", 0.5, leaf(w.c), stack));
    assert.equal(model.tryMoveLeaf(scope, "move", w.b, 1, null), true);
    assert.equal(model.treeFor(0, 1), stack);
    assert.deepEqual(shapes(model), ["c", "b"]);
    assert.equal(
      model.tryMoveLeaf(scope, "move", w.b, 0, { target: w.c, axis: "vertical", place: "after" }),
      true,
    );
    assert.deepEqual(shapes(model), ["V(c, b)", "null"]);
    assert.equal(model.leafOf(w.a), stack);
    assert.deepEqual(stack.stack, [w.a, w.b]);
    assert.equal(stack.window, w.b);
  });

  it("restores both trees when the hidden member cannot fit beside the target", () => {
    const { model, scope, w } = setup({ a: 1100, c: 1000 });
    const stack: LeafNode = { ...leaf(w.b), stack: [w.a, w.b] };
    const source = split("horizontal", 0.6, leaf(w.d), stack);
    const target = leaf(w.c);
    seedTree(model, 0, 0, source);
    seedTree(model, 0, 1, target);
    assert.equal(
      model.tryMoveLeaf(scope, "move", w.b, 1, { target: w.c, axis: "vertical", place: "before" }),
      false,
    );
    assert.deepEqual(shapes(model), ["H@0.6(d, b)", "c"]);
    assert.equal(model.treeFor(0, 0), source);
    assert.equal(model.treeFor(0, 1), target);
    assert.equal(source.second, stack);
    assert.deepEqual(stack.stack, [w.a, w.b]);
    assert.equal(stack.window, w.b);
  });

  it("restores a promoted sibling subtree after a refused move within the same tree", () => {
    const { model, scope, w } = setup({ a: 1000, c: 900, d: 900 });
    const stack: LeafNode = { ...leaf(w.b), stack: [w.a, w.b] };
    const sibling = split("vertical", 0.5, leaf(w.c), leaf(w.d));
    const root = split("horizontal", 0.6, stack, sibling);
    seedTree(model, 0, 0, root);
    assert.equal(
      model.tryMoveLeaf(scope, "move", w.b, 0, { target: w.c, axis: "vertical", place: "before" }),
      false,
    );
    assert.deepEqual(shapes(model), ["H@0.6(b, V(c, d))", "null"]);
    assert.equal(model.treeFor(0, 0), root);
    assert.equal(root.first, stack);
    assert.equal(root.second, sibling);
    assert.deepEqual(stack.stack, [w.a, w.b]);
    assert.equal(stack.window, w.b);
  });

  it("keeps the screen order when a refused move empties the source tree", () => {
    const { model, scope, w } = setup({ a: 1100, c: 1000 });
    const stack: LeafNode = { ...leaf(w.b), stack: [w.a, w.b] };
    seedTree(model, 0, 0, stack);
    seedTree(model, 0, 1, leaf(w.c));
    const keys = model.keys();
    assert.equal(
      model.tryMoveLeaf(scope, "move", w.b, 1, { target: w.c, axis: "vertical", place: "before" }),
      false,
    );
    assert.deepEqual(model.keys(), keys);
    assert.deepEqual(shapes(model), ["b", "c"]);
    assert.equal(model.treeFor(0, 0), stack);
  });

  it("refuses an empty screen too small for the hidden member", () => {
    const { model, scope, w } = setup({ a: 1100 });
    const stack: LeafNode = { ...leaf(w.b), stack: [w.a, w.b] };
    seedTree(model, 0, 0, stack);
    const smaller = {
      ...scope,
      workAreaFor: (m: number): WorkAreaRect => (m === 1 ? { ...AREAS[m], width: 1000 } : AREAS[m]),
    };
    assert.equal(model.tryMoveLeaf(smaller, "move", w.b, 1, null), false);
    assert.equal(model.treeFor(0, 0), stack);
    assert.deepEqual(shapes(model), ["b", "null"]);
  });
});

describe("LayoutModel.tryStackOnto", () => {
  it("moves a window into the target's tile, shown there", () => {
    const { model, scope, w } = setup({});
    seedTree(model, 0, 0, split("vertical", 0.5, leaf(w.a), leaf(w.b)));
    seedTree(model, 0, 1, leaf(w.c));
    const stack = model.tryStackOnto(scope, "stack", w.c, 0, w.b);
    assert.ok(stack);
    assert.equal(nameOf(stack.window), "c");
    assert.deepEqual(membersOf(stack).map(nameOf).sort(), ["b", "c"]);
    assert.deepEqual(shapes(model), ["V(a, c)", "null"]);
  });

  it("puts both tiles back as they were when the stack does not fit", () => {
    const { model, scope, w } = setup({ a: 900, c: 1100 });
    const root = split("vertical", 0.5, leaf(w.a), leaf(w.b));
    seedTree(model, 0, 0, root);
    seedTree(model, 0, 1, leaf(w.c));
    assert.equal(model.tryStackOnto(scope, "stack", w.c, 0, w.b), null);
    assert.deepEqual(shapes(model), ["V(a, b)", "c"]);
    assert.equal((root.second as LeafNode).stack, undefined);
  });

  it("refuses a window already in the target's stack", () => {
    const { model, scope, w } = setup({});
    seedTree(model, 0, 0, { ...leaf(w.a), stack: [w.a, w.b] });
    assert.equal(model.tryStackOnto(scope, "stack", w.b, 0, w.a), null);
  });
});

describe("LayoutModel.tryMoveRound", () => {
  it("puts the leaf on the side asked for, along the axis asked for, at half", () => {
    const { model, scope, w } = setup({});
    const root = split("vertical", 0.3, leaf(w.a), leaf(w.b));
    seedTree(model, 0, 0, root);
    assert.equal(model.tryMoveRound(scope, "move", 0, root.first as LeafNode, "horizontal", false), true);
    assert.deepEqual(shapes(model), ["H(b, a)", "null"]);
    assert.equal(model.treeFor(0, 0), root);
  });

  it("puts the split back as it was when the windows would not fit", () => {
    const { model, scope, w } = setup({ a: 1000, b: 1000 });
    const root = split("horizontal", 0.3, leaf(w.a), leaf(w.b));
    const [a, b] = [root.first, root.second];
    seedTree(model, 0, 0, root);
    assert.equal(model.tryMoveRound(scope, "move", 0, a as LeafNode, "vertical", false), false);
    assert.deepEqual(shapes(model), ["H@0.3(a, b)", "null"]);
    assert.equal(root.first, a);
    assert.equal(root.second, b);
  });
});

describe("LayoutModel.tryExchange", () => {
  it("exchanges the split's sides, each keeping its size", () => {
    const { model, scope, w } = setup({});
    const root = split("vertical", 0.7, leaf(w.a), leaf(w.b));
    seedTree(model, 0, 0, root);
    assert.equal(model.tryExchange(scope, "move", 0, root, 1920), true);
    assert.deepEqual(shapes(model), ["V@0.3(b, a)", "null"]);
  });

  it("puts the split back as it was when the windows would not fit", () => {
    const { model, scope, w } = setup({});
    const root = split("vertical", 0.7, leaf(w.a), leaf(w.b));
    const [a, b] = [root.first, root.second];
    seedTree(model, 0, 0, root);
    // An exchange keeps every tile's size, so only a minimum that depends on
    // the side a window is on can refuse it.
    const minSize = (window: MetaWindow): { width: number; height: number } => ({
      width: window === w.b ? 500 : window === w.a && root.second === a ? 1500 : 0,
      height: 0,
    });
    assert.equal(
      model.tryExchange({ ...scope, fit: { ...scope.fit, minSize } }, "move", 0, root, 1920),
      false,
    );
    assert.deepEqual(shapes(model), ["V@0.7(a, b)", "null"]);
    assert.equal(root.first, a);
    assert.equal(root.second, b);
  });
});

describe("LayoutModel.tryRotate", () => {
  it("turns the leaf a quarter turn clockwise round its sibling", () => {
    const { model, scope, w } = setup({});
    const root = split("vertical", 0.5, leaf(w.a), leaf(w.b));
    seedTree(model, 0, 0, root);
    assert.equal(model.tryRotate(scope, 0, root.first as LeafNode, 1920), true);
    assert.deepEqual(shapes(model), ["H(a, b)", "null"]);
  });

  it("puts the split back as it was when the windows would not fit", () => {
    const { model, scope, w } = setup({ a: 1000, b: 1000 });
    const root = split("horizontal", 0.3, leaf(w.a), leaf(w.b));
    seedTree(model, 0, 0, root);
    assert.equal(model.tryRotate(scope, 0, root.first as LeafNode, 1920), false);
    assert.deepEqual(shapes(model), ["H@0.3(a, b)", "null"]);
  });

  it("refuses a leaf alone on its screen", () => {
    const { model, scope, w } = setup({});
    seedTree(model, 0, 0, leaf(w.a));
    assert.equal(model.tryRotate(scope, 0, model.treeFor(0, 0) as LeafNode, 1920), false);
    assert.deepEqual(shapes(model), ["a", "null"]);
  });
});

describe("EditScope.onRefused", () => {
  function counted(minWidths: Record<string, number>): ReturnType<typeof setup> & { calls: () => number } {
    const made = setup(minWidths);
    let calls = 0;
    made.scope.onRefused = (): void => {
      calls += 1;
    };
    return { ...made, calls: () => calls };
  }

  it("is called once for each change that does not fit", () => {
    const { model, scope, w, calls } = counted({ a: 900, b: 900, c: 1100 });
    seedTree(model, 0, 0, split("vertical", 0.5, leaf(w.a), leaf(w.b)));
    seedTree(model, 0, 1, leaf(w.c));
    assert.equal(model.tryInsertNextTo(scope, "move", w.c, 0, w.b, "vertical", "after"), false);
    assert.equal(calls(), 1);
    assert.equal(model.tryStackOnto(scope, "stack", w.c, 0, w.b), null);
    assert.equal(calls(), 2);
    assert.equal(model.trySwap(scope, "swap", w.c, w.b), false);
    assert.equal(calls(), 3);
    assert.equal(
      model.tryMoveLeaf(scope, "move", w.c, 0, { target: w.b, axis: "vertical", place: "after" }),
      false,
    );
    assert.equal(calls(), 4);
  });

  it("is not called for a change that fits", () => {
    const { model, scope, w, calls } = counted({});
    seedTree(model, 0, 0, split("vertical", 0.5, leaf(w.a), leaf(w.b)));
    seedTree(model, 0, 1, leaf(w.c));
    assert.equal(model.trySwap(scope, "swap", w.a, w.c), true);
    assert.equal(model.tryInsertNextTo(scope, "move", w.a, 0, w.b, "horizontal", "after"), true);
    assert.ok(model.tryStackOnto(scope, "stack", w.a, 0, w.b));
    assert.equal(calls(), 0);
  });

  it("is not called when there is nothing to change", () => {
    const { model, scope, w, calls } = counted({});
    seedTree(model, 0, 0, { ...leaf(w.a), stack: [w.a, w.b] });
    assert.equal(model.tryStackOnto(scope, "stack", w.b, 0, w.a), null);
    assert.equal(model.tryInsertNextTo(scope, "move", w.a, 1, w.c, "vertical", "after"), false);
    assert.equal(model.trySwap(scope, "swap", w.a, w.c), false);
    assert.equal(model.tryMoveLeaf(scope, "move", w.c, 1, null), false);
    assert.equal(calls(), 0);
  });
});

describe("LayoutModel.tryStackLeafOnto", () => {
  it("appends the source members in order and preserves the shown window", () => {
    const { model, scope, w } = setup({});
    const source: LeafNode = { ...leaf(w.a), stack: [w.a, w.b] };
    const target: LeafNode = { ...leaf(w.d), stack: [w.c, w.d] };
    seedTree(model, 0, 0, split("vertical", 0.5, source, target));
    assert.equal(model.tryStackLeafOnto(scope, "drop", w.a, 0, w.d), true);
    assert.equal(model.treeFor(0, 0), target);
    assert.deepEqual(target.stack, [w.c, w.d, w.a, w.b]);
    assert.equal(target.window, w.a);
  });

  it("restores both roots, members, shown windows and key order on refusal", () => {
    const { model, scope, w } = setup({ b: 1500 });
    const source: LeafNode = { ...leaf(w.a), stack: [w.a, w.b] };
    const target: LeafNode = { ...leaf(w.d), stack: [w.c, w.d] };
    seedTree(model, 0, 0, source);
    seedTree(model, 0, 1, target);
    const keys = model.keys();
    let refused = 0;
    const smaller = {
      ...scope,
      workAreaFor: (m: number): WorkAreaRect => (m === 1 ? { ...AREAS[m], width: 1000 } : AREAS[m]),
      onRefused: (): void => {
        refused++;
      },
    };
    assert.equal(model.tryStackLeafOnto(smaller, "drop", w.a, 1, w.d), false);
    assert.equal(refused, 1);
    assert.deepEqual(model.keys(), keys);
    assert.equal(model.treeFor(0, 0), source);
    assert.equal(model.treeFor(0, 1), target);
    assert.deepEqual(source.stack, [w.a, w.b]);
    assert.deepEqual(target.stack, [w.c, w.d]);
    assert.equal(source.window, w.a);
    assert.equal(target.window, w.d);
  });
});
