// SPDX-License-Identifier: GPL-3.0-or-later

import type { MetaWindow, SplitAxis, WindowFrame, WorkAreaRect } from "../types.js";
import type { TreeNode } from "../LayoutTree.js";
import {
  append,
  findLeaf,
  flattenToFrames,
  insertNextTo,
  leafRect,
  makeLeaf,
  removeWindow,
} from "../LayoutTree.js";
import type { LayoutStrategy } from "./LayoutStrategy.js";

export class DwindleStrategy implements LayoutStrategy {
  insert(
    root: TreeNode | null,
    window: MetaWindow,
    focused: MetaWindow | null,
    workArea: WorkAreaRect,
  ): TreeNode {
    const newLeaf = makeLeaf(window);

    if (root === null) {
      return newLeaf;
    }

    const targetLeaf = focused ? findLeaf(root, focused) : null;

    if (!targetLeaf) {
      // No recognized focus — append after deepest-rightmost leaf
      const axis: SplitAxis = workArea.width >= workArea.height ? "vertical" : "horizontal";
      return append(root, newLeaf, axis);
    }

    const rect = leafRect(root, targetLeaf, workArea);
    // Split along the longer dimension of the focused tile.
    // "vertical" axis = left/right split; "horizontal" = top/bottom (Coordinate.ts convention).
    const axis: SplitAxis = rect
      ? rect.width >= rect.height ? "vertical" : "horizontal"
      : workArea.width >= workArea.height ? "vertical" : "horizontal";

    return insertNextTo(root, targetLeaf, newLeaf, axis);
  }

  remove(root: TreeNode | null, window: MetaWindow): TreeNode | null {
    if (!root) return null;
    return removeWindow(root, window);
  }

  flatten(root: TreeNode | null, workArea: WorkAreaRect): WindowFrame[] {
    return flattenToFrames(root, workArea);
  }
}
