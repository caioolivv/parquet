// SPDX-License-Identifier: GPL-3.0-or-later

import { extractWindows, type LeafNode, type SplitNode, type TreeNode } from "./LayoutTree.js";
import type { MetaWindow, SplitAxis, WindowId } from "./types.js";

// A layout tree as plain data, its windows by id: what is kept of it while
// the shell turns the extension off and straight back on.
export type SavedNode =
  | { kind: "split"; axis: SplitAxis; ratio: number; first: SavedNode; second: SavedNode }
  // `stack`: every member, in its order, `window` (the one shown) among them.
  | { kind: "leaf"; window: WindowId; stack?: WindowId[] };

export function saveTree(root: TreeNode, idOf: (window: MetaWindow) => WindowId): SavedNode {
  if (root.kind === "leaf") {
    const window = idOf(root.window);
    return root.stack ? { kind: "leaf", window, stack: root.stack.map(idOf) } : { kind: "leaf", window };
  }
  return {
    kind: "split",
    axis: root.axis,
    ratio: root.ratio,
    first: saveTree(root.first, idOf),
    second: saveTree(root.second, idOf),
  };
}

// The tree again, with the windows `windowOf` still gives. One it does not
// give is left out as removeWindow takes a window out: its sibling takes the
// split's place, and a stack shows the member after it (before it, if it was
// last). Null when no window is left.
export function loadTree(saved: SavedNode, windowOf: (id: WindowId) => MetaWindow | null): TreeNode | null {
  if (saved.kind === "leaf") return loadLeaf(saved, windowOf);
  const first = loadTree(saved.first, windowOf);
  const second = loadTree(saved.second, windowOf);
  if (!first || !second) return first ?? second;
  const split: SplitNode = {
    kind: "split",
    axis: saved.axis,
    ratio: saved.ratio,
    first,
    second,
    parent: null,
  };
  first.parent = split;
  second.parent = split;
  return split;
}

function loadLeaf(
  saved: Extract<SavedNode, { kind: "leaf" }>,
  windowOf: (id: WindowId) => MetaWindow | null,
): LeafNode | null {
  const ids = saved.stack ?? [saved.window];
  const found = ids.map((id) => windowOf(id));
  const members = found.filter((w): w is MetaWindow => w !== null);
  if (members.length === 0) return null;
  const at = ids.indexOf(saved.window);
  const shown =
    found[at] ?? found.slice(at + 1).find((w): w is MetaWindow => w !== null) ?? members[members.length - 1];
  const leaf: LeafNode = { kind: "leaf", window: shown, parent: null };
  if (members.length > 1) leaf.stack = members;
  return leaf;
}

// The node of `root` that holds exactly `windows`, a stack's hidden members
// included, or null. A node's windows name it: no two nodes hold the same.
export function nodeHolding(root: TreeNode, windows: readonly MetaWindow[]): TreeNode | null {
  const held = extractWindows(root);
  if (held.length === windows.length && held.every((w) => windows.includes(w))) return root;
  if (root.kind === "leaf" || !held.some((w) => windows.includes(w))) return null;
  return nodeHolding(root.first, windows) ?? nodeHolding(root.second, windows);
}
