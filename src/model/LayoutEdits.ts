// SPDX-License-Identifier: GPL-3.0-or-later

import {
  detachLeaf,
  findLeaf,
  insertNextTo,
  type LeafNode,
  makeLeaf,
  membersOf,
  reattach,
  type SplitNode,
  stackInto,
  swapWindowsInTrees,
  type TreeNode,
} from "./LayoutTree.js";
import { Logger } from "./Logger.js";
import { ancestorSplits, type FitEnv, type FitTree, measureOverflow, refit, worsened } from "./Refit.js";
import type { MetaWindow, SplitAxis, WorkAreaRect } from "./types.js";

// The layout changes a user asks for, from the keyboard or with a drop. Each
// moves the splits it touches just far enough for every window's minimum
// size to fit, or is undone exactly and refused: the command does nothing
// rather than leave a window drawn over its neighbor.

const log = new Logger("LayoutEdits");

// What fitting one workspace's trees needs.
export interface EditScope {
  workspaceId: number;
  monitorCount: number;
  workAreaFor: (monitorIndex: number) => WorkAreaRect;
  fit: FitEnv;
  onRefused?: () => void;
}

// The trees of the scope's workspace, by monitor. LayoutModel, which owns
// them, is the only caller of these edits and hands its own trees in.
export interface EditTrees {
  treeFor: (monitorIndex: number) => TreeNode | null;
  setTree: (monitorIndex: number, root: TreeNode | null) => void;
  removeWindow: (window: MetaWindow) => void;
}

// The trees of `monitors`, read when called: an edit can replace a root.
function treesOf(held: EditTrees, scope: EditScope, monitors: number[]): () => FitTree[] {
  return () =>
    [...new Set(monitors)].flatMap((m) => {
      const root = held.treeFor(m);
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
  if (
    !refit(
      after.map((t) => ({ ...t, splits })),
      scope.fit,
      before,
    )
  )
    return false;
  splits.forEach((split, i) => {
    if (split.ratio !== carried[i]) {
      log.debug(
        "%s: %s split ratio %s -> %s to fit minimum sizes",
        what,
        split.axis,
        carried[i].toFixed(3),
        split.ratio.toFixed(3),
      );
    }
  });
  return true;
}

// The windows a refused edit would have pushed further over their tiles.
function overflowing(before: ReturnType<typeof measureOverflow>, after: FitTree[], scope: EditScope): string {
  return worsened(before, measureOverflow(after, scope.fit))
    .map((w) => w.get_title() ?? "?")
    .join(", ");
}

// Where `window` is tiled on the workspace; nulls for a floating window.
function sourceOf(
  held: EditTrees,
  scope: EditScope,
  window: MetaWindow,
): { monitor: number | null; leaf: LeafNode | null } {
  for (let m = 0; m < scope.monitorCount; m += 1) {
    const tree = held.treeFor(m);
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
  held: EditTrees,
  scope: EditScope,
  what: string,
  monitors: number[],
  change: () => SplitNode[],
  revert: () => void,
): boolean {
  const trees = treesOf(held, scope, monitors);
  const before = measureOverflow(trees(), scope.fit);
  const splits = [...new Set(change())];
  const after = trees();
  if (refitAfter(what, after, splits, scope, before)) return true;
  // refit() has put the ratios back but the change itself is still in
  // place: name the windows it would have pushed over before undoing it.
  const names = overflowing(before, after, scope);
  revert();
  log.debug(
    "refused %s: no split position fits every window's minimum size (would overflow: %s)",
    what,
    names,
  );
  scope.onRefused?.();
  return false;
}

// Swaps two windows' tiles, which may be on different monitors, each tree
// refit against its own work area. False, with nothing changed, when either
// window is not in a tree or the swap is refused.
export function trySwap(
  held: EditTrees,
  scope: EditScope,
  what: string,
  a: MetaWindow,
  b: MetaWindow,
): boolean {
  const trees: Array<TreeNode | null> = [];
  const monitors: number[] = [];
  for (let m = 0; m < scope.monitorCount; m += 1) {
    const tree = held.treeFor(m);
    trees.push(tree);
    if (tree && (findLeaf(tree, a) || findLeaf(tree, b))) monitors.push(m);
  }
  let leaves: TreeNode[] = [];
  return (
    tryLayoutChange(
      held,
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
    ) && leaves.length > 0
  );
}

// Moves `window` (tiled anywhere on the workspace, or floating) into a new
// split beside `target`'s tile on `targetMon`, on the side the user chose.
// Unlike an automatic placement, the split is never flipped: the user picked
// the side, and a drop's preview showed it. When nothing fits, the window's
// old place is put back, ratios and all, and false is returned.
export function tryInsertNextTo(
  held: EditTrees,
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
  const targetTreeBefore = held.treeFor(targetMon);
  const targetLeaf = targetTreeBefore ? findLeaf(targetTreeBefore, target) : null;
  if (!targetLeaf) return false;

  const source = sourceOf(held, scope, window);
  const sourceLeaf = source.leaf;
  const oldParent = sourceLeaf?.parent ?? null;
  // A window leaving a stack leaves the stack's leaf in place: undone by
  // putting it back in the stack as it was.
  const oldStack = sourceLeaf?.stack ? { members: [...sourceLeaf.stack], shown: sourceLeaf.window } : null;
  const trees = treesOf(held, scope, source.monitor === null ? [targetMon] : [source.monitor, targetMon]);
  const before = measureOverflow(trees(), scope.fit);

  held.removeWindow(window);
  const targetTree = held.treeFor(targetMon);
  const undoRemove = (): void => {
    if (source.monitor === null || !sourceLeaf) return;
    if (oldStack) {
      sourceLeaf.stack = oldStack.members;
      sourceLeaf.window = oldStack.shown;
      return;
    }
    held.setTree(source.monitor, oldParent ? reattach(sourceLeaf, oldParent) : sourceLeaf);
  };
  if (!targetTree) {
    undoRemove();
    return false;
  }
  const newLeaf = makeLeaf(window);
  held.setTree(targetMon, insertNextTo(targetTree, targetLeaf, newLeaf, axis, 0.5, place));

  const after = trees();
  if (refitAfter(what, after, ancestorSplits(newLeaf), scope, before)) return true;
  const names = overflowing(before, after, scope);
  held.removeWindow(window);
  undoRemove();
  log.debug(
    "refused %s: no room for %s %s %s (would overflow: %s)",
    what,
    window.get_title() ?? "unknown",
    place,
    target.get_title() ?? "unknown",
    names,
  );
  scope.onRefused?.();
  return false;
}

// Transfers an entire tile, including its stack, beside another tile or onto
// an empty monitor. Keep the original leaf so its stack identity survives.
export function tryMoveLeaf(
  held: EditTrees,
  scope: EditScope,
  what: string,
  window: MetaWindow,
  targetMon: number,
  insertion: { target: MetaWindow; axis: SplitAxis; place: "before" | "after" } | null,
): boolean {
  const { monitor: sourceMon, leaf } = sourceOf(held, scope, window);
  if (sourceMon === null || !leaf) return false;
  const sourceTree = held.treeFor(sourceMon)!;
  const targetTree = held.treeFor(targetMon);
  const target = insertion && targetTree ? findLeaf(targetTree, insertion.target) : null;
  if (insertion ? !target || target === leaf : targetTree !== null) return false;
  const oldParent = leaf.parent;
  const trees = treesOf(held, scope, [sourceMon, targetMon]);
  const before = measureOverflow(trees(), scope.fit);

  held.setTree(sourceMon, detachLeaf(sourceTree, leaf));
  const root =
    target && insertion
      ? insertNextTo(held.treeFor(targetMon), target, leaf, insertion.axis, 0.5, insertion.place)
      : leaf;
  held.setTree(targetMon, root);
  const after = trees();
  if (refitAfter(what, after, ancestorSplits(leaf), scope, before)) return true;

  const names = overflowing(before, after, scope);
  held.setTree(targetMon, detachLeaf(root, leaf));
  held.setTree(sourceMon, oldParent ? reattach(leaf, oldParent) : leaf);
  log.debug("refused %s: no room for tile (would overflow: %s)", what, names);
  scope.onRefused?.();
  return false;
}

// Puts `window` in a stack with `target`, a tiled window on `targetMon`,
// shown there. Joining shrinks the tile twice (the window takes the target's
// tile, the strip takes its height), so it is refit as any move is. Returns
// the stack's leaf, or null, with nothing changed, when nothing fits or the
// two already share a tile.
export function tryStackOnto(
  held: EditTrees,
  scope: EditScope,
  what: string,
  window: MetaWindow,
  targetMon: number,
  target: MetaWindow,
): LeafNode | null {
  const targetTree = held.treeFor(targetMon);
  // Resolved before the removal, which leaves the target's leaf in place.
  const targetLeaf = targetTree ? findLeaf(targetTree, target) : null;
  if (!targetLeaf || targetLeaf === (targetTree && findLeaf(targetTree, window))) return null;

  // Where the window comes from, to put it back if it does not fit: a
  // floating window is in no tree.
  const { monitor: sourceMon, leaf: sourceLeaf } = sourceOf(held, scope, window);
  const oldParent = sourceLeaf?.parent ?? null;
  const oldStack = sourceLeaf?.stack ? { members: [...sourceLeaf.stack], shown: sourceLeaf.window } : null;
  const oldTarget = { stack: targetLeaf.stack ? [...targetLeaf.stack] : undefined, shown: targetLeaf.window };
  const trees = treesOf(held, scope, sourceMon === null ? [targetMon] : [sourceMon, targetMon]);
  const before = measureOverflow(trees(), scope.fit);

  held.removeWindow(window);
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
      held.setTree(sourceMon, oldParent ? reattach(sourceLeaf, oldParent) : sourceLeaf);
    }
  }
  log.debug(
    "refused %s: no room for %s in %s's stack (would overflow: %s)",
    what,
    window.get_title() ?? "unknown",
    target.get_title() ?? "unknown",
    names,
  );
  scope.onRefused?.();
  return null;
}

// Joins two tiles without changing the order or shown member of the source stack.
export function tryStackLeafOnto(
  held: EditTrees,
  scope: EditScope,
  what: string,
  window: MetaWindow,
  targetMon: number,
  target: MetaWindow,
): boolean {
  const { monitor: sourceMon, leaf: source } = sourceOf(held, scope, window);
  const targetTree = held.treeFor(targetMon);
  const dest = targetTree ? findLeaf(targetTree, target) : null;
  if (sourceMon === null || !source?.stack || !dest || source === dest) return false;
  const parent = source.parent;
  const oldStack = dest.stack;
  const oldShown = dest.window;
  const trees = treesOf(held, scope, [sourceMon, targetMon]);
  const before = measureOverflow(trees(), scope.fit);

  held.setTree(sourceMon, detachLeaf(held.treeFor(sourceMon)!, source));
  dest.stack = [...membersOf(dest), ...source.stack];
  dest.window = source.window;
  if (refitAfter(what, trees(), ancestorSplits(dest), scope, before)) return true;

  if (oldStack) dest.stack = oldStack;
  else delete dest.stack;
  dest.window = oldShown;
  held.setTree(sourceMon, parent ? reattach(source, parent) : source);
  log.debug("refused %s: no room for stack", what);
  scope.onRefused?.();
  return false;
}
