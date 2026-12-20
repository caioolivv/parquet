// SPDX-License-Identifier: GPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  append,
  exchangeChildren,
  extractWindows,
  findLargestLeaf,
  findLeaf,
  findNearestWindow,
  findWindowInDirection,
  flattenToFrames,
  insertBesideFocused,
  insertNextTo,
  leafRect,
  makeLeaf,
  reattach,
  removeWindow,
  rotateClockwise,
  splitNodeRect,
  swapWindowsInTrees,
  type SplitNode,
  type TreeNode,
} from "../src/LayoutTree.js";
import type { WindowFrame, WorkAreaRect } from "../src/types.js";
import {
  assertTreeConsistent,
  fakeWindow,
  framesByName,
  leaf,
  nameOf,
  shape,
  split,
  windows,
} from "./helpers.js";

const WA: WorkAreaRect = { x: 0, y: 0, width: 1920, height: 1080 };

describe("LayoutTree", () => {
  describe("insertNextTo", () => {
    it("makes a split the new root when the target is the root", () => {
      const [a, b] = windows("a", "b");
      const root = insertNextTo(null, makeLeaf(a), makeLeaf(b), "vertical");
      assert.equal(shape(root), "V(a, b)");
      assertTreeConsistent(root);
    });

    it("puts the new leaf first with place='before'", () => {
      const [a, b] = windows("a", "b");
      const target = makeLeaf(a);
      const root = insertNextTo(target, target, makeLeaf(b), "horizontal", 0.3, "before");
      assert.equal(shape(root), "H@0.3(b, a)");
      assertTreeConsistent(root);
    });

    it("replaces a leaf in place under its parent, keeping the root", () => {
      const [a, b, c] = windows("a", "b", "c");
      const target = leaf(b);
      const root = split("vertical", 0.5, leaf(a), target);
      const result = insertNextTo(root, target, makeLeaf(c), "horizontal");
      assert.equal(result, root);
      assert.equal(shape(root), "V(a, H(b, c))");
      assertTreeConsistent(root);
    });

    it("splits an interior node, putting the new leaf beside the whole subtree", () => {
      const [a, b, c, d] = windows("a", "b", "c", "d");
      const interior = split("horizontal", 0.5, leaf(b), leaf(c));
      const root = split("vertical", 0.5, leaf(a), interior);
      insertNextTo(root, interior, makeLeaf(d), "vertical", 0.5, "after");
      assert.equal(shape(root), "V(a, V(H(b, c), d))");
      assertTreeConsistent(root);
    });

    it("is the exact inverse of removeWindow when the sibling is a split", () => {
      // Removing a promotes its sibling subtree; putting a back must split
      // that subtree, not a leaf inside it, to restore the same layout.
      const [a, b, c, d] = windows("a", "b", "c", "d");
      const root = split(
        "vertical",
        0.4,
        leaf(a),
        split("horizontal", 0.6, leaf(b), split("vertical", 0.5, leaf(c), leaf(d))),
      );
      const before = framesByName(flattenToFrames(root, WA));
      const shapeBefore = shape(root);

      const sibling = (root as SplitNode).second;
      const afterRemove = removeWindow(root, a);
      assert.equal(afterRemove, sibling);
      assertTreeConsistent(afterRemove);

      const restored = insertNextTo(afterRemove, sibling, makeLeaf(a), "vertical", 0.4, "before");
      assert.equal(shape(restored), shapeBefore);
      assert.deepEqual(framesByName(flattenToFrames(restored, WA)), before);
      assertTreeConsistent(restored);
    });
  });

  describe("append", () => {
    it("returns the leaf itself for an empty tree", () => {
      const l = makeLeaf(fakeWindow("a"));
      assert.equal(append(null, l, "vertical"), l);
    });

    it("splits the deepest-rightmost leaf", () => {
      const [a, b, c] = windows("a", "b", "c");
      let root: TreeNode = makeLeaf(a);
      root = append(root, makeLeaf(b), "vertical");
      root = append(root, makeLeaf(c), "horizontal");
      assert.equal(shape(root), "V(a, H(b, c))");
      assertTreeConsistent(root);
    });
  });

  describe("insertBesideFocused", () => {
    it("makes the window the root of an empty tree", () => {
      const a = fakeWindow("a");
      assert.equal(shape(insertBesideFocused(null, a, null, WA)), "a");
    });

    it("splits the focused window's tile along its longer side", () => {
      const [a, b, c] = windows("a", "b", "c");
      let root = insertBesideFocused(null, a, null, WA);
      root = insertBesideFocused(root, b, a, WA);
      assert.equal(shape(root), "V(a, b)", "a 1920x1080 tile splits left/right");
      root = insertBesideFocused(root, c, b, WA);
      assert.equal(shape(root), "V(a, H(b, c))", "b's 960x1080 tile splits top/bottom");
      assertTreeConsistent(root);
    });

    it("appends after the deepest-rightmost leaf when the focus is not in the tree", () => {
      const [a, b, c, other] = windows("a", "b", "c", "other");
      let root = insertBesideFocused(null, a, null, WA);
      root = insertBesideFocused(root, b, a, WA);
      root = insertBesideFocused(root, c, other, WA);
      assert.equal(shape(root), "V(a, V(b, c))", "split along the work area's longer side");
      assertTreeConsistent(root);
    });
  });

  describe("removeWindow", () => {
    it("empties a single-leaf tree", () => {
      const a = fakeWindow("a");
      assert.equal(removeWindow(makeLeaf(a), a), null);
    });

    it("promotes the sibling to root when removing a child of the root", () => {
      const [a, b] = windows("a", "b");
      const root = split("vertical", 0.5, leaf(a), leaf(b));
      const result = removeWindow(root, b);
      assert.equal(shape(result), "a");
      assertTreeConsistent(result);
    });

    it("re-links the grandparent when removing deep in the tree", () => {
      const [a, b, c, d] = windows("a", "b", "c", "d");
      const root = split(
        "vertical",
        0.5,
        split("horizontal", 0.5, leaf(a), leaf(b)),
        split("horizontal", 0.5, leaf(c), leaf(d)),
      );
      assert.equal(removeWindow(root, a), root);
      assert.equal(shape(root), "V(b, H(c, d))");
      assert.equal(removeWindow(root, d), root);
      assert.equal(shape(root), "V(b, c)");
      assertTreeConsistent(root);
    });

    it("leaves the tree untouched for a window it does not hold", () => {
      const [a, b, stranger] = windows("a", "b", "stranger");
      const root = split("vertical", 0.5, leaf(a), leaf(b));
      assert.equal(removeWindow(root, stranger), root);
      assert.equal(shape(root), "V(a, b)");
    });
  });

  describe("reattach", () => {
    it("undoes removeWindow at the root, restoring the same split", () => {
      const [a, b] = windows("a", "b");
      const la = leaf(a);
      const root = split("vertical", 0.3, la, leaf(b));
      const before = shape(root);
      assert.equal(shape(removeWindow(root, a)), "b");
      assert.equal(reattach(la, root), root);
      assert.equal(shape(root), before);
      assert.equal(root.first, la);
      assert.equal(root.ratio, 0.3);
      assertTreeConsistent(root);
    });

    it("undoes removeWindow deep in the tree, beside a subtree", () => {
      const [a, b, c, d] = windows("a", "b", "c", "d");
      const lc = leaf(c);
      const inner = split("horizontal", 0.7, split("vertical", 0.5, leaf(a), leaf(b)), lc);
      const root = split("vertical", 0.5, leaf(d), inner);
      const before = shape(root);
      removeWindow(root, c);
      assert.equal(reattach(lc, inner), root);
      assert.equal(shape(root), before);
      assert.equal(root.second, inner);
      assertTreeConsistent(root);
    });
  });

  describe("swapWindowsInTrees", () => {
    it("swaps leaves across two per-monitor trees without changing topology", () => {
      const [a, b, c] = windows("a", "b", "c");
      const left = split("vertical", 0.3, leaf(a), leaf(b));
      const right = leaf(c);
      assert.equal(swapWindowsInTrees([left, null, right], a, c), true);
      assert.equal(shape(left), "V@0.3(c, b)");
      assert.equal(shape(right), "a");
    });

    it("returns false and changes nothing when a window is missing", () => {
      const [a, b, stranger] = windows("a", "b", "stranger");
      const root = split("vertical", 0.5, leaf(a), leaf(b));
      assert.equal(swapWindowsInTrees([root], a, stranger), false);
      assert.equal(shape(root), "V(a, b)");
    });
  });

  describe("exchangeChildren", () => {
    // Each window's tile size, on the split's axis, keyed by name.
    const spans = (root: TreeNode, wa: WorkAreaRect, axis: "vertical" | "horizontal"): Record<string, number> => {
      const out: Record<string, number> = {};
      for (const f of flattenToFrames(root, wa)) out[nameOf(f.window) ?? "?"] = axis === "vertical" ? f.width : f.height;
      return out;
    };

    it("puts the 70% window second and keeps its width", () => {
      const [a, b] = windows("a", "b");
      const root = split("vertical", 0.7, leaf(a), leaf(b));
      const before = spans(root, WA, "vertical");
      exchangeChildren(root, WA.width);
      assert.match(shape(root), /^V@[\d.]+\(b, a\)$/);
      assert.deepEqual(spans(root, WA, "vertical"), before);
      const frames = framesByName(flattenToFrames(root, WA));
      assert.equal(frames.b[0], 0);
      assert.equal(frames.a[0] + frames.a[2], WA.width);
    });

    it("keeps both sizes exactly at a .5 rounding tie", () => {
      const [a, b] = windows("a", "b");
      const wa: WorkAreaRect = { x: 0, y: 0, width: 1001, height: 500 };
      const root = split("vertical", 0.5, leaf(a), leaf(b));
      const before = spans(root, wa, "vertical");
      assert.deepEqual(before, { a: 501, b: 500 });
      exchangeChildren(root, wa.width);
      assert.deepEqual(spans(root, wa, "vertical"), before);
    });

    it("keeps every size exactly across ratios and spans", () => {
      const [a, b] = windows("a", "b");
      for (const width of [637, 1000, 1001, 1919, 1920, 2560, 3839]) {
        const wa: WorkAreaRect = { x: 0, y: 0, width, height: 1080 };
        for (let r = 0.1; r <= 0.9 + 1e-9; r += 0.0137) {
          const root = split("vertical", r, leaf(a), leaf(b));
          const before = spans(root, wa, "vertical");
          exchangeChildren(root, wa.width);
          assert.deepEqual(spans(root, wa, "vertical"), before, `span ${width} ratio ${r}`);
        }
      }
    });

    it("restores the original layout when applied twice", () => {
      const [a, b, c] = windows("a", "b", "c");
      const root = split("vertical", 0.37, leaf(a), split("horizontal", 0.6, leaf(b), leaf(c)));
      const before = framesByName(flattenToFrames(root, WA));
      exchangeChildren(root, WA.width);
      exchangeChildren(root, WA.width);
      assert.deepEqual(framesByName(flattenToFrames(root, WA)), before);
      // The ratio comes back quantized to the pixel (710 / 1920), not as 0.37.
      assert.match(shape(root), /^V@[\d.]+\(a, H@0\.6\(b, c\)\)$/);
      assert.equal(Math.round(root.ratio * WA.width), Math.round(0.37 * WA.width));
    });

    it("keeps a subtree child whole, with consistent parent pointers", () => {
      const [a, b, c] = windows("a", "b", "c");
      const root = split("vertical", 0.6, leaf(a), split("horizontal", 0.25, leaf(b), leaf(c)));
      const before = framesByName(flattenToFrames(root, WA));
      exchangeChildren(root, WA.width);
      assertTreeConsistent(root);
      assert.match(shape(root), /^V@[\d.]+\(H@0\.25\(b, c\), a\)$/);
      const after = framesByName(flattenToFrames(root, WA));
      assert.equal(after.a[2], before.a[2]);
      assert.equal(after.b[2], before.b[2]);
      assert.deepEqual([after.b[3], after.c[3]], [before.b[3], before.c[3]]);
    });

    it("works the same way on a horizontal split", () => {
      const [a, b] = windows("a", "b");
      const root = split("horizontal", 0.3, leaf(a), leaf(b));
      const before = spans(root, WA, "horizontal");
      exchangeChildren(root, WA.height);
      assert.deepEqual(spans(root, WA, "horizontal"), before);
      assert.equal(framesByName(flattenToFrames(root, WA)).b[1], 0);
    });

    it("falls back to 1 - ratio without a span", () => {
      const [a, b] = windows("a", "b");
      const root = split("vertical", 0.25, leaf(a), leaf(b));
      exchangeChildren(root);
      assert.equal(root.ratio, 0.75);
      assert.equal(shape(root), "V@0.75(b, a)");
    });
  });

  describe("rotateClockwise", () => {
    // Where `name`'s tile lies relative to `other`'s.
    const side = (root: TreeNode, name: string, other: string, wa: WorkAreaRect = WA): string => {
      const frames = framesByName(flattenToFrames(root, wa));
      const [ax, ay] = frames[name];
      const [bx, by] = frames[other];
      if (ax !== bx) return ax < bx ? "left" : "right";
      return ay < by ? "above" : "below";
    };

    it("walks above, right, below, left and back to the same tree", () => {
      const [a, b] = windows("a", "b");
      const first = leaf(a);
      const root = split("horizontal", 0.3, first, leaf(b));
      const seen = [side(root, "a", "b")];
      for (let i = 0; i < 4; i += 1) {
        assert.equal(rotateClockwise(first, WA.width), true);
        assertTreeConsistent(root);
        seen.push(side(root, "a", "b"));
        // a keeps its share of the split in every position.
        const f = framesByName(flattenToFrames(root, WA)).a;
        const share = root.axis === "vertical" ? f[2] / WA.width : f[3] / WA.height;
        assert.ok(Math.abs(share - 0.3) < 0.002, `a's share is ${share}`);
      }
      assert.deepEqual(seen, ["above", "right", "below", "left", "above"]);
      assert.equal(root.axis, "horizontal");
      assert.equal(root.first, first);
      assert.ok(Math.abs(root.ratio - 0.3) < 1e-9, `ratio ${root.ratio}`);
    });

    it("turns around a subtree sibling, which stays whole", () => {
      const [a, b, c] = windows("a", "b", "c");
      const second = leaf(a);
      const sibling = split("vertical", 0.25, leaf(b), leaf(c));
      const root = split("vertical", 0.5, sibling, second);
      rotateClockwise(second, WA.width);
      assert.equal(shape(root), "H(V@0.25(b, c), a)");
      rotateClockwise(second, WA.width);
      assert.equal(shape(root), "V(a, V@0.25(b, c))");
      assertTreeConsistent(root);
    });

    it("does nothing for a window alone", () => {
      const [a] = windows("a");
      assert.equal(rotateClockwise(leaf(a)), false);
    });
  });

  describe("geometry", () => {
    it("flattenToFrames tiles the work area exactly, with no overlap", () => {
      const [a, b, c, d] = windows("a", "b", "c", "d");
      const wa: WorkAreaRect = { x: 1920, y: 32, width: 1921, height: 1047 };
      const root = split(
        "vertical",
        0.37,
        leaf(a),
        split("horizontal", 0.5, leaf(b), split("vertical", 0.71, leaf(c), leaf(d))),
      );
      const frames = flattenToFrames(root, wa);
      assert.equal(frames.length, 4);
      const area = frames.reduce((sum, f) => sum + f.width * f.height, 0);
      assert.equal(area, wa.width * wa.height);
      for (const f of frames) {
        assert.ok(f.x >= wa.x && f.x + f.width <= wa.x + wa.width, `${nameOf(f.window)} in x`);
        assert.ok(f.y >= wa.y && f.y + f.height <= wa.y + wa.height, `${nameOf(f.window)} in y`);
      }
      for (let i = 0; i < frames.length; i++) {
        for (let j = i + 1; j < frames.length; j++) {
          const p = frames[i];
          const q = frames[j];
          const overlaps =
            p.x < q.x + q.width && q.x < p.x + p.width && p.y < q.y + q.height && q.y < p.y + p.height;
          assert.ok(!overlaps, `${nameOf(p.window)} overlaps ${nameOf(q.window)}`);
        }
      }
    });

    it("leafRect and splitNodeRect agree with flattenToFrames", () => {
      const [a, b, c] = windows("a", "b", "c");
      const inner = split("horizontal", 0.25, leaf(b), leaf(c));
      const root = split("vertical", 0.5, leaf(a), inner);
      assert.deepEqual(splitNodeRect(root, inner, WA)?.toRect(), { x: 960, y: 0, width: 960, height: 1080 });
      const cLeaf = findLeaf(root, c)!;
      assert.deepEqual(leafRect(root, cLeaf, WA)?.toRect(), { x: 960, y: 270, width: 960, height: 810 });
    });

    it("findLargestLeaf breaks area ties toward the top-left", () => {
      const [a, b, c, d] = windows("a", "b", "c", "d");
      const root = split(
        "vertical",
        0.5,
        split("horizontal", 0.5, leaf(a), leaf(b)),
        split("horizontal", 0.5, leaf(c), leaf(d)),
      );
      assert.equal(nameOf(findLargestLeaf(root, WA).leaf.window), "a");
    });

    it("findNearestWindow picks the tile whose centre is closest", () => {
      const [a, b] = windows("a", "b");
      const root = split("vertical", 0.5, leaf(a), leaf(b));
      assert.equal(nameOf(findNearestWindow(root, { x: 1500, y: 100, width: 200, height: 200 }, WA)), "b");
    });

    it("extractWindows lists leaves depth-first, left to right", () => {
      const [a, b, c] = windows("a", "b", "c");
      const root = split("vertical", 0.5, split("horizontal", 0.5, leaf(a), leaf(b)), leaf(c));
      assert.deepEqual(extractWindows(root).map(nameOf), ["a", "b", "c"]);
      assert.deepEqual(extractWindows(null), []);
    });
  });

  describe("findWindowInDirection", () => {
    // Dwindle-like layout on 1920x1080:
    //   +------+------+
    //   |      |  b   |
    //   |  a   +--+---+
    //   |      |c | d |
    //   +------+--+---+
    const [a, b, c, d] = windows("a", "b", "c", "d");
    const root = split(
      "vertical",
      0.5,
      leaf(a),
      split("horizontal", 0.5, leaf(b), split("vertical", 0.5, leaf(c), leaf(d))),
    );
    const frames = flattenToFrames(root, WA);
    const go = (from: typeof a, dir: "left" | "right" | "up" | "down"): string | null =>
      nameOf(findWindowInDirection(frames, from, dir));

    it("moves between neighbours in all four directions", () => {
      assert.equal(go(c, "right"), "d");
      assert.equal(go(d, "left"), "c");
      assert.equal(go(c, "up"), "b");
      assert.equal(go(b, "down"), "c");
      assert.equal(go(c, "left"), "a");
    });

    it("returns null at the boundary, with no wrap-around", () => {
      assert.equal(go(a, "left"), null);
      assert.equal(go(a, "up"), null);
      assert.equal(go(a, "down"), null);
      assert.equal(go(d, "right"), null);
      assert.equal(go(b, "up"), null);
    });

    it("prefers the nearest centre along the direction", () => {
      // a -> right: c's centre (x 1200) is nearer than b's (x 1440).
      assert.equal(go(a, "right"), "c");
      assert.equal(go(d, "up"), "b");
    });

    it("breaks a full tie (same distance, same offset) toward the top-left", () => {
      // b's centre is at x 1440; c's (1200) and d's (1680) are both 240px
      // off it and equally far below, so only the final x tie-break decides.
      assert.equal(go(b, "down"), "c");
    });

    it("rejects a tile that only touches the source's edge (PR-07 overlap gate)", () => {
      // In a 2x2 grid, w's real neighbours are x (right) and y (below).
      const [w, x, y, z] = windows("w", "x", "y", "z");
      const grid: WindowFrame[] = [
        { window: w, x: 0, y: 0, width: 100, height: 100 },
        { window: x, x: 100, y: 0, width: 100, height: 100 },
        { window: y, x: 0, y: 100, width: 100, height: 100 },
        { window: z, x: 100, y: 100, width: 100, height: 100 },
      ];
      assert.equal(nameOf(findWindowInDirection(grid, w, "right")), "x");
      assert.equal(nameOf(findWindowInDirection(grid, w, "down")), "y");
      // A tile entirely below-right that merely touches at an edge line.
      const offset: WindowFrame[] = [
        { window: w, x: 0, y: 0, width: 100, height: 100 },
        { window: z, x: 100, y: 100, width: 100, height: 100 },
      ];
      assert.equal(findWindowInDirection(offset, w, "right"), null);
      assert.equal(findWindowInDirection(offset, w, "down"), null);
    });

    it("works across monitors in global coordinates", () => {
      const [left, right] = windows("left", "right");
      const twoMonitors: WindowFrame[] = [
        { window: left, x: 0, y: 32, width: 1920, height: 1048 },
        { window: right, x: 1920, y: 0, width: 1920, height: 1080 },
      ];
      assert.equal(nameOf(findWindowInDirection(twoMonitors, left, "right")), "right");
      assert.equal(nameOf(findWindowInDirection(twoMonitors, right, "left")), "left");
    });

    it("returns null for a window not in the frames", () => {
      assert.equal(findWindowInDirection(frames, fakeWindow("stranger"), "left"), null);
    });
  });
});
