// SPDX-License-Identifier: GPL-3.0-or-later

import { applyGaps } from "./LayoutEngine.js";
import { extractWindows, flattenToFrames, membersOf, splitNodeRect, stackLeaves, type SplitNode, type TreeNode } from "./LayoutTree.js";
import { clampRatio, ratioBounds, type MinFrameSize } from "./MinSize.js";
import type { MetaWindow, WorkAreaRect } from "./types.js";

// Re-fitting split ratios after a change that moves windows between tiles or
// changes a tile's shape without a resize (PR-55): an orientation flip, a
// swap. Those carry each ratio over unchanged, so a window can be handed a
// tile smaller than its minimum size. Its client refuses it and the window is
// drawn over its neighbour.
//
// refit() moves the splits the change touched just far enough for every
// window to fit, and reports when no position does, so that the caller can
// undo the change instead.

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
// of a stack is measured against the stack's tile (PR-39), the hidden ones
// too, since cycling shows any of them there. The bar along the top is
// counted by `env.minSize`, as for the bounds.
export function measureOverflow(
  trees: Iterable<FitTree>,
  env: FitEnv,
): Map<MetaWindow, Overflow> {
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

// Moves the given splits' ratios, within PR-36's minimum-size bounds, so the
// windows fit their tiles. Returns true when no window overflows by more than
// it did in `before` (measured with measureOverflow on the trees as they were
// before the change). Otherwise restores every ratio it moved and returns
// false.
//
// The bounds depend on one another: a split's span comes from its ancestors'
// ratios, and its bounds from its children's minimum spans, which for a child
// along the same axis depend on that child's own ratio (MinSize's share
// term). So the splits are clamped top-down, repeatedly, until nothing moves,
// and the result is judged on the real frames rather than on the bounds.
//
// "No worse" rather than "no overflow": a window that already overflows (one
// that opened into a tile too small for it, PR-35) must not make every later
// change in its tree impossible, while a change must never be what makes a
// window overflow.
//
// "No worse" is only how the result is judged, not what the clamp aims for:
// each split is moved toward a full fit. Where a window already overflowed
// and no position makes it fit, its split stays put (clampRatio's lo > hi),
// so the change can be refused even though some other position would have
// left nothing worse. That is a refusal, never an overlap, and it only
// happens in a layout that already overflowed (PR-35's territory). The
// converse also holds: a touched split, the ancestor of a swapped leaf say,
// moves toward fitting a window that overflowed before the change, so a swap
// can widen a neighbour that never fit.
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
        // the child's own bounds, from this split's current span, are
        // infeasible too: neither would move, though a fitting layout exists
        // (V(a, H@0.65(b, c)) flipped, all at 300px). When the child is one
        // refit may move as well, size this split for both of the child's
        // sides end to end instead; the child then fits itself into the span
        // it is given. Only on infeasibility, so splits whose bounds already
        // hold keep their ratios exactly as before.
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

// What fitInsertion did.
// "Every window" here means the windows the insert touched: the new one and
// those in the tile it split.
//   "fits":      every window already fitted; nothing changed.
//   "refit":     the inserted leaf's ancestors moved and every window fits.
//   "flipped":   only stacking the inserted leaf the other way fits; done.
//   "overflows": no split position or axis fits every window. The ancestors
//                moved as far as they could without any window overflowing
//                by more than it did right after the insert; the axis is
//                left as the strategy chose it.
export type InsertionFit = "fits" | "refit" | "flipped" | "overflows";

// Makes room for a window just inserted next to a tile (PR-35(a)). The
// insert halves a tile, so either side can be handed less than its minimum:
// the new window, as for a 1200px-minimum window opening into a 948px half,
// or the window it split. Unlike PR-55's changes, an insert cannot be
// refused, so this only ever makes things better:
//
//   1. refit() the leaf's ancestors, judged against the tree as the insert
//      left it, so no window ends up overflowing more than it did then.
//   2. If some window still overflows, flip the split the insert created
//      (stack instead of side by side, or the reverse) and re-fit the splits
//      around it. Kept only if every window then fits: a flip that merely
//      trades one overflow for another is not a better layout, only a
//      different one from what the strategy picked.
//   3. Otherwise leave it. The caller's relayout keeps an overflowing window
//      on its own monitor (containFrame).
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
