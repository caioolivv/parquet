// SPDX-License-Identifier: GPL-3.0-or-later

import type { LayoutModel } from "./LayoutModel.js";
import {
  findLeaf,
  insertNextTo,
  makeLeaf,
  reattach,
  stackInto,
  swapWindowsInTrees,
  type LeafNode,
  type SplitNode,
  type TreeNode,
} from "./LayoutTree.js";
import { Logger } from "./Logger.js";
import { ancestorSplits, measureOverflow, refit, worsened, type FitEnv, type FitTree } from "./Refit.js";
import type { MetaWindow, SplitAxis, WorkAreaRect } from "./types.js";

// The layout changes a user asks for, from the keyboard or with a drop. Each
// moves the splits it touches just far enough for every window's minimum
// size to fit, or is undone exactly and refused: the command does nothing
// rather than leave a window drawn over its neighbour.

const log = new Logger("LayoutEdits");

// The trees of one workspace, and what fitting them needs.
export interface EditScope {
  model: LayoutModel;
  workspaceId: number;
  monitorCount: number;
  workAreaFor: (monitorIndex: number) => WorkAreaRect;
  fit: FitEnv;
}

// The trees of `monitors`, read when called: an edit can replace a root.
function treesOf(scope: EditScope, monitors: number[]): () => FitTree[] {
  return () =>
    [...new Set(monitors)].flatMap((m) => {
      const root = scope.model.treeFor(scope.workspaceId, m);
      return root ? [{ root, workArea: scope.workAreaFor(m) }] : [];
    });
}

// Refits `splits` after an edit; false, with their ratios put back, when no
// position fits without some window overflowing more than `before`.
function refitAfter(
  what: string,
  after: FitTree[],
  splits: SplitNode[],
  scope: EditScope,
  before: ReturnType<typeof measureOverflow>,
): boolean {
  const carried = splits.map((split) => split.ratio);
  if (!refit(after.map((t) => ({ ...t, splits })), scope.fit, before)) return false;
  splits.forEach((split, i) => {
    if (split.ratio !== carried[i]) {
      log.debug("%s: %s split ratio %s -> %s to fit minimum sizes",
        what, split.axis, carried[i].toFixed(3), split.ratio.toFixed(3));
    }
  });
  return true;
}

// The windows a refused edit would have pushed further over their tiles.
function overflowing(before: ReturnType<typeof measureOverflow>, after: FitTree[], scope: EditScope): string {
  return worsened(before, measureOverflow(after, scope.fit)).map((w) => w.get_title() ?? "?").join(", ");
}

// Where `window` is tiled on the workspace; nulls for a floating window.
function sourceOf(scope: EditScope, window: MetaWindow): { monitor: number | null; leaf: LeafNode | null } {
  for (let m = 0; m < scope.monitorCount; m += 1) {
    const tree = scope.model.treeFor(scope.workspaceId, m);
    const leaf = tree ? findLeaf(tree, window) : null;
    if (leaf) return { monitor: m, leaf };
  }
  return { monitor: null, leaf: null };
}

// Applies a change that can hand a window a tile smaller than its minimum
// size without resizing anything (an orientation flip, a swap), then refits
// the splits it returns. When nothing fits, the change is undone with
// `revert` and false is returned. `monitors` are those whose trees the
// change touches; it must not replace their roots.
export function tryLayoutChange(
  scope: EditScope,
  what: string,
  monitors: number[],
  change: () => SplitNode[],
  revert: () => void,
): boolean {
  const trees = treesOf(scope, monitors);
  const before = measureOverflow(trees(), scope.fit);
  const splits = [...new Set(change())];
  const after = trees();
  if (refitAfter(what, after, splits, scope, before)) return true;
  // refit() has put the ratios back but the change itself is still in
  // place: name the windows it would have pushed over before undoing it.
  const names = overflowing(before, after, scope);
  revert();
  log.debug("refused %s: no split position fits every window's minimum size (would overflow: %s)", what, names);
  return false;
}

// Swaps two windows' tiles, which may be on different monitors, each tree
// refit against its own work area. False, with nothing changed, when either
// window is not in a tree or the swap is refused.
export function trySwap(scope: EditScope, what: string, a: MetaWindow, b: MetaWindow): boolean {
  const trees: Array<TreeNode | null> = [];
  const monitors: number[] = [];
  for (let m = 0; m < scope.monitorCount; m += 1) {
    const tree = scope.model.treeFor(scope.workspaceId, m);
    trees.push(tree);
    if (tree && (findLeaf(tree, a) || findLeaf(tree, b))) monitors.push(m);
  }
  let leaves: TreeNode[] = [];
  return tryLayoutChange(
    scope,
    what,
    monitors,
    () => {
      if (!swapWindowsInTrees(trees, a, b)) return [];
      leaves = trees.flatMap((t) => {
        if (!t) return [];
        return [findLeaf(t, a), findLeaf(t, b)].filter((l): l is NonNullable<typeof l> => l !== null);
      });
      return leaves.flatMap((leaf) => ancestorSplits(leaf));
    },
    () => {
      if (leaves.length > 0) swapWindowsInTrees(trees, a, b);
    },
  ) && leaves.length > 0;
}

// Moves `window` (tiled anywhere on the workspace, or floating) into a new
// split beside `target`'s tile on `targetMon`, on the side the user chose.
// Unlike an automatic placement, the split is never flipped: the user picked
// the side, and a drop's preview showed it. When nothing fits, the window's
// old place is put back, ratios and all, and false is returned.
export function tryInsertNextTo(
  scope: EditScope,
  what: string,
  window: MetaWindow,
  targetMon: number,
  target: MetaWindow,
  axis: SplitAxis,
  place: "before" | "after",
): boolean {
  // The target's leaf survives the window's removal, even from the same
  // tree, so it is found first: a target gone meanwhile changes nothing.
  const targetTreeBefore = scope.model.treeFor(scope.workspaceId, targetMon);
  const targetLeaf = targetTreeBefore ? findLeaf(targetTreeBefore, target) : null;
  if (!targetLeaf) return false;

  const source = sourceOf(scope, window);
  const sourceLeaf = source.leaf;
  const oldParent = sourceLeaf?.parent ?? null;
  // A window leaving a stack leaves the stack's leaf in place: undone by
  // putting it back in the stack as it was.
  const oldStack = sourceLeaf?.stack ? { members: [...sourceLeaf.stack], shown: sourceLeaf.window } : null;
  const trees = treesOf(scope, source.monitor === null ? [targetMon] : [source.monitor, targetMon]);
  const before = measureOverflow(trees(), scope.fit);

  scope.model.removeWindow(window);
  const targetTree = scope.model.treeFor(scope.workspaceId, targetMon);
  const undoRemove = (): void => {
    if (source.monitor === null || !sourceLeaf) return;
    if (oldStack) {
      sourceLeaf.stack = oldStack.members;
      sourceLeaf.window = oldStack.shown;
      return;
    }
    scope.model.setTree(scope.workspaceId, source.monitor, oldParent ? reattach(sourceLeaf, oldParent) : sourceLeaf);
  };
  if (!targetTree) {
    undoRemove();
    return false;
  }
  const newLeaf = makeLeaf(window);
  scope.model.setTree(scope.workspaceId, targetMon, insertNextTo(targetTree, targetLeaf, newLeaf, axis, 0.5, place));

  const after = trees();
  if (refitAfter(what, after, ancestorSplits(newLeaf), scope, before)) return true;
  const names = overflowing(before, after, scope);
  scope.model.removeWindow(window);
  undoRemove();
  log.debug(
    "refused %s: no room for %s %s %s (would overflow: %s)",
    what, window.get_title() ?? "unknown", place, target.get_title() ?? "unknown", names,
  );
  return false;
}

// Puts `window` in a stack with `target`, a tiled window on `targetMon`: it
// leaves its own tile and joins `target`'s, shown there. Joining shrinks the
// tile twice over, as the window takes the target's tile and the strip takes
// its height off both, so it is refit as any move is. Returns the stack's
// leaf, or null, with nothing changed, when nothing fits or the two already
// share a tile.
export function tryStackOnto(
  scope: EditScope,
  what: string,
  window: MetaWindow,
  targetMon: number,
  target: MetaWindow,
): LeafNode | null {
  const targetTree = scope.model.treeFor(scope.workspaceId, targetMon);
  // Resolved before the removal, which leaves the target's leaf in place.
  const targetLeaf = targetTree ? findLeaf(targetTree, target) : null;
  if (!targetLeaf || targetLeaf === (targetTree && findLeaf(targetTree, window))) return null;

  // Where the window comes from, to put it back if it does not fit: a
  // floating window is in no tree.
  const { monitor: sourceMon, leaf: sourceLeaf } = sourceOf(scope, window);
  const oldParent = sourceLeaf?.parent ?? null;
  const oldStack = sourceLeaf?.stack ? { members: [...sourceLeaf.stack], shown: sourceLeaf.window } : null;
  const oldTarget = { stack: targetLeaf.stack ? [...targetLeaf.stack] : undefined, shown: targetLeaf.window };
  const trees = treesOf(scope, sourceMon === null ? [targetMon] : [sourceMon, targetMon]);
  const before = measureOverflow(trees(), scope.fit);

  scope.model.removeWindow(window);
  stackInto(targetLeaf, window);

  const after = trees();
  if (refitAfter(what, after, ancestorSplits(targetLeaf), scope, before)) return targetLeaf;
  const names = overflowing(before, after, scope);
  targetLeaf.window = oldTarget.shown;
  if (oldTarget.stack) targetLeaf.stack = oldTarget.stack;
  else delete targetLeaf.stack;
  if (sourceMon !== null && sourceLeaf) {
    if (oldStack) {
      sourceLeaf.stack = oldStack.members;
      sourceLeaf.window = oldStack.shown;
    } else {
      scope.model.setTree(scope.workspaceId, sourceMon, oldParent ? reattach(sourceLeaf, oldParent) : sourceLeaf);
    }
  }
  log.debug(
    "refused %s: no room for %s in %s's stack (would overflow: %s)",
    what, window.get_title() ?? "unknown", target.get_title() ?? "unknown", names,
  );
  return null;
}
