// SPDX-License-Identifier: GPL-3.0-or-later

import { applyGaps } from "./Gaps.js";
import {
  extractWindows,
  flattenToFrames,
  membersOf,
  type SplitNode,
  splitNodeRect,
  stackLeaves,
  type TreeNode,
} from "./LayoutTree.js";
import { clampRatio, type MinFrameSize, ratioBounds } from "./MinSize.js";
import type { MetaWindow, WorkAreaRect } from "./types.js";

// Re-fitting split ratios after a change that moves windows between tiles or
// reshapes a tile without a resize (a flip, a swap). Those carry each ratio
// over, so a window can get a tile below its minimum. refit() moves the
// touched splits just far enough for every window to fit and reports when no
// position does, so the caller can undo the change.

export interface FitEnv {
  minSize: MinFrameSize;
  gapInner: number;
  gapOuter: number;
}

export interface FitTree {
  root: TreeNode;
  workArea: WorkAreaRect;
}

export interface RefitTree extends FitTree {
  // The splits whose ratio may move: the ones the change touched and their
  // ancestors. Any others in the tree keep their ratio.
  splits: Iterable<SplitNode>;
}

// How far, in pixels, a window's tile falls short of its minimum on each
// axis. 0 when it fits.
export interface Overflow {
  width: number;
  height: number;
}

// Each window's overflow in the given trees, from the frames LayoutApplier
// will actually send: the tree's tiles with the gaps taken off. Every member
// of a stack is measured against the stack's tile, the hidden ones
// too, since cycling shows any of them there. The bar along the top is
// counted by `env.minSize`, as for the bounds.
export function measureOverflow(trees: Iterable<FitTree>, env: FitEnv): Map<MetaWindow, Overflow> {
  const result = new Map<MetaWindow, Overflow>();
  for (const { root, workArea } of trees) {
    const stacks = new Map(stackLeaves(root).map((leaf) => [leaf.window, membersOf(leaf)]));
    const frames = applyGaps(flattenToFrames(root, workArea), workArea, env.gapInner, env.gapOuter);
    for (const frame of frames) {
      for (const window of stacks.get(frame.window) ?? [frame.window]) {
        const min = env.minSize(window);
        result.set(window, {
          width: Math.max(0, min.width - frame.width),
          height: Math.max(0, min.height - frame.height),
        });
      }
    }
  }
  return result;
}

// The windows that overflow their tile by more than they did in `before`, on
// either axis. A window not in `before` is compared against no overflow.
export function worsened(
  before: ReadonlyMap<MetaWindow, Overflow>,
  after: ReadonlyMap<MetaWindow, Overflow>,
): MetaWindow[] {
  const result: MetaWindow[] = [];
  for (const [window, now] of after) {
    const was = before.get(window) ?? { width: 0, height: 0 };
    if (now.width > was.width || now.height > was.height) result.push(window);
  }
  return result;
}

// The split itself, every split under it, and every split above it: what an
// orientation flip of `split` can change the shape of.
export function splitsAround(split: SplitNode): SplitNode[] {
  const result: SplitNode[] = [];
  const below = (node: TreeNode): void => {
    if (node.kind === "leaf") return;
    result.push(node);
    below(node.first);
    below(node.second);
  };
  below(split);
  for (let up = split.parent; up; up = up.parent) result.push(up);
  return result;
}

// Every split above `node`: all a change to what occupies `node`'s tile (a
// swap) can be made room for by. Only those: a sibling subtree beside the
// path keeps its ratio, so a skewed same-axis sibling split (V(m, H(x,
// H@0.65(b, c))) with m swapped for x) can make a swap be refused though
// moving that sibling as well would have fitted.
export function ancestorSplits(node: TreeNode): SplitNode[] {
  const result: SplitNode[] = [];
  for (let up = node.parent; up; up = up.parent) result.push(up);
  return result;
}

const MAX_PASSES = 4;

// Moves the given splits' ratios, within the minimum-size bounds, so the
// windows fit. True when no window overflows by more than it did in `before`
// (measureOverflow on the trees before the change); otherwise every moved
// ratio is restored and it returns false.
//
// The bounds depend on one another (a split's span comes from its ancestors'
// ratios, its bounds from its children's minimum spans), so the splits are
// clamped top-down until nothing moves, and the result is judged on the real
// frames. "No worse" rather than "no overflow": a window that already
// overflows must not make every later change impossible. The clamp aims for a
// full fit, so where a window already overflowed and no position fits it, its
// split stays put and the change can be refused though another position would
// have left nothing worse (a refusal, never an overlap).
export function refit(
  trees: ReadonlyArray<RefitTree>,
  env: FitEnv,
  before: ReadonlyMap<MetaWindow, Overflow>,
): boolean {
  const saved = new Map<SplitNode, number>();
  const plan = trees.map((tree) => {
    const splits = [...new Set(tree.splits)].sort((a, b) => depth(a) - depth(b));
    for (const split of splits) saved.set(split, split.ratio);
    return { tree, splits };
  });

  for (const { tree, splits } of plan) {
    const movable: ReadonlySet<SplitNode> = new Set(splits);
    for (let pass = 0; pass < MAX_PASSES; pass += 1) {
      let moved = false;
      for (const split of splits) {
        const rect = splitNodeRect(tree.root, split, tree.workArea);
        if (!rect) continue;
        const span = split.axis === "vertical" ? rect.width : rect.height;
        let bounds = ratioBounds(split, span, env.minSize, env.gapInner, env.gapOuter);
        // A same-axis child's share term can make this split infeasible while
        // the child's own bounds are too: neither would move, though a fitting
        // layout exists. When refit may move the child as well, size this
        // split for both of its sides end to end; the child then fits itself
        // into that span. Only on infeasibility, so feasible splits keep theirs.
        if (bounds.lo > bounds.hi) {
          bounds = ratioBounds(split, span, env.minSize, env.gapInner, env.gapOuter, movable);
        }
        const next = clampRatio(split.ratio, bounds);
        if (Math.abs(next - split.ratio) > 1e-9) {
          split.ratio = next;
          moved = true;
        }
      }
      if (!moved) break;
    }
  }

  if (worsened(before, measureOverflow(trees, env)).length === 0) return true;
  for (const [split, ratio] of saved) split.ratio = ratio;
  return false;
}

function depth(node: TreeNode): number {
  let d = 0;
  for (let up = node.parent; up; up = up.parent) d += 1;
  return d;
}

// What fitInsertion did, for the windows the insert touched (the new one and
// those in the tile it split):
//   "fits":      every window already fitted; nothing changed.
//   "refit":     the inserted leaf's ancestors moved and every window fits.
//   "flipped":   only stacking the inserted leaf the other way fits; done.
//   "overflows": no position or axis fits every window; the ancestors moved
//                as far as they could without overflowing more than right
//                after the insert, and the axis is as the insert chose it.
export type InsertionFit = "fits" | "refit" | "flipped" | "overflows";

// Makes room for a window just inserted next to a tile. The insert halves a
// tile, so either side can get less than its minimum (a 1200px-minimum window
// into a 948px half). An insert cannot be refused, so this only improves:
//   1. refit() the leaf's ancestors, judged against the tree as the insert
//      left it.
//   2. If a window still overflows, flip the split the insert created and
//      re-fit around it; kept only if every window then fits, since trading
//      one overflow for another is no better layout.
//   3. Otherwise leave it: the relayout keeps an overflowing window on its own
//      monitor (containFrame).
export function fitInsertion(
  root: TreeNode,
  inserted: TreeNode,
  workArea: WorkAreaRect,
  env: FitEnv,
): InsertionFit {
  const tree: FitTree = { root, workArea };
  // Only the windows the insert touched: the new one and those in the tile
  // it split. A window elsewhere that already overflowed (one contained
  // after an earlier no-fit) must not make every later insert on its
  // monitor read as a failure; refit's "no worse" already protects it.
  const touched = new Set(extractWindows(inserted.parent ?? inserted));
  const overflowing = (): boolean => {
    for (const [window, o] of measureOverflow([tree], env)) {
      if (touched.has(window) && (o.width > 0 || o.height > 0)) return true;
    }
    return false;
  };
  if (!overflowing()) return "fits";

  refit([{ ...tree, splits: ancestorSplits(inserted) }], env, measureOverflow([tree], env));
  if (!overflowing()) return "refit";

  const parent = inserted.parent;
  if (!parent) return "overflows";
  const around = splitsAround(parent);
  const saved = around.map((split) => split.ratio);
  const axis = parent.axis;
  parent.axis = axis === "vertical" ? "horizontal" : "vertical";
  parent.ratio = 0.5;
  refit([{ ...tree, splits: around }], env, measureOverflow([tree], env));
  if (!overflowing()) return "flipped";
  parent.axis = axis;
  around.forEach((split, i) => {
    split.ratio = saved[i];
  });
  return "overflows";
}
