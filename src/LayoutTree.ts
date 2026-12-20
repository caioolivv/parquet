// SPDX-License-Identifier: GPL-3.0-or-later

import { Coordinate } from "./Coordinate.js";
import type { MetaWindow, SplitAxis, WindowFrame, WorkAreaRect } from "./types.js";

export type SplitNode = {
  kind: "split";
  axis: SplitAxis;
  ratio: number;
  first: TreeNode;
  second: TreeNode;
  parent: SplitNode | null;
};

// A tile. `window` is the window shown there. A stack (PR-39) is a leaf
// holding several windows that share the tile, one shown at a time: `stack`
// lists them all, `window` among them, in the order they joined (the order
// its strip shows and the cycle keys walk), and the others are hidden. A leaf
// of one window has no `stack`, so every walker that only reads `window`
// sees one window per tile, the one on screen.
export type LeafNode = {
  kind: "leaf";
  window: MetaWindow;
  parent: SplitNode | null;
  stack?: MetaWindow[];
};

export type TreeNode = SplitNode | LeafNode;

export function makeLeaf(window: MetaWindow): LeafNode {
  return { kind: "leaf", window, parent: null };
}

// A copy of a tree, sharing only its windows: for trying a change out
// without touching the layout (PR-81).
export function copyTree(node: TreeNode, parent: SplitNode | null = null): TreeNode {
  if (node.kind === "leaf") {
    return { ...node, parent, ...(node.stack ? { stack: [...node.stack] } : {}) };
  }
  const split: SplitNode = { ...node, parent };
  split.first = copyTree(node.first, split);
  split.second = copyTree(node.second, split);
  return split;
}

// Every window of a leaf, in its stack's order: just `window` for a leaf
// that is not a stack.
export function membersOf(leaf: LeafNode): MetaWindow[] {
  return leaf.stack ?? [leaf.window];
}

// The windows of a stack that are hidden: every member but the one shown.
export function hiddenMembersOf(leaf: LeafNode): MetaWindow[] {
  return leaf.stack ? leaf.stack.filter((w) => w !== leaf.window) : [];
}

// The leaf holding `window`, shown or hidden in a stack.
export function findLeaf(root: TreeNode, window: MetaWindow): LeafNode | null {
  if (root.kind === "leaf") {
    return root.window === window || root.stack?.includes(window) === true ? root : null;
  }
  return findLeaf(root.first, window) ?? findLeaf(root.second, window);
}

// Whether `node` is still part of this tree. Node references held across a
// removal can be left dangling — the subtree they point into stays internally
// consistent but is no longer reachable from any root — so anything that
// stores a node and uses it later has to ask first.
export function containsNode(root: TreeNode, node: TreeNode): boolean {
  if (root === node) return true;
  if (root.kind === "leaf") return false;
  return containsNode(root.first, node) || containsNode(root.second, node);
}

// Replaces `target` with a split holding `target` and `newLeaf`. With
// place="after" (default), `first` is `target` and `second` is `newLeaf` —
// for axis="vertical" newLeaf lands on the right, for "horizontal" on the
// bottom. With place="before", the order is flipped (newLeaf left/top).
// Mutates parent pointers in place. Returns the (possibly new) root.
//
// `target` is any node, not just a leaf: splitting an interior node puts
// newLeaf beside that whole subtree. That is what makes an exact inverse of
// removeWindow possible — removing a leaf promotes its sibling, which may be
// a split, so putting it back means splitting that subtree rather than any
// single leaf inside it.
export function insertNextTo(
  root: TreeNode | null,
  target: TreeNode,
  newLeaf: LeafNode,
  axis: SplitAxis,
  ratio = 0.5,
  place: "before" | "after" = "after",
): TreeNode {
  const split: SplitNode = {
    kind: "split",
    axis,
    ratio,
    first: place === "before" ? newLeaf : target,
    second: place === "before" ? target : newLeaf,
    parent: target.parent,
  };

  if (target.parent === null) {
    target.parent = split;
    newLeaf.parent = split;
    return split;
  }

  const parent = target.parent;
  if (parent.first === target) {
    parent.first = split;
  } else {
    parent.second = split;
  }
  target.parent = split;
  newLeaf.parent = split;
  return root!;
}

// Appends newLeaf after the deepest-rightmost leaf in the tree.
// When root is null, newLeaf becomes the root.
export function append(
  root: TreeNode | null,
  newLeaf: LeafNode,
  axis: SplitAxis,
): TreeNode {
  if (root === null) {
    return newLeaf;
  }

  let node: TreeNode = root;
  while (node.kind === "split") {
    node = node.second;
  }
  return insertNextTo(root, node, newLeaf, axis);
}

// Inserts a new window beside the focused one, splitting that tile along its
// longer side ("vertical" is left/right, see Coordinate.ts). With no focused
// window in the tree, the window goes after the deepest-rightmost leaf.
export function insertBesideFocused(
  root: TreeNode | null,
  window: MetaWindow,
  focused: MetaWindow | null,
  workArea: WorkAreaRect,
): TreeNode {
  const newLeaf = makeLeaf(window);
  if (root === null) return newLeaf;

  const longerSide = (rect: WorkAreaRect): SplitAxis => rect.width >= rect.height ? "vertical" : "horizontal";
  const targetLeaf = focused ? findLeaf(root, focused) : null;
  if (!targetLeaf) return append(root, newLeaf, longerSide(workArea));

  const rect = leafRect(root, targetLeaf, workArea);
  return insertNextTo(root, targetLeaf, newLeaf, longerSide(rect ?? workArea));
}

// Removes window from the tree. Returns new root (null if the tree becomes empty).
// A window of a stack leaves the stack and the tile stays, with the rest of
// the stack; if it was the one shown, `next` picks which member is shown
// instead (by default, the one after it in the stack, or the one before it
// if it was last).
export function removeWindow(
  root: TreeNode,
  window: MetaWindow,
  next?: (rest: MetaWindow[]) => MetaWindow,
): TreeNode | null {
  const leaf = findLeaf(root, window);
  if (!leaf) return root;
  if (leaf.stack && leaf.stack.length > 1) {
    unstackMember(leaf, window, next);
    return root;
  }

  const parent = leaf.parent;
  if (parent === null) {
    return null;
  }

  const sibling = parent.first === leaf ? parent.second : parent.first;
  const grandparent = parent.parent;
  sibling.parent = grandparent;

  if (grandparent === null) {
    return sibling;
  }

  if (grandparent.first === parent) {
    grandparent.first = sibling;
  } else {
    grandparent.second = sibling;
  }
  return root;
}

// Undoes removeWindow for `leaf`, whose parent split was `parent`: puts that
// same split node back where its other child now sits, with its axis, ratio
// and sides as they were. removeWindow leaves the split's own fields alone,
// so they still describe it. Only valid while the tree around the sibling is
// as removeWindow left it (undo anything inserted since, first). Returns the
// tree's root. Used to refuse a move whose window would not fit (PR-35).
export function reattach(leaf: LeafNode, parent: SplitNode): TreeNode {
  const sibling = parent.first === leaf ? parent.second : parent.first;
  const grandparent = parent.parent;
  if (grandparent) {
    if (grandparent.first === sibling) grandparent.first = parent;
    else if (grandparent.second === sibling) grandparent.second = parent;
  }
  sibling.parent = parent;
  leaf.parent = parent;
  let root: TreeNode = parent;
  while (root.parent) root = root.parent;
  return root;
}

// Traverses from root to find the rect occupied by a target SplitNode.
// Returns the full rect that the split node governs (both halves combined).
export function splitNodeRect(
  root: TreeNode,
  target: SplitNode,
  workArea: WorkAreaRect,
): Coordinate | null {
  const search = (node: TreeNode, rect: Coordinate): Coordinate | null => {
    if (node === target) return rect;
    if (node.kind === "leaf") return null;
    const [firstRect, secondRect] = rect.splitByRatio(node.axis, node.ratio);
    return search(node.first, firstRect) ?? search(node.second, secondRect);
  };
  return search(root, Coordinate.fromRect(workArea));
}

// Traverses from root to find the rect occupied by target leaf.
export function leafRect(
  root: TreeNode,
  target: LeafNode,
  workArea: WorkAreaRect,
): Coordinate | null {
  const search = (node: TreeNode, rect: Coordinate): Coordinate | null => {
    if (node === target) return rect;
    if (node.kind === "leaf") return null;
    const [firstRect, secondRect] = rect.splitByRatio(node.axis, node.ratio);
    return search(node.first, firstRect) ?? search(node.second, secondRect);
  };
  return search(root, Coordinate.fromRect(workArea));
}

// Returns the leaf with the largest rect area within workArea.
// Ties broken by top-left preference (smallest y, then smallest x).
export function findLargestLeaf(
  root: TreeNode,
  workArea: WorkAreaRect,
): { leaf: LeafNode; rect: WorkAreaRect } {
  let best: { leaf: LeafNode; rect: WorkAreaRect } | null = null;
  const visit = (node: TreeNode, rect: Coordinate): void => {
    if (node.kind === "leaf") {
      const r = rect.toRect();
      if (best === null) {
        best = { leaf: node, rect: r };
        return;
      }
      const bestArea = best.rect.width * best.rect.height;
      const currArea = r.width * r.height;
      if (currArea > bestArea) {
        best = { leaf: node, rect: r };
      } else if (currArea === bestArea) {
        if (r.y < best.rect.y || (r.y === best.rect.y && r.x < best.rect.x)) {
          best = { leaf: node, rect: r };
        }
      }
      return;
    }
    const [firstRect, secondRect] = rect.splitByRatio(node.axis, node.ratio);
    visit(node.first, firstRect);
    visit(node.second, secondRect);
  };
  visit(root, Coordinate.fromRect(workArea));
  return best!;
}

export type Direction = "left" | "right" | "up" | "down";

// Returns the window in `direction` from `from` among the given frames.
// Requires the candidate's perpendicular range to strictly overlap the source's
// (so edge-touching siblings in a different subtree are rejected). Returns null
// at boundaries — no wrap. Frames may span multiple monitors as long as they
// share a coordinate space (Mutter's per-monitor work areas are global coords).
export function findWindowInDirection(
  frames: WindowFrame[],
  from: MetaWindow,
  direction: Direction,
): MetaWindow | null {
  const fromFrame = frames.find((f) => f.window === from);
  if (!fromFrame) return null;

  const fx = fromFrame.x + fromFrame.width / 2;
  const fy = fromFrame.y + fromFrame.height / 2;
  const fxEnd = fromFrame.x + fromFrame.width;
  const fyEnd = fromFrame.y + fromFrame.height;

  let best: WindowFrame | null = null;
  let bestPrimary = Infinity;
  let bestSecondary = Infinity;

  for (const frame of frames) {
    if (frame.window === from) continue;
    const cx = frame.x + frame.width / 2;
    const cy = frame.y + frame.height / 2;
    const cxEnd = frame.x + frame.width;
    const cyEnd = frame.y + frame.height;

    let primary: number;
    let secondary: number;

    switch (direction) {
      case "right":
        if (cx <= fx) continue;
        if (frame.y >= fyEnd || cyEnd <= fromFrame.y) continue;
        primary = cx - fx;
        secondary = Math.abs(cy - fy);
        break;
      case "left":
        if (cx >= fx) continue;
        if (frame.y >= fyEnd || cyEnd <= fromFrame.y) continue;
        primary = fx - cx;
        secondary = Math.abs(cy - fy);
        break;
      case "down":
        if (cy <= fy) continue;
        if (frame.x >= fxEnd || cxEnd <= fromFrame.x) continue;
        primary = cy - fy;
        secondary = Math.abs(cx - fx);
        break;
      case "up":
        if (cy >= fy) continue;
        if (frame.x >= fxEnd || cxEnd <= fromFrame.x) continue;
        primary = fy - cy;
        secondary = Math.abs(cx - fx);
        break;
    }

    const winsOver =
      primary < bestPrimary ||
      (primary === bestPrimary && secondary < bestSecondary) ||
      (primary === bestPrimary && secondary === bestSecondary && frame.y < (best?.y ?? Infinity)) ||
      (primary === bestPrimary && secondary === bestSecondary && frame.y === best?.y && frame.x < (best?.x ?? Infinity));
    if (winsOver) {
      bestPrimary = primary;
      bestSecondary = secondary;
      best = frame;
    }
  }

  return best ? best.window : null;
}

// Swaps the windows (and stacks) of the leaves holding `a` and `b`, searching across
// the given trees (which may span multiple per-monitor BSP trees on one workspace).
// Tree topology is unchanged; only the leaves' identity changes. Returns true on
// success, false if either window is missing.
export function swapWindowsInTrees(
  trees: ReadonlyArray<TreeNode | null>,
  a: MetaWindow,
  b: MetaWindow,
): boolean {
  let leafA: LeafNode | null = null;
  let leafB: LeafNode | null = null;
  for (const root of trees) {
    if (!root) continue;
    if (!leafA) leafA = findLeaf(root, a);
    if (!leafB) leafB = findLeaf(root, b);
    if (leafA && leafB) break;
  }
  if (!leafA || !leafB) return false;
  // A stack goes with the window shown in it: the two tiles' contents trade
  // places whole.
  const tmp = leafA.window;
  leafA.window = leafB.window;
  leafB.window = tmp;
  const tmpStack = leafA.stack;
  if (leafB.stack) leafA.stack = leafB.stack;
  else delete leafA.stack;
  if (tmpStack) leafB.stack = tmpStack;
  else delete leafB.stack;
  return true;
}

// Exchanges a split's two children and mirrors its ratio, so each child
// keeps the span it had and only the order changes: in a 70/30 split the 70%
// side becomes the second 70%. `span` is the split's extent along its axis
// (splitNodeRect). With it, the new ratio is the old second tile's pixel
// count over the span, which Coordinate.splitByRatio turns back into exactly
// that count; a plain 1 - ratio can come out a pixel off, at a .5 rounding tie
// (span 1001 at 0.5 is 501 + 500 either way round) or through float error.
// Without a usable span, falls back to 1 - ratio. Parent pointers need no
// change: both children stay under `split`.
export function exchangeChildren(split: SplitNode, span?: number): void {
  const tmp = split.first;
  split.first = split.second;
  split.second = tmp;
  if (span !== undefined && span > 0) {
    split.ratio = (span - Math.round(split.ratio * span)) / span;
  } else {
    split.ratio = 1 - split.ratio;
  }
}

// Moves `leaf` a quarter turn clockwise around its sibling (the other child of
// its parent split, a window or a subtree), PR-38:
//
//   leaf is   axis        leaf is    next
//   above     horizontal  first   -> right
//   right     vertical    second  -> below
//   below     horizontal  second  -> left
//   left      vertical    first   -> above
//
// Every turn flips the axis. Leaving a horizontal split also exchanges the
// children, so above goes right and below goes left; `span` is the split's
// width, for exchangeChildren to keep both shares exact. Returns false, with
// nothing changed, for a leaf without a parent.
export function rotateClockwise(leaf: LeafNode, span?: number): boolean {
  const parent = leaf.parent;
  if (!parent) return false;
  if (parent.axis === "horizontal") {
    parent.axis = "vertical";
    exchangeChildren(parent, span);
  } else {
    parent.axis = "horizontal";
  }
  return true;
}

// Returns the window whose current tile center is nearest to the given rect's center.
// Used when re-inserting an unfloated window so it lands next to the most relevant tile.
export function findNearestWindow(
  root: TreeNode,
  floatFrame: WorkAreaRect,
  workArea: WorkAreaRect,
): MetaWindow | null {
  return findNearestFrame(root, floatFrame, workArea)?.window ?? null;
}

// Like findNearestWindow, but returns the whole tile so the caller can compare
// geometry against it (e.g. to decide which side of that tile to insert on).
export function findNearestFrame(
  root: TreeNode,
  floatFrame: WorkAreaRect,
  workArea: WorkAreaRect,
): WindowFrame | null {
  const frames = flattenToFrames(root, workArea);
  if (frames.length === 0) return null;
  const cx = floatFrame.x + floatFrame.width / 2;
  const cy = floatFrame.y + floatFrame.height / 2;
  let nearest = frames[0];
  let minDist = Infinity;
  for (const frame of frames) {
    const dx = cx - (frame.x + frame.width / 2);
    const dy = cy - (frame.y + frame.height / 2);
    const dist = dx * dx + dy * dy;
    if (dist < minDist) {
      minDist = dist;
      nearest = frame;
    }
  }
  return nearest;
}

// Extracts every window of the tree in depth-first left-then-right order, a
// stack's hidden members included, in its stack's order.
export function extractWindows(root: TreeNode | null): MetaWindow[] {
  if (!root) return [];
  if (root.kind === "leaf") return membersOf(root);
  return [...extractWindows(root.first), ...extractWindows(root.second)];
}

// Like extractWindows, but only the windows shown: one per tile.
export function extractVisibleWindows(root: TreeNode | null): MetaWindow[] {
  if (!root) return [];
  if (root.kind === "leaf") return [root.window];
  return [...extractVisibleWindows(root.first), ...extractVisibleWindows(root.second)];
}

// Every stack of the tree, depth-first left-then-right.
export function stackLeaves(root: TreeNode | null): LeafNode[] {
  if (!root) return [];
  if (root.kind === "leaf") return root.stack ? [root] : [];
  return [...stackLeaves(root.first), ...stackLeaves(root.second)];
}

// Every stack of the tree with its tile, depth-first left-then-right.
export function flattenStacks(
  root: TreeNode | null,
  workArea: WorkAreaRect,
): Array<{ leaf: LeafNode; rect: WorkAreaRect }> {
  if (!root) return [];
  const stacks: Array<{ leaf: LeafNode; rect: WorkAreaRect }> = [];
  const visit = (node: TreeNode, rect: Coordinate): void => {
    if (node.kind === "leaf") {
      if (node.stack) stacks.push({ leaf: node, rect: rect.toRect() });
      return;
    }
    const [firstRect, secondRect] = rect.splitByRatio(node.axis, node.ratio);
    visit(node.first, firstRect);
    visit(node.second, secondRect);
  };
  visit(root, Coordinate.fromRect(workArea));
  return stacks;
}

// Adds `window`, which must be in no tree, to the tile of `leaf`, making it
// a stack if it was not one: it joins at the end and is the one shown.
export function stackInto(leaf: LeafNode, window: MetaWindow): void {
  const members = membersOf(leaf).filter((w) => w !== window);
  leaf.stack = [...members, window];
  leaf.window = window;
}

// Puts `window` back into `leaf`'s stack at `index` in its order (clamped),
// shown if `show`, else hidden behind the window shown now: the inverse of
// unstackMember, for a window un-floated where it came from (PR-39).
export function restackAt(leaf: LeafNode, window: MetaWindow, index: number, show: boolean): void {
  const members = membersOf(leaf).filter((w) => w !== window);
  members.splice(Math.max(0, Math.min(index, members.length)), 0, window);
  leaf.stack = members;
  if (show) leaf.window = window;
}

// Takes `window` out of the stack `leaf`, which keeps its tile. If it was the
// one shown, `next` picks the member shown instead (by default the one after
// it, or the one before it if it was last). A stack left with one window is a
// plain leaf again. Returns whether `window` was in the stack.
export function unstackMember(
  leaf: LeafNode,
  window: MetaWindow,
  next?: (rest: MetaWindow[]) => MetaWindow,
): boolean {
  const members = leaf.stack;
  if (!members) return false;
  const index = members.indexOf(window);
  if (index < 0 || members.length < 2) return false;
  const rest = members.filter((w) => w !== window);
  if (leaf.window === window) {
    const picked = next?.(rest);
    leaf.window = picked !== undefined && rest.includes(picked) ? picked : rest[Math.min(index, rest.length - 1)];
  }
  if (rest.length > 1) leaf.stack = rest;
  else delete leaf.stack;
  return true;
}

// Shows the member `steps` places along the stack from the one shown,
// wrapping at the ends. Returns the member now shown, or null if `leaf` is
// not a stack.
export function cycleStack(leaf: LeafNode, steps: number): MetaWindow | null {
  const members = leaf.stack;
  if (!members || members.length < 2) return null;
  const from = Math.max(0, members.indexOf(leaf.window));
  const n = members.length;
  leaf.window = members[(((from + steps) % n) + n) % n];
  return leaf.window;
}

// Shows `window`, a member of the stack `leaf`. Returns whether the shown
// member changed.
export function showMember(leaf: LeafNode, window: MetaWindow): boolean {
  if (leaf.window === window || leaf.stack?.includes(window) !== true) return false;
  leaf.window = window;
  return true;
}

// Flattens the tree into WindowFrame[] by recursively splitting the workArea rect.
export function flattenToFrames(
  root: TreeNode | null,
  workArea: WorkAreaRect,
): WindowFrame[] {
  if (!root) return [];
  const frames: WindowFrame[] = [];
  const visit = (node: TreeNode, rect: Coordinate): void => {
    if (node.kind === "leaf") {
      const r = rect.toRect();
      frames.push({ window: node.window, x: r.x, y: r.y, width: r.width, height: r.height });
      return;
    }
    const [firstRect, secondRect] = rect.splitByRatio(node.axis, node.ratio);
    visit(node.first, firstRect);
    visit(node.second, secondRect);
  };
  visit(root, Coordinate.fromRect(workArea));
  return frames;
}
