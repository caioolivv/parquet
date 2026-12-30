// SPDX-License-Identifier: GPL-3.0-or-later

import { isStillAtPlacement } from "./FloatGeometry.js";
import {
  containsNode,
  extractWindows,
  findLeaf,
  insertNextTo,
  type LeafNode,
  makeLeaf,
  membersOf,
  restackAt,
  type TreeNode,
} from "./LayoutTree.js";
import { Logger } from "./Logger.js";
import type { MetaWindow, SplitAxis, WindowId, WorkAreaRect } from "./types.js";

// Owns floating-window state and the geometry and tree origins needed to
// return windows to their tiles.

// The tree position a window occupied before it was floated, the inverse of
// the removal that took it out: re-splitting the promoted sibling on the same
// axis, ratio and side reproduces the original tree. A window floated out of a
// stack left the stack's leaf in place, so its origin is that leaf and its
// index in the stack.
export type FloatOrigin =
  | { kind: "split"; sibling: TreeNode; axis: SplitAxis; ratio: number; place: "before" | "after" }
  | { kind: "stack"; leaf: LeafNode; index: number; shown: boolean };

// A float origin as plain data: its node named by the windows it holds.
export type SavedOrigin =
  | { kind: "split"; sibling: WindowId[]; axis: SplitAxis; ratio: number; place: "before" | "after" }
  | { kind: "stack"; members: WindowId[]; index: number; shown: boolean };

export type SavedFloating = {
  floats: Array<{
    window: WindowId;
    frame: WorkAreaRect;
    placement: WorkAreaRect | null;
    origin: SavedOrigin | null;
    rule: string | null;
  }>;
  naturalSizes: Array<{ window: WindowId; frame: WorkAreaRect }>;
};

// What un-floating a window reads: the tile it left, the frame it was centered
// to (null when nothing centered it) and where it sat in its tree (null when
// it was alone there, or never tiled).
export interface Unfloated {
  frame: WorkAreaRect;
  placement: WorkAreaRect | null;
  origin: FloatOrigin | null;
}

// The floating windows, and what placing them reads: the tile each left, where
// it was centered, where it sat in its tree, and the size its app opened it at.
// Every map holds strong MetaWindow refs, so forget() is called for each
// window that goes, and an origin pins every window of its subtree.
export class FloatingState {
  private readonly log = new Logger("FloatingState");
  // Each floating window's frame before it floated.
  private readonly windows = new Map<MetaWindow, WorkAreaRect>();
  // Each window's frame as its app asked for it, before it was first tiled.
  private readonly naturalSizes = new Map<MetaWindow, WorkAreaRect>();
  // The frame each floating window was centered to, so un-float can tell a
  // window the user has since moved from one still sitting where it was put.
  private readonly placements = new Map<MetaWindow, WorkAreaRect>();
  // Where each floating window sat in its tree before it left. Enough to put
  // it back exactly, which its frame is not: the tree re-flows the moment the
  // window leaves it, so the saved frame can describe a tile that is gone.
  private readonly origins = new Map<MetaWindow, FloatOrigin>();
  // The rule that floated a window; none for one floated by hand, which
  // removing a rule leaves floating.
  private readonly rules = new Map<MetaWindow, string>();
  // Where each window was last sent to float, the frame it had before, and the
  // places it was sent to in between: a slow client answers those first.
  private readonly headings = new Map<
    MetaWindow,
    { from: WorkAreaRect; via: WorkAreaRect[]; to: WorkAreaRect }
  >();
  // Windows a rule floated while full screen, to be centered when they leave it.
  private readonly unplaced = new Set<MetaWindow>();

  isFloating(window: MetaWindow): boolean {
    return this.windows.has(window);
  }

  save(window: MetaWindow, frame: WorkAreaRect): void {
    this.windows.set(window, copyRect(frame));
    this.rules.delete(window);
    this.log.debug(
      "save: %s (%dx%d @ %d,%d)",
      window.get_title() ?? "unknown",
      frame.width,
      frame.height,
      frame.x,
      frame.y,
    );
  }

  setRule(window: MetaWindow, rule: string): void {
    this.rules.set(window, rule);
  }

  // The windows a rule floated, the first floated first.
  ruled(): Array<[MetaWindow, string]> {
    return [...this.rules];
  }

  deferPlacement(window: MetaWindow): void {
    this.unplaced.add(window);
  }

  // Whether `window` still has to be centered; asked once.
  takeDeferredPlacement(window: MetaWindow): boolean {
    return this.unplaced.delete(window);
  }

  // Ends `window`'s float and returns what the shortcut reads to put it back.
  // A drop discards it, since the window goes where it was dropped, but all of
  // it goes either way: a kept origin pins a detached subtree, and a kept
  // centered frame can make a later float look untouched.
  unfloat(window: MetaWindow): Unfloated | null {
    const frame = this.windows.get(window);
    if (!frame) return null;
    const unfloated = {
      frame,
      placement: this.placements.get(window) ?? null,
      origin: this.origins.get(window) ?? null,
    };
    this.windows.delete(window);
    this.placements.delete(window);
    this.origins.delete(window);
    this.rules.delete(window);
    this.unplaced.delete(window);
    this.headings.delete(window);
    this.log.debug("unfloat: %s", window.get_title() ?? "unknown");
    return unfloated;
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

  setHeading(window: MetaWindow, from: WorkAreaRect, to: WorkAreaRect): void {
    const last = this.headings.get(window);
    if (last && !isStillAtPlacement(last.to, from) && isUnderWay(last, from)) {
      this.headings.set(window, { from: last.from, via: [...last.via, last.to], to: copyRect(to) });
    } else {
      this.headings.set(window, { from: copyRect(from), via: [], to: copyRect(to) });
    }
  }

  // A move by the user: the window is no longer where it was centered, so
  // tiling it again goes by where it is.
  setMoved(window: MetaWindow, from: WorkAreaRect, to: WorkAreaRect): void {
    this.placements.delete(window);
    this.setHeading(window, from, to);
  }

  // The frame to take a floating window to have: where it was sent while
  // `live` still reads as before the client answered it, or has reached that
  // position (at whatever size the client chose), and `live` once it moved.
  standsAt(window: MetaWindow, live: WorkAreaRect): WorkAreaRect {
    const heading = this.headings.get(window);
    if (!heading) return live;
    return isUnderWay(heading, live) || isStillAtPlacement(heading.to, live) ? heading.to : live;
  }

  // Records where `window` sits in `tree`, to be called while it is still
  // there. A sole window has no sibling to anchor to and records nothing:
  // removing it empties the tree, and re-inserting it is the empty case.
  rememberOrigin(window: MetaWindow, tree: TreeNode | null): void {
    const origin = tree ? originIn(tree, window) : null;
    if (origin) this.origins.set(window, origin);
  }

  // Drops everything kept for a window that is gone, and every origin whose
  // subtree holds it: a closing window is spliced out of the live tree but not
  // out of a detached subtree kept here, which would go on pinning it.
  // Conservative: an origin whose sibling survived may be dropped too, and the
  // un-float then places by geometry.
  forget(window: MetaWindow): void {
    if (this.windows.delete(window)) {
      this.log.debug("remove: %s", window.get_title() ?? "unknown");
    }
    this.naturalSizes.delete(window);
    this.placements.delete(window);
    this.origins.delete(window);
    this.rules.delete(window);
    this.unplaced.delete(window);
    this.headings.delete(window);
    for (const [floated, origin] of this.origins) {
      const holds =
        origin.kind === "split"
          ? findLeaf(origin.sibling, window) !== null
          : membersOf(origin.leaf).includes(window);
      if (holds) this.origins.delete(floated);
    }
  }

  // Everything kept, as plain data. An origin names its node by the windows
  // it holds; one whose node has left the trees (`isInTree`) is dropped, as
  // un-floating would find it gone.
  snapshot(idOf: (window: MetaWindow) => WindowId, isInTree: (node: TreeNode) => boolean): SavedFloating {
    const floats = [...this.windows].map(([window, frame]) => {
      const origin = this.origins.get(window);
      return {
        window: idOf(window),
        frame: copyRect(frame),
        placement: copyOrNull(this.placements.get(window)),
        origin: origin && isInTree(nodeOf(origin)) ? saveOrigin(origin, idOf) : null,
        rule: this.rules.get(window) ?? null,
      };
    });
    const naturalSizes = [...this.naturalSizes].map(([window, frame]) => ({
      window: idOf(window),
      frame: copyRect(frame),
    }));
    return { floats, naturalSizes };
  }

  // Replaces everything kept with `saved`, for the windows `windowOf` still
  // gives. An origin comes back only if `nodeHolding` finds its node in the
  // restored trees; un-floating places by geometry otherwise.
  restore(
    saved: SavedFloating,
    windowOf: (id: WindowId) => MetaWindow | null,
    nodeHolding: (windows: readonly MetaWindow[]) => TreeNode | null,
  ): void {
    this.clear();
    for (const { window: id, frame } of saved.naturalSizes) {
      const window = windowOf(id);
      if (window) this.naturalSizes.set(window, copyRect(frame));
    }
    for (const { window: id, frame, placement, origin, rule } of saved.floats) {
      const window = windowOf(id);
      if (!window) continue;
      this.windows.set(window, copyRect(frame));
      if (placement) this.placements.set(window, copyRect(placement));
      const restored = origin ? loadOrigin(origin, windowOf, nodeHolding) : null;
      if (restored) this.origins.set(window, restored);
      if (rule !== null) this.rules.set(window, rule);
    }
  }

  clear(): void {
    this.windows.clear();
    this.naturalSizes.clear();
    this.placements.clear();
    this.origins.clear();
    this.rules.clear();
    this.unplaced.clear();
    this.headings.clear();
  }
}

// Whether `live` is a frame the window has on its way to where it was sent.
function isUnderWay({ from, via }: { from: WorkAreaRect; via: WorkAreaRect[] }, live: WorkAreaRect): boolean {
  const unanswered =
    live.x === from.x && live.y === from.y && live.width === from.width && live.height === from.height;
  return unanswered || via.some((place) => isStillAtPlacement(place, live));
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

function nodeOf(origin: FloatOrigin): TreeNode {
  return origin.kind === "split" ? origin.sibling : origin.leaf;
}

function saveOrigin(origin: FloatOrigin, idOf: (window: MetaWindow) => WindowId): SavedOrigin {
  if (origin.kind === "stack") {
    const { index, shown } = origin;
    return { kind: "stack", members: membersOf(origin.leaf).map(idOf), index, shown };
  }
  const { axis, ratio, place } = origin;
  return { kind: "split", sibling: extractWindows(origin.sibling).map(idOf), axis, ratio, place };
}

function loadOrigin(
  saved: SavedOrigin,
  windowOf: (id: WindowId) => MetaWindow | null,
  nodeHolding: (windows: readonly MetaWindow[]) => TreeNode | null,
): FloatOrigin | null {
  const windows = (saved.kind === "split" ? saved.sibling : saved.members).map((id) => windowOf(id));
  if (windows.some((w) => w === null)) return null;
  const node = nodeHolding(windows as MetaWindow[]);
  if (!node) return null;
  if (saved.kind === "split") {
    const { axis, ratio, place } = saved;
    return { kind: "split", sibling: node, axis, ratio, place };
  }
  return node.kind === "leaf" ? { kind: "stack", leaf: node, index: saved.index, shown: saved.shown } : null;
}

// Copies field by field: spreading a Mutter frame loses it. See
// docs/mutter.md, "Window properties".
function copyRect(frame: WorkAreaRect): WorkAreaRect {
  return { x: frame.x, y: frame.y, width: frame.width, height: frame.height };
}

function copyOrNull(frame: WorkAreaRect | undefined): WorkAreaRect | null {
  return frame ? copyRect(frame) : null;
}
