// SPDX-License-Identifier: GPL-3.0-or-later

import {
  containsNode,
  findLeaf,
  insertNextTo,
  makeLeaf,
  membersOf,
  restackAt,
  type LeafNode,
  type TreeNode,
} from "./LayoutTree.js";
import { Logger } from "./Logger.js";
import type { MetaWindow, SplitAxis, WorkAreaRect } from "./types.js";

// The tree position a window occupied before it was floated, as the inverse of
// the removal that took it out: removeWindow collapses the window's parent and
// promotes its sibling, so re-splitting that same sibling on the same axis,
// ratio and side reproduces the original tree exactly.
//
// A window floated out of a stack left the stack's leaf in place, so its
// origin is that leaf and its place in the stack's order instead.
export type FloatOrigin =
  | { kind: "split"; sibling: TreeNode; axis: SplitAxis; ratio: number; place: "before" | "after" }
  | { kind: "stack"; leaf: LeafNode; index: number; shown: boolean };

// The floating windows, and what placing them reads: the tile each left, where
// it was centred, where it sat in its tree, and the size its app opened it at.
// Every map holds strong MetaWindow refs, so forget() is called for each
// window that goes, and an origin pins every window of its subtree.
export class FloatingState {
  private readonly log = new Logger("FloatingState");
  // Each floating window's frame before it floated.
  private readonly windows = new Map<MetaWindow, WorkAreaRect>();
  // Each window's frame as its app asked for it, before it was first tiled.
  private readonly naturalSizes = new Map<MetaWindow, WorkAreaRect>();
  // The frame each floating window was centred to, so un-float can tell a
  // window the user has since moved from one still sitting where it was put.
  private readonly placements = new Map<MetaWindow, WorkAreaRect>();
  // Where each floating window sat in its tree before it left. Enough to put
  // it back exactly, which its frame is not: the tree re-flows the moment the
  // window leaves it, so the saved frame can describe a tile that is gone.
  private readonly origins = new Map<MetaWindow, FloatOrigin>();

  isFloating(window: MetaWindow): boolean {
    return this.windows.has(window);
  }

  save(window: MetaWindow, frame: WorkAreaRect): void {
    this.windows.set(window, copyRect(frame));
    this.log.debug("save: %s (%dx%d @ %d,%d)", window.get_title() ?? "unknown", frame.width, frame.height, frame.x, frame.y);
  }

  restore(window: MetaWindow): WorkAreaRect | null {
    const frame = this.windows.get(window);
    if (!frame) return null;
    this.windows.delete(window);
    this.log.debug("restore: %s", window.get_title() ?? "unknown");
    return frame;
  }

  getFloatingWindows(): Map<MetaWindow, WorkAreaRect> {
    const copy = new Map<MetaWindow, WorkAreaRect>();
    for (const [window, frame] of this.windows) {
      copy.set(window, copyRect(frame));
    }
    return copy;
  }

  setNaturalSize(window: MetaWindow, frame: WorkAreaRect): void {
    this.naturalSizes.set(window, copyRect(frame));
  }

  naturalSize(window: MetaWindow): WorkAreaRect | null {
    return this.naturalSizes.get(window) ?? null;
  }

  setPlacement(window: MetaWindow, frame: WorkAreaRect): void {
    this.placements.set(window, copyRect(frame));
  }

  // The frame `window` was centred to, which is then forgotten.
  takePlacement(window: MetaWindow): WorkAreaRect | null {
    const placed = this.placements.get(window) ?? null;
    this.placements.delete(window);
    return placed;
  }

  // Records where `window` sits in `tree`, to be called while it is still
  // there. A sole window has no sibling to anchor to and records nothing:
  // removing it empties the tree, and re-inserting it is the empty case.
  rememberOrigin(window: MetaWindow, tree: TreeNode | null): void {
    const origin = tree ? originIn(tree, window) : null;
    if (origin) this.origins.set(window, origin);
  }

  // Where `window` sat before it floated, which is then forgotten.
  takeOrigin(window: MetaWindow): FloatOrigin | null {
    const origin = this.origins.get(window) ?? null;
    this.origins.delete(window);
    return origin;
  }

  // A window dropped back into the layout goes where it was dropped, not
  // where it came from, and a kept origin would pin a detached subtree.
  forgetOrigin(window: MetaWindow): void {
    this.origins.delete(window);
  }

  // Drops everything kept for a window that is gone, and every origin whose
  // subtree holds it. A closing window is spliced out of the live tree, but
  // not out of a detached subtree kept here, which would go on pinning it.
  //
  // This is conservative rather than exact: a window closing two or more
  // levels down collapses an interior split without detaching the recorded
  // sibling itself, so that record would still have been usable, and
  // dropping it sends the un-float to placement by geometry instead.
  forget(window: MetaWindow): void {
    if (this.windows.delete(window)) {
      this.log.debug("remove: %s", window.get_title() ?? "unknown");
    }
    this.naturalSizes.delete(window);
    this.placements.delete(window);
    this.origins.delete(window);
    for (const [floated, origin] of this.origins) {
      const holds = origin.kind === "split" ? findLeaf(origin.sibling, window) !== null : membersOf(origin.leaf).includes(window);
      if (holds) this.origins.delete(floated);
    }
  }

  clear(): void {
    this.windows.clear();
    this.naturalSizes.clear();
    this.placements.clear();
    this.origins.clear();
  }
}

// Where `window` sits in `tree`, or null for a window alone in it or in no
// tree.
export function originIn(tree: TreeNode, window: MetaWindow): FloatOrigin | null {
  const leaf = findLeaf(tree, window);
  if (leaf?.stack) {
    return { kind: "stack", leaf, index: leaf.stack.indexOf(window), shown: leaf.window === window };
  }
  const parent = leaf?.parent;
  if (!leaf || !parent) return null;
  return {
    kind: "split",
    sibling: parent.first === leaf ? parent.second : parent.first,
    axis: parent.axis,
    ratio: parent.ratio,
    // The window was `first`, so it has to become `first` again.
    place: parent.first === leaf ? "before" : "after",
  };
}

// Puts `window` back into `tree` at `origin`, and returns the tree's root,
// which is new when the sibling was the root. Null, with nothing changed,
// when what it went back beside has left the tree: it closed, or the window
// is un-floating onto another monitor.
export function restoreOrigin(tree: TreeNode, origin: FloatOrigin, window: MetaWindow): TreeNode | null {
  if (origin.kind === "stack") {
    if (!containsNode(tree, origin.leaf)) return null;
    restackAt(origin.leaf, window, origin.index, origin.shown);
    return tree;
  }
  if (!containsNode(tree, origin.sibling)) return null;
  return insertNextTo(tree, origin.sibling, makeLeaf(window), origin.axis, origin.ratio, origin.place);
}

// Copies field by field: a frame from Mutter is an Mtk.Rectangle, whose
// fields are prototype getters, so spreading it yields an empty object.
function copyRect(frame: WorkAreaRect): WorkAreaRect {
  return { x: frame.x, y: frame.y, width: frame.width, height: frame.height };
}
