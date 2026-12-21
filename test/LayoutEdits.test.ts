// SPDX-License-Identifier: GPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { tryInsertNextTo, tryLayoutChange, tryStackOnto, trySwap, type EditScope } from "../src/model/LayoutEdits.js";
import { LayoutModel } from "../src/model/LayoutModel.js";
import { membersOf, type LeafNode } from "../src/model/LayoutTree.js";
import type { MetaWindow, WorkAreaRect } from "../src/model/types.js";
import { assertTreeConsistent, fakeWindow, leaf, nameOf, shape, split, type FakeWindow } from "./helpers.js";

const AREAS: WorkAreaRect[] = [
  { x: 0, y: 0, width: 1920, height: 1080 },
  { x: 1920, y: 0, width: 1920, height: 1080 },
];

// Windows with a title, which a refusal logs, and the minimum widths given.
function setup(minWidths: Record<string, number>): { model: LayoutModel; scope: EditScope; w: Record<string, FakeWindow> } {
  const model = new LayoutModel();
  const w: Record<string, FakeWindow> = {};
  for (const name of ["a", "b", "c", "d"]) w[name] = fakeWindow(name, { get_title: () => name });
  const scope: EditScope = {
    model,
    workspaceId: 0,
    monitorCount: AREAS.length,
    workAreaFor: (m) => AREAS[m],
    fit: {
      minSize: (window: MetaWindow) => ({ width: minWidths[nameOf(window) ?? ""] ?? 0, height: 0 }),
      gapInner: 0,
      gapOuter: 0,
    },
  };
  return { model, scope, w };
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
    const { model, scope, w } = setup({ b: 1200 });
    const root = split("vertical", 0.5, leaf(w.a), leaf(w.b));
    model.setTree(0, 0, root);
    assert.equal(tryLayoutChange(scope, "test", [0], () => [root], () => assert.fail("reverted")), true);
    assert.equal(root.ratio, 0.375);
  });

  it("reverts the change and keeps the ratios when nothing fits", () => {
    const { model, scope, w } = setup({ a: 1000, b: 1000 });
    const root = split("horizontal", 0.5, leaf(w.a), leaf(w.b));
    model.setTree(0, 0, root);
    let reverted = false;
    const ok = tryLayoutChange(scope, "rotate", [0], () => {
      root.axis = "vertical";
      return [root];
    }, () => {
      root.axis = "horizontal";
      reverted = true;
    });
    assert.equal(ok, false);
    assert.equal(reverted, true);
    assert.equal(shape(root), "H(a, b)");
  });
});

describe("trySwap", () => {
  it("swaps two windows on different monitors", () => {
    const { model, scope, w } = setup({});
    model.setTree(0, 0, split("vertical", 0.5, leaf(w.a), leaf(w.b)));
    model.setTree(0, 1, leaf(w.c));
    assert.equal(trySwap(scope, "swap", w.a, w.c), true);
    assert.deepEqual(shapes(model), ["V(c, b)", "a"]);
  });

  it("refuses a swap that would push a window over its neighbour, and changes nothing", () => {
    const { model, scope, w } = setup({ a: 1500, c: 600 });
    // a fits alone, but not beside c: 1500 and 600 are more than 1920.
    model.setTree(0, 0, leaf(w.a));
    model.setTree(0, 1, split("vertical", 0.5, leaf(w.c), leaf(w.d)));
    const before = shapes(model);
    assert.equal(trySwap(scope, "swap", w.a, w.d), false);
    assert.deepEqual(shapes(model), before);
  });

  it("refuses a window that is in no tree", () => {
    const { model, scope, w } = setup({});
    model.setTree(0, 0, split("vertical", 0.5, leaf(w.a), leaf(w.b)));
    assert.equal(trySwap(scope, "swap", w.a, w.c), false);
    assert.deepEqual(shapes(model), ["V(a, b)", "null"]);
  });
});

describe("tryInsertNextTo", () => {
  it("moves a window beside the target, on the side asked for", () => {
    const { model, scope, w } = setup({});
    model.setTree(0, 0, split("vertical", 0.5, leaf(w.a), leaf(w.b)));
    model.setTree(0, 1, leaf(w.c));
    assert.equal(tryInsertNextTo(scope, "move", w.c, 0, w.b, "horizontal", "before"), true);
    assert.deepEqual(shapes(model), ["V(a, H(c, b))", "null"]);
  });

  it("puts the window back where it was, ratios and all, when it does not fit", () => {
    const { model, scope, w } = setup({ a: 900, b: 900, c: 900 });
    model.setTree(0, 0, split("vertical", 0.5, leaf(w.a), leaf(w.b)));
    model.setTree(0, 1, split("vertical", 0.6, leaf(w.c), leaf(w.d)));
    const before = shapes(model);
    assert.equal(tryInsertNextTo(scope, "move", w.c, 0, w.b, "vertical", "after"), false);
    assert.deepEqual(shapes(model), before);
    assert.deepEqual(before, ["V(a, b)", "V@0.6(c, d)"]);
  });

  it("puts a window back in the stack it left when it does not fit", () => {
    const { model, scope, w } = setup({ a: 900, b: 900, c: 900 });
    const stack: LeafNode = { ...leaf(w.c), stack: [w.c, w.d] };
    model.setTree(0, 0, split("vertical", 0.5, leaf(w.a), leaf(w.b)));
    model.setTree(0, 1, stack);
    assert.equal(tryInsertNextTo(scope, "move", w.c, 0, w.b, "vertical", "after"), false);
    assert.equal(model.treeFor(0, 1), stack);
    assert.equal(nameOf(stack.window), "c");
    assert.deepEqual(membersOf(stack).map(nameOf), ["c", "d"]);
  });

  it("changes nothing when the target is in no tree", () => {
    const { model, scope, w } = setup({});
    model.setTree(0, 0, split("vertical", 0.5, leaf(w.a), leaf(w.b)));
    assert.equal(tryInsertNextTo(scope, "move", w.a, 1, w.c, "vertical", "after"), false);
    assert.deepEqual(shapes(model), ["V(a, b)", "null"]);
  });
});

describe("tryStackOnto", () => {
  it("moves a window into the target's tile, shown there", () => {
    const { model, scope, w } = setup({});
    model.setTree(0, 0, split("vertical", 0.5, leaf(w.a), leaf(w.b)));
    model.setTree(0, 1, leaf(w.c));
    const stack = tryStackOnto(scope, "stack", w.c, 0, w.b);
    assert.ok(stack);
    assert.equal(nameOf(stack.window), "c");
    assert.deepEqual(membersOf(stack).map(nameOf).sort(), ["b", "c"]);
    assert.deepEqual(shapes(model), ["V(a, c)", "null"]);
  });

  it("puts both tiles back as they were when the stack does not fit", () => {
    const { model, scope, w } = setup({ a: 900, c: 1100 });
    const root = split("vertical", 0.5, leaf(w.a), leaf(w.b));
    model.setTree(0, 0, root);
    model.setTree(0, 1, leaf(w.c));
    assert.equal(tryStackOnto(scope, "stack", w.c, 0, w.b), null);
    assert.deepEqual(shapes(model), ["V(a, b)", "c"]);
    assert.equal((root.second as LeafNode).stack, undefined);
  });

  it("refuses a window already in the target's stack", () => {
    const { model, scope, w } = setup({});
    model.setTree(0, 0, { ...leaf(w.a), stack: [w.a, w.b] });
    assert.equal(tryStackOnto(scope, "stack", w.b, 0, w.a), null);
  });
});
