// SPDX-License-Identifier: GPL-3.0-or-later

import {
  findLargestLeaf,
  findLeaf,
  insertNextTo,
  leafRect,
  makeLeaf,
  type TreeNode,
} from "./LayoutTree.js";
import type { MetaWindow, SplitAxis, WorkAreaRect } from "./types.js";

// Merges `orphans` (in order) into `targetTree`, returning the new root.
//   1. Surviving windows keep their top-left anchor: they always end up the
//      `first` child of any new split.
//   2. The first orphan goes into the tile with the largest area, ties broken
//      by top-left preference (the root if `targetTree` is null).
//   3. Each later orphan clusters into the previous orphan's tile, split
//      vertically (orphan goes right) when the tile is square or wider, else
//      horizontally.
// `stacks` gives the members of each orphan that showed a stack: its tile is a
// stack again. Hidden members are not in `orphans`; they follow it.
export function mergeOrphansIntoTree(
  targetTree: TreeNode | null,
  orphans: MetaWindow[],
  workArea: WorkAreaRect,
  stacks?: ReadonlyMap<MetaWindow, MetaWindow[]>,
): TreeNode | null {
  let root: TreeNode | null = targetTree;
  let prevOrphanLeaf: ReturnType<typeof makeLeaf> | null = null;

  for (const window of orphans) {
    const newLeaf = makeLeaf(window);
    const members = stacks?.get(window);
    if (members && members.length > 1 && members.includes(window)) newLeaf.stack = [...members];

    if (root === null) {
      root = newLeaf;
      prevOrphanLeaf = newLeaf;
      continue;
    }

    if (prevOrphanLeaf === null) {
      // First orphan: split the largest tile in the surviving tree.
      const { leaf, rect } = findLargestLeaf(root, workArea);
      const axis: SplitAxis = rect.width >= rect.height ? "vertical" : "horizontal";
      root = insertNextTo(root, leaf, newLeaf, axis);
    } else {
      // Subsequent orphans cluster into the previous orphan's tile.
      // findLeaf re-resolves the previous orphan inside the current root
      // (its `parent` pointer was rewritten by the prior insertNextTo).
      const target = findLeaf(root, prevOrphanLeaf.window) ?? prevOrphanLeaf;
      const rect = leafRect(root, target, workArea);
      const axis: SplitAxis = rect && rect.width >= rect.height
        ? "vertical"
        : "horizontal";
      root = insertNextTo(root, target, newLeaf, axis);
    }

    prevOrphanLeaf = newLeaf;
  }

  return root;
}
