// SPDX-License-Identifier: GPL-3.0-or-later

import type { MetaWindow, WindowFrame, WorkAreaRect } from "../types.js";
import type { TreeNode } from "../LayoutTree.js";

export interface LayoutStrategy {
  insert(
    root: TreeNode | null,
    window: MetaWindow,
    focused: MetaWindow | null,
    workArea: WorkAreaRect,
  ): TreeNode;
  remove(root: TreeNode | null, window: MetaWindow): TreeNode | null;
  flatten(root: TreeNode | null, workArea: WorkAreaRect): WindowFrame[];
}
