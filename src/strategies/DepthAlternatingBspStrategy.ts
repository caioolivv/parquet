import { Coordinate } from "../Coordinate.js";
import type { MetaWindow, SplitAxis, WindowFrame, WorkAreaRect } from "../types.js";
import type { TreeNode } from "../LayoutTree.js";
import { extractWindows, flattenToFrames, makeLeaf, removeWindow } from "../LayoutTree.js";
import type { LayoutStrategy } from "./LayoutStrategy.js";

// Builds a depth-alternating BSP tree from an ordered list of windows.
// Mirrors the original LayoutEngine algorithm: 50/50 pixel splits, axis alternates each depth.
function buildTree(windows: MetaWindow[], workArea: WorkAreaRect): TreeNode | null {
  if (windows.length === 0) return null;

  const root = Coordinate.fromRect(workArea);
  const rootAxis: SplitAxis = root.width >= root.height ? "vertical" : "horizontal";

  const build = (slice: MetaWindow[], depth: number): TreeNode => {
    if (slice.length === 1) {
      return makeLeaf(slice[0]);
    }

    const axis: SplitAxis =
      depth % 2 === 0
        ? rootAxis
        : rootAxis === "vertical"
          ? "horizontal"
          : "vertical";

    const firstCount = Math.floor(slice.length / 2);
    const firstSlice = slice.slice(0, firstCount);
    const secondSlice = slice.slice(firstCount);

    const firstChild = build(firstSlice, depth + 1);
    const secondChild = build(secondSlice, depth + 1);

    const splitNode: TreeNode = {
      kind: "split",
      axis,
      ratio: 0.5,
      first: firstChild,
      second: secondChild,
      parent: null,
    };
    firstChild.parent = splitNode as import("../LayoutTree.js").SplitNode;
    secondChild.parent = splitNode as import("../LayoutTree.js").SplitNode;
    return splitNode;
  };

  return build(windows, 0);
}

export class DepthAlternatingBspStrategy implements LayoutStrategy {
  insert(
    root: TreeNode | null,
    window: MetaWindow,
    _focused: MetaWindow | null,
    workArea: WorkAreaRect,
  ): TreeNode {
    const windows = extractWindows(root);
    if (!windows.includes(window)) {
      windows.push(window);
    }
    return buildTree(windows, workArea) ?? makeLeaf(window);
  }

  remove(root: TreeNode | null, window: MetaWindow): TreeNode | null {
    if (!root) return null;
    return removeWindow(root, window);
  }

  flatten(root: TreeNode | null, workArea: WorkAreaRect): WindowFrame[] {
    return flattenToFrames(root, workArea);
  }
}
