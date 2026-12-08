import type { TreeNode } from "./LayoutTree.js";
import type { MetaWindow, SplitAxis, WindowFrame } from "./types.js";

// A plain-JSON picture of the layout model, for the scenario tests (PR-59):
// they read it through Shell Eval, where a MetaWindow cannot cross. Windows
// are named by Mutter's stable id and their title. Kept free of gi:// imports
// so the serialization is unit-tested under Node.

export type WindowRef = { id: number; title: string };

export type SnapshotNode =
  | { split: SplitAxis; ratio: number; first: SnapshotNode; second: SnapshotNode }
  | ({ leaf: true } & WindowRef);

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

export type Snapshot = {
  activeWorkspace: number;
  trees: SnapshotTree[];
  // Every leaf's target frame, gaps applied, as performRelayout computes it.
  tiles: SnapshotTile[];
  floating: WindowRef[];
};

export type Identify = (window: MetaWindow) => WindowRef;

export function describeTree(root: TreeNode | null, identify: Identify): SnapshotNode | null {
  if (root === null) return null;
  if (root.kind === "leaf") return { leaf: true, ...identify(root.window) };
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
