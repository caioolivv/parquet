// SPDX-License-Identifier: GPL-3.0-or-later

import type { TreeNode } from "./LayoutTree.js";
import type { MetaWindow, SplitAxis, WindowFrame } from "./types.js";

// A plain-JSON picture of the layout model, for the scenario tests:
// they read it through Shell Eval, where a MetaWindow cannot cross. Windows
// are named by Mutter's stable id and their title. Kept free of gi:// imports
// so the serialization is unit-tested under Node.

export type WindowRef = { id: number; title: string };

export type SnapshotNode =
  | { split: SplitAxis; ratio: number; first: SnapshotNode; second: SnapshotNode }
  // `stack`: every window of a stack, in its order, the shown one (the
  // leaf's own ref) among them. Absent on a leaf of one window.
  | ({ leaf: true; stack?: WindowRef[] } & WindowRef);

export type SnapshotTile = WindowRef & {
  workspace: number;
  monitor: number;
  x: number;
  y: number;
  width: number;
  height: number;
  // Left out of the relayout: kept maximized, or being dragged. Its window is
  // not expected to sit in this tile.
  excluded: boolean;
};

export type SnapshotTree = { workspace: number; monitor: number; tree: SnapshotNode | null };

// One (workspace, monitor) in focus mode. Its tiles above are the
// frames the relayout gives its windows then: the centered frame, for all of
// them, since the hidden ones keep it too.
export type SnapshotFocusMode = {
  workspace: number;
  monitor: number;
  centered: WindowRef;
  // In slot order, first slot first.
  thumbnails: WindowRef[];
  // The thumbnail selected from the keyboard, if any.
  selected?: WindowRef | null;
};

export type Snapshot = {
  activeWorkspace: number;
  trees: SnapshotTree[];
  // Every leaf's target frame, gaps applied, as performRelayout computes it.
  tiles: SnapshotTile[];
  floating: WindowRef[];
  focusMode?: SnapshotFocusMode[];
  // The keys with tiling off, whose trees have no tiles.
  noTiling?: Array<{ workspace: number; monitor: number }>;
  // The focused window's border: its window, where its ring is drawn on the
  // stage (`rect` its outer edge, `inner` its inner one), and whether it is
  // mapped. Null when no window has one.
  focusBorder?: {
    windowId: number;
    rect: { x: number; y: number; width: number; height: number };
    inner: { x: number; y: number; width: number; height: number };
    mapped: boolean;
  } | null;
};

export type Identify = (window: MetaWindow) => WindowRef;

export function describeTree(root: TreeNode | null, identify: Identify): SnapshotNode | null {
  if (root === null) return null;
  if (root.kind === "leaf") {
    const leaf = { leaf: true as const, ...identify(root.window) };
    return root.stack ? { ...leaf, stack: root.stack.map(identify) } : leaf;
  }
  return {
    split: root.axis,
    ratio: root.ratio,
    first: describeTree(root.first, identify) as SnapshotNode,
    second: describeTree(root.second, identify) as SnapshotNode,
  };
}

export function describeTiles(
  frames: WindowFrame[],
  workspace: number,
  monitor: number,
  identify: Identify,
  isExcluded: (window: MetaWindow) => boolean,
): SnapshotTile[] {
  return frames.map((f) => ({
    ...identify(f.window),
    workspace,
    monitor,
    x: f.x,
    y: f.y,
    width: f.width,
    height: f.height,
    excluded: isExcluded(f.window),
  }));
}

export function describeFocusMode(
  modes: ReadonlyArray<{
    workspaceId: number;
    monitorIndex: number;
    centered: MetaWindow;
    thumbnails: MetaWindow[];
    selected?: MetaWindow | null;
  }>,
  identify: Identify,
): SnapshotFocusMode[] {
  return modes.map((m) => ({
    workspace: m.workspaceId,
    monitor: m.monitorIndex,
    centered: identify(m.centered),
    thumbnails: m.thumbnails.map(identify),
    selected: m.selected ? identify(m.selected) : null,
  }));
}
