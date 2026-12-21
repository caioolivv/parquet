// SPDX-License-Identifier: GPL-3.0-or-later

import Clutter from "gi://Clutter";
import Meta from "gi://Meta";
import St from "gi://St";
import * as Main from "resource:///org/gnome/shell/ui/main.js";
import { readAccentHex } from "../shell/Accent.js";
import { applyGaps } from "../model/Gaps.js";
import {
  findLeaf,
  flattenToFrames,
  leafRect,
  splitNodeRect,
} from "../model/LayoutTree.js";
import type { LeafNode, SplitNode, TreeNode } from "../model/LayoutTree.js";
import { constrainRatio, leafGapFor, ratioBounds, RATIO_MAX, RATIO_MIN, subtreeMinSpan } from "../model/MinSize.js";
import type { RatioBounds } from "../model/MinSize.js";
import type { FloatingState } from "../model/FloatingState.js";
import type { LayoutModel } from "../model/LayoutModel.js";
import { Logger } from "../model/Logger.js";
import { splitRect } from "../model/Rect.js";
import type { Settings } from "../shell/Settings.js";
import { work } from "../model/Stats.js";
import type { MetaWindow, MetaWindowActor, SplitAxis, WindowFrame, WorkAreaRect } from "../model/types.js";
import type { WindowTracker } from "../shell/WindowTracker.js";
import type { WorkspaceManager } from "../shell/WorkspaceManager.js";

// What a drag asks of its owner.
export interface DragHooks {
  model: LayoutModel;
  tracker: WindowTracker;
  workspaceManager: WorkspaceManager;
  floating: FloatingState;
  settings: Settings | undefined;
  requestRelayout: () => void;
  // Ends an animation of ours that follows the window's frame (PR-79), which
  // would otherwise go on drawing it toward a tile while the grab moves it.
  endFollowingAnimation: (w: MetaWindow) => void;
  forgetFloatOrigin: (w: MetaWindow) => void;
  minFrameSize: (w: MetaWindow) => { width: number; height: number };
  trySwap: (workspaceId: number, a: MetaWindow, b: MetaWindow) => boolean;
  // Moves a window beside a target tile, or refuses with nothing changed
  // when it would not fit there (PR-35).
  tryInsertNextTo: (
    workspaceId: number, window: MetaWindow, targetMon: number, target: MetaWindow,
    axis: SplitAxis, place: "before" | "after",
  ) => boolean;
  // Puts a window in a stack with a tiled window (PR-39), or refuses with
  // nothing changed.
  stackOnto: (window: MetaWindow, target: MetaWindow) => boolean;
  // How far a stack's shown window sits below the top of its tile, its
  // strip and a gap (PR-39); 0 for a window in no stack.
  stackInset: (window: MetaWindow) => number;
  // Whether a (workspace, monitor) is in focus mode (PR-57): its layout is
  // suspended, so drags neither start from it nor drop onto it.
  isFocusMode: (workspaceId: number, monitorIndex: number) => boolean;
  // Whether tiling is off on a (workspace, monitor) (PR-15): drags there are
  // Mutter's own, and a drop there stays where it lands.
  isNoTiling: (workspaceId: number, monitorIndex: number) => boolean;
  // Moves a window's leaf to the tree of where the window now is, if it is
  // not there already.
  rehome: (window: MetaWindow) => void;
  // Ends a drag, off a monitor with tiling off, that tiled nothing: on a
  // tiled monitor the window floats where it was dropped.
  dropFree: (window: MetaWindow) => void;
}

type Rect = WorkAreaRect;
type Zone = "center" | "left" | "right" | "top" | "bottom";

type DropResolution =
  | { kind: "none" }
  // Onto a monitor with tiling off: the window leaves the tiles and stays.
  | { kind: "release" }
  | { kind: "snap-back"; previewRect: Rect }
  | { kind: "empty-monitor"; targetMon: number; previewRect: Rect }
  | { kind: "swap"; targetMon: number; target: MetaWindow; previewRect: Rect }
  // Ctrl held over a tile's centre: the window joins its stack (PR-39).
  | { kind: "stack"; targetMon: number; target: MetaWindow; previewRect: Rect }
  | {
      kind: "split-insert";
      targetMon: number;
      target: MetaWindow;
      axis: SplitAxis;
      place: "before" | "after";
      previewRect: Rect;
    };

type DragSession = {
  window: MetaWindow;
  workspaceId: number;
  sourceMon: number;
  sourceFrame: Rect | null;
  wasFloating: boolean;
  // Tiled in the model, but dragged as a floating window (PR-15).
  fromNoTiling: boolean;
  resolved: DropResolution;
  // Pointer position at grab-begin, and whether the pointer has since travelled
  // far enough for this grab to count as a drag. Until it has, the grab is
  // treated as a plain click: no overlay, no drop resolution.
  startX: number;
  startY: number;
  engaged: boolean;
  // Whether the primary button has been seen held in this grab. A tick that
  // finds it released afterwards runs between the release and grab-op-end:
  // the drop is in flight, and keeps what the last tick resolved, whatever
  // the modifiers do meanwhile (a Ctrl let go with the button).
  buttonSeen: boolean;
  // Hit-test cache valid for the duration of a drag: while DragController owns
  // grab-op state, the BSP model is not mutated, so per-monitor frame lists
  // can be cached and reused across ticks instead of rebuilt every frame.
  framesByMonitor: Map<number, WindowFrame[]>;    // gapped — used for hit-testing
  rawFramesByMonitor: Map<number, WindowFrame[]>; // un-gapped — used for split-preview math
};

// Resize grab-op received but cursor hasn't moved enough to lock an axis yet
// (only happens for diagonal corner grabs).
type ResizePendingCorner = {
  kind: "pending-corner";
  window: MetaWindow;
  workspaceId: number;
  monitorIndex: number;
  corner: Corner;
  startX: number;
  startY: number;
};

// Axis determined; actively adjusting the target split's ratio.
type ResizeLocked = {
  kind: "locked";
  window: MetaWindow;
  workspaceId: number;
  monitorIndex: number;
  targetSplit: SplitNode;
  splitLineOrigin: number; // x for vertical axis, y for horizontal axis
  splitLineTotal: number;  // width for vertical, height for horizontal
  edge: Edge; // window edge being dragged; defines where the split line lives
  // How far the dragged edge sits inside the window's tile: a stack's strip
  // and its gap above its shown window's top edge (PR-39), else 0.
  edgeInset: number;
  // When the node subtree containing the dragged window is itself a SplitNode
  // with the same axis, we adjust its ratio in tandem so the "far" child (the
  // window at the opposite end) stays stationary. This prevents W3 from
  // shifting when only the W1|W2 boundary is being dragged.
  companionSplit?: SplitNode;
  companionFarWidth?: number; // original pixel span of the far child (stays fixed)
  // How far targetSplit's ratio may go before a window on either side is
  // asked for less than its minimum size (PR-36). Fixed for the grab: neither
  // the windows' minimums nor the gaps change mid-drag.
  bounds: RatioBounds;
};

// No matching ancestor split for the dragged edge (or corner lock failed).
// Mutter handles the resize freely on both axes; on grab-op-end we relayout
// to snap the window back to its tile rect. No tick is needed.
type ResizeSnapBack = {
  kind: "snap-back";
  window: MetaWindow;
};

type ResizeSession = ResizePendingCorner | ResizeLocked | ResizeSnapBack;

// The drag tick's timeline repeats until stopped, so its length only has to
// be long enough not to matter.
const TICK_TIMELINE_MS = 1000;
const OVERLAY_BORDER_RADIUS_PX = 12;
// Minimum pixel dominance gap before a corner drag locks to one axis.
const CORNER_LOCK_THRESHOLD_PX = 10;
// Pointer travel required before a move grab engages the drop preview. Below
// this, merely holding a click on a titlebar would paint a full drop-zone
// preview and could resolve to a swap/split on release. Mirrors
// CORNER_LOCK_THRESHOLD_PX on the resize path.
const DRAG_ENGAGE_THRESHOLD_PX = 8;
// Smallest ratio change worth a relayout — below this the cursor moved less
// than a pixel for typical splits, so the layout would be identical.
const RATIO_EPSILON = 1 / 4096;
// Clutter.ModifierType.CONTROL_MASK — matches the third return of
// global.get_pointer(). Floating windows only auto-tile while this is held,
// and a drop in a tile's centre with it held stacks the window there
// (PR-39). Not Shift: during a move drag Mutter snaps the window to other
// windows' edges while Shift is held.
const CTRL_MASK = 1 << 2;
// Clutter.ModifierType.BUTTON1_MASK: the primary button, held through a
// pointer drag (a keyboard move holds none, and never sets buttonSeen).
const BUTTON1_MASK = 1 << 8;

type Edge = "n" | "s" | "e" | "w";
type Corner = "ne" | "nw" | "se" | "sw";

function cornerForOp(op: number): Corner | null {
  const { RESIZING_NE, RESIZING_NW, RESIZING_SE, RESIZING_SW } = Meta.GrabOp;
  if (op === RESIZING_NE) return "ne";
  if (op === RESIZING_NW) return "nw";
  if (op === RESIZING_SE) return "se";
  if (op === RESIZING_SW) return "sw";
  return null;
}

function edgeForOp(op: number): Edge | null {
  const { RESIZING_N, RESIZING_S, RESIZING_E, RESIZING_W } = Meta.GrabOp;
  if (op === RESIZING_N) return "n";
  if (op === RESIZING_S) return "s";
  if (op === RESIZING_E) return "e";
  if (op === RESIZING_W) return "w";
  return null;
}

function edgeForCorner(corner: Corner, axis: SplitAxis): Edge {
  if (axis === "vertical") return (corner === "ne" || corner === "se") ? "e" : "w";
  return (corner === "ne" || corner === "nw") ? "n" : "s";
}

function axisForEdge(edge: Edge): SplitAxis {
  return (edge === "e" || edge === "w") ? "vertical" : "horizontal";
}

// Whether the dragged edge is the line after the window's side of its split:
// its right or bottom edge, the window being in the split's first child.
function edgeOnFirst(edge: Edge): boolean {
  return edge === "e" || edge === "s";
}

function edgeCoord(frame: WorkAreaRect, edge: Edge): number {
  switch (edge) {
    case "n": return frame.y;
    case "s": return frame.y + frame.height;
    case "w": return frame.x;
    case "e": return frame.x + frame.width;
  }
}

function overlayStyle(accentHex: string, stacking = false): string {
  // 2 px solid border at full alpha + translucent fill.
  // Fill alpha is fixed at ~30% in the style; the widget's set_opacity
  // multiplies on top, so the user-controlled `drag-preview-opacity`
  // dims the whole overlay (border + fill) uniformly. A stack drop (PR-39)
  // covers the same tile as a swap, so it is told apart by a thicker
  // border over a lighter fill.
  const r = parseInt(accentHex.slice(1, 3), 16);
  const g = parseInt(accentHex.slice(3, 5), 16);
  const b = parseInt(accentHex.slice(5, 7), 16);
  return (
    `background-color: rgba(${r}, ${g}, ${b}, ${stacking ? 0.12 : 0.30});` +
    `border: ${stacking ? 6 : 2}px solid ${accentHex};` +
    `border-radius: ${OVERLAY_BORDER_RADIUS_PX}px;`
  );
}

// The zone of a tile the pointer is over: its centre, or the edge it is
// nearest. `f` is the share of the tile's width or height each edge zone takes.
function zoneFor(hit: WindowFrame, px: number, py: number, f: number): Zone {
  const dx = (px - hit.x) / hit.width;
  const dy = (py - hit.y) / hit.height;

  if (dx >= f && dx <= 1 - f && dy >= f && dy <= 1 - f) {
    return "center";
  }
  const dists = [
    { z: "left" as Zone, d: dx },
    { z: "right" as Zone, d: 1 - dx },
    { z: "top" as Zone, d: dy },
    { z: "bottom" as Zone, d: 1 - dy },
  ];
  dists.sort((a, b) => a.d - b.d);
  return dists[0].z;
}

// Edge zone: split-insert. Derive preview from the un-gapped tile rect so
// the split math matches the BSP tree, then apply gaps to the halves so the
// overlay reflects the final post-relayout positions (not the gapped hit rect
// divided by 2, which would be too small).
function splitInsertAt(
  hit: WindowFrame, zone: Exclude<Zone, "center">, rawFrames: WindowFrame[], workArea: WorkAreaRect,
  gapInner: number, gapOuter: number, targetMon: number,
): DropResolution {
  let axis: SplitAxis;
  let place: "before" | "after";
  const splitAxis: SplitAxis = (zone === "left" || zone === "right") ? "vertical" : "horizontal";
  const rawHit = rawFrames.find((f) => f.window === hit.window) ?? hit;
  const [rawFirst, rawSecond] = splitRect(rawHit, splitAxis, 0.5);
  const [gappedFirst] = applyGaps([{ window: hit.window, ...rawFirst }], workArea, gapInner, gapOuter);
  const [gappedSecond] = applyGaps([{ window: hit.window, ...rawSecond }], workArea, gapInner, gapOuter);
  let previewRect: Rect;
  switch (zone) {
    case "left":
      axis = "vertical";
      place = "before";
      previewRect = { x: gappedFirst.x, y: gappedFirst.y, width: gappedFirst.width, height: gappedFirst.height };
      break;
    case "right":
      axis = "vertical";
      place = "after";
      previewRect = { x: gappedSecond.x, y: gappedSecond.y, width: gappedSecond.width, height: gappedSecond.height };
      break;
    case "top":
      axis = "horizontal";
      place = "before";
      previewRect = { x: gappedFirst.x, y: gappedFirst.y, width: gappedFirst.width, height: gappedFirst.height };
      break;
    case "bottom":
    default:
      axis = "horizontal";
      place = "after";
      previewRect = { x: gappedSecond.x, y: gappedSecond.y, width: gappedSecond.width, height: gappedSecond.height };
      break;
  }

  return {
    kind: "split-insert",
    targetMon,
    target: hit.window,
    axis,
    place,
    previewRect,
  };
}

// The split whose line the dragged edge is, and the child of it that holds
// the dragged window; null when no ancestor has that edge as its line.
function splitForEdge(leaf: LeafNode, edge: Edge): { split: SplitNode; node: TreeNode } | null {
  const wantedAxis = axisForEdge(edge);
  // The dragged edge corresponds to a split line only when the focused leaf
  // sits on the correct side of that split: e/s edges → leaf descended via
  // `first` (split line is to the right/bottom of leaf); w/n edges → leaf
  // descended via `second` (split line is to the left/top). Without this
  // check we'd lock onto the nearest matching-axis ancestor regardless of
  // which side the leaf is on, which produces wrong ratios (the dragged
  // edge would be at the SplitNode's outer boundary, not its split line).
  const wantsFirst = edgeOnFirst(edge);

  let node: TreeNode = leaf;
  let split: SplitNode | null = leaf.parent;
  while (split) {
    if (split.axis === wantedAxis && (split.first === node) === wantsFirst) {
      break;
    }
    node = split;
    split = split.parent;
  }
  return split ? { split, node } : null;
}

type Companion = { split: SplitNode; farWidth: number };

// If the subtree that contains the dragged window (node) is itself a
// SplitNode on the same axis, track it as a "companion". When the outer
// split ratio changes, the companion's ratio is also updated to keep the
// far child (the window at the opposite end of the companion) stationary.
// Example: tree Root(W1, Inner(W2, W3)) — dragging W2's left border locks
// onto Root; Inner is the companion and W3 is the far child that stays put.
function companionOf(tree: TreeNode, node: TreeNode, edge: Edge, workArea: WorkAreaRect): Companion | null {
  const wantedAxis = axisForEdge(edge);
  const wantsFirst = edgeOnFirst(edge);
  if (node.kind !== "split" || node.axis !== wantedAxis) return null;
  const companionRect = splitNodeRect(tree, node, workArea);
  if (!companionRect) return null;
  const totalSpan = wantedAxis === "vertical" ? companionRect.width : companionRect.height;
  // Far child = opposite end from the dragged edge.
  // wantsFirst=false (e.g. "w"): node=split.second, far = node.second
  // wantsFirst=true  (e.g. "e"): node=split.first,  far = node.first
  const firstSpan = Math.round(node.ratio * totalSpan);
  const secondSpan = totalSpan - firstSpan;
  const farSpan = wantsFirst ? firstSpan : secondSpan;
  if (farSpan > 0 && farSpan < totalSpan) return { split: node, farWidth: farSpan };
  return null;
}

export class DragController {
  private readonly log = new Logger("DragController");
  private readonly hooks: DragHooks;
  // Windows under a grab of ours, left out of relayouts until it ends.
  private readonly dragging = new Set<MetaWindow>();

  private grabBeginId: number | null = null;
  private grabEndId: number | null = null;
  // A centred focus-mode window under a move grab, put back at grab end.
  private pinnedMove: MetaWindow | null = null;
  private timeline: Clutter.Timeline | null = null;
  private overlay: ReturnType<typeof makeOverlay> | null = null;
  private session: DragSession | null = null;
  private resizeSession: ResizeSession | null = null;

  constructor(hooks: DragHooks) {
    this.hooks = hooks;
  }

  start(): void {
    if (this.grabBeginId !== null) return;
    this.grabBeginId = global.display.connect(
      "grab-op-begin", (_display, window: MetaWindow, op: Meta.GrabOp) => this.onGrabBegin(window, op),
    );
    this.grabEndId = global.display.connect("grab-op-end", (_display, window: MetaWindow) => this.onGrabEnd(window));
  }

  destroy(): void {
    if (this.grabBeginId !== null) {
      global.display.disconnect(this.grabBeginId);
      this.grabBeginId = null;
    }
    if (this.grabEndId !== null) {
      global.display.disconnect(this.grabEndId);
      this.grabEndId = null;
    }
    this.stopTick();
    this.tearDownOverlay();
    this.session = null;
    this.resizeSession = null;
    this.pinnedMove = null;
    this.dragging.clear();
  }

  isDragging(window: MetaWindow): boolean {
    return this.dragging.has(window);
  }

  anyDragging(): boolean {
    return this.dragging.size > 0;
  }

  forget(window: MetaWindow): void {
    this.dragging.delete(window);
  }

  // A drag-resize holding a split: the one grab that relayouts as the pointer
  // moves. A move drag or a held window does not.
  isResizing(): boolean {
    return this.resizeSession?.kind === "locked";
  }

  private onGrabBegin(window: MetaWindow, op: Meta.GrabOp): void {
    const {
      MOVING, MOVING_UNCONSTRAINED,
      RESIZING_N, RESIZING_S, RESIZING_E, RESIZING_W,
      RESIZING_NE, RESIZING_NW, RESIZING_SE, RESIZING_SW,
    } = Meta.GrabOp;

    const isMove = op === MOVING || op === MOVING_UNCONSTRAINED;
    const isCardinal = op === RESIZING_N || op === RESIZING_S || op === RESIZING_E || op === RESIZING_W;
    const isCorner = op === RESIZING_NE || op === RESIZING_NW || op === RESIZING_SE || op === RESIZING_SW;

    // A cascade following the window's frame would hold the window at its
    // tile while the grab moves the frame (PR-79). Any grab: a resize drag is
    // also caught by the cascade's own size check, but only once it resizes.
    if (isMove || isCardinal || isCorner) this.hooks.endFollowingAnimation(window);

    if (isCardinal || isCorner) {
      this.onResizeGrabBegin(window, op, isCorner);
      return;
    }

    // Explicit allowlist: only pointer-driven move ops. A bitmask test against
    // MOVING is too permissive — depending on Mutter version it can match
    // resize ops that share the WINDOW_BASE bit. Plain titlebar drag is
    // MOVING; Super+drag is MOVING_UNCONSTRAINED.
    if (!isMove) {
      return;
    }
    this.onMoveGrabBegin(window);
  }

  private onMoveGrabBegin(window: MetaWindow): void {
    if (!this.hooks.tracker.isManaged(window)) return;

    const workspaceId = this.hooks.workspaceManager.getWorkspaceIdForWindow(window);
    const sourceMon = this.hooks.workspaceManager.getMonitorIndexForWindow(window);
    const wasFloating = this.hooks.floating.isFloating(window);
    // Focus mode (PR-57): the centred window is held like a tile, but has no
    // tiles to be dropped on. Mutter moves it for the grab, and the relayout
    // at its end puts it back.
    if (!wasFloating && this.hooks.isFocusMode(workspaceId, sourceMon)) {
      this.dragging.add(window);
      this.pinnedMove = window;
      this.log.debug("drag begin in focus mode: %s snaps back", window.get_title() ?? "?");
      return;
    }

    // Dragged off a monitor with tiling off (PR-15), a window is handled as a
    // floating one: tiled only with Ctrl, floating where it is dropped
    // otherwise.
    const fromNoTiling = !wasFloating && this.hooks.isNoTiling(workspaceId, sourceMon);
    const floats = wasFloating || fromNoTiling;

    let sourceFrame: Rect | null = null;
    if (!floats) {
      const tree = this.hooks.model.treeFor(workspaceId, sourceMon);
      const leaf = tree ? findLeaf(tree, window) : null;
      if (tree && leaf) {
        const workArea = this.hooks.workspaceManager.getWorkAreaForMonitor(workspaceId, sourceMon);
        const r = leafRect(tree, leaf, workArea);
        if (r) {
          const gapInner = this.hooks.settings?.gapInner ?? 0;
          const gapOuter = this.hooks.settings?.gapOuter ?? 0;
          const [gapped] = applyGaps([{ window, ...r }], workArea, gapInner, gapOuter);
          sourceFrame = { x: gapped.x, y: gapped.y, width: gapped.width, height: gapped.height };
        }
      }
    } else {
      const fr = window.get_frame_rect();
      sourceFrame = { x: fr.x, y: fr.y, width: fr.width, height: fr.height };
    }

    const [startX, startY] = global.get_pointer();

    this.session = {
      window,
      workspaceId,
      sourceMon,
      sourceFrame,
      wasFloating: floats,
      fromNoTiling,
      resolved: { kind: "none" },
      framesByMonitor: new Map(),
      rawFramesByMonitor: new Map(),
      startX,
      startY,
      engaged: false,
      buttonSeen: false,
    };

    // Marked unconditionally, threshold or not: the window is under a real
    // Mutter grab even during a sub-threshold hold, and a relayout landing
    // there would fight it. A never-engaged grab ends as "none", whose
    // requestRelayout() finds every window within a pixel of its tile.
    this.dragging.add(window);
    // The overlay is built lazily on first engagement (see engage), so a plain
    // click costs no St.Widget and no accent-colour Gio.Settings read.
    this.startTick(window);
    this.log.debug("drag begin: %s (floating=%s)", window.get_title() ?? "?", wasFloating);
  }

  private onGrabEnd(window: MetaWindow): void {
    if (this.resizeSession && this.resizeSession.window === window) {
      this.finalizeResize();
      return;
    }
    if (this.pinnedMove === window) {
      this.pinnedMove = null;
      this.dragging.delete(window);
      this.hooks.requestRelayout();
      this.log.debug("drag end in focus mode: %s", window.get_title() ?? "?");
      return;
    }

    const session = this.session;
    if (!session || session.window !== window) return;

    this.stopTick();
    this.tearDownOverlay();
    this.session = null;
    this.dragging.delete(window);
    const resolved = session.resolved;
    this.log.debug("drag end: %s -> %s", window.get_title() ?? "?", resolved.kind);
    this.applyDrop(session, resolved);
  }

  // Carries out the drop the last tick resolved. The grab's own state is
  // already torn down, so the dragged window is in the relayouts this asks for.
  private applyDrop(session: DragSession, resolved: DropResolution): void {
    const window = session.window;
    switch (resolved.kind) {
      case "release":
        this.hooks.rehome(window);
        this.hooks.requestRelayout();
        return;

      case "none":
      case "snap-back":
        if (session.fromNoTiling) this.hooks.dropFree(window);
        this.hooks.requestRelayout();
        return;

      case "swap": {
        // Both windows must still live in trees on this workspace, and the
        // incoming windows must fit their new tiles once the splits make
        // what room they can (PR-55). Otherwise nothing changes and the
        // relayout snaps the dragged window back to its own tile.
        if (!this.hooks.trySwap(session.workspaceId, session.window, resolved.target)) {
          this.hooks.requestRelayout();
          return;
        }
        this.hooks.requestRelayout();
        return;
      }

      case "stack": {
        // Into the target's stack, shown there. A floating window is
        // un-floated only once it is in.
        if (!this.hooks.stackOnto(session.window, resolved.target)) {
          if (session.fromNoTiling) this.hooks.dropFree(window);
          this.hooks.requestRelayout();
          return;
        }
        if (session.wasFloating) {
          this.hooks.floating.restore(session.window);
          this.hooks.forgetFloatOrigin(session.window);
        }
        return;
      }

      case "empty-monitor": {
        if (session.wasFloating) {
          this.hooks.floating.restore(session.window);
          this.hooks.forgetFloatOrigin(session.window);
        }
        // Also for one dragged as floating from a tree (PR-15); a floating
        // window has no leaf to remove.
        this.hooks.model.placeAlone(session.window, session.workspaceId, resolved.targetMon);
        this.hooks.requestRelayout();
        return;
      }

      case "split-insert": {
        // The splits above the new tile are refit to make room for it. A
        // window that would not fit on the side the preview showed, even
        // then, is refused rather than stacked some other way (PR-35): the
        // model is left exactly as it was, and the relayout snaps a tiled
        // window back to its tile. A floating one stays floating where it
        // was dropped, and is un-floated only once the insert is accepted.
        if (!this.hooks.tryInsertNextTo(
          session.workspaceId, session.window, resolved.targetMon, resolved.target,
          resolved.axis, resolved.place,
        )) {
          if (session.fromNoTiling) this.hooks.dropFree(window);
          this.hooks.requestRelayout();
          return;
        }
        if (session.wasFloating) {
          this.hooks.floating.restore(session.window);
          this.hooks.forgetFloatOrigin(session.window);
        }
        this.hooks.requestRelayout();
        return;
      }
    }
  }

  // Ticks once per frame of the display the dragged window is on (PR-66), and
  // only while a grab needs it. A timeline, not a before-redraw later: it
  // keeps the frame clock running, where a later waits for something else to
  // repaint, and a pointer moving over a still scene repaints nothing. Its
  // actor is the window's own, which is mapped for the whole grab. The drop
  // preview would not do: it is built only once a move drag engages, and a
  // resize has none.
  private startTick(window: MetaWindow): void {
    if (this.timeline !== null) return;
    // The fallback is defensive only: a managed window has an actor.
    const actor = window.get_compositor_private() as MetaWindowActor | null ?? Main.uiGroup;
    this.timeline = new Clutter.Timeline({ actor, duration: TICK_TIMELINE_MS, repeat_count: -1 });
    this.timeline.connect("new-frame", () => this.tick());
    this.timeline.start();
  }

  private stopTick(): void {
    const timeline = this.timeline;
    this.timeline = null;
    timeline?.stop();
  }

  // The drag tick's timeline, while a grab runs it (PR-67).
  pendingSources(): number {
    return this.timeline !== null ? 1 : 0;
  }

  private tick(): void {
    work.dragTicks += 1;
    if (this.resizeSession) {
      this.tickResize();
      return;
    }

    const session = this.session;
    if (!session) return;

    const [px, py, mods] = global.get_pointer();
    if ((mods & BUTTON1_MASK) !== 0) session.buttonSeen = true;
    else if (session.buttonSeen) return;

    if (!session.engaged && !this.engage(session, px, py)) return;

    const resolved = this.resolveDrop(session, px, py, mods);
    session.resolved = resolved;
    if (resolved.kind === "none" || resolved.kind === "release") this.hideOverlay();
    else this.showOverlay(resolved.previewRect, resolved.kind === "stack");
  }

  // Require real pointer travel before the drop preview engages, so that
  // merely holding a click is not a drag. Engagement is sticky for the life
  // of the grab — re-testing the distance every tick would make the overlay
  // flicker off whenever the cursor wandered back toward the press point.
  // Returns whether the drag is engaged.
  private engage(session: DragSession, px: number, py: number): boolean {
    if (Math.hypot(px - session.startX, py - session.startY) < DRAG_ENGAGE_THRESHOLD_PX) {
      session.resolved = { kind: "none" };
      return false;
    }
    session.engaged = true;
    const accent = readAccentHex();
    this.overlay ??= makeOverlay(
      this.hooks.settings?.dragPreviewOpacity ?? 0.4,
      (stacking) => overlayStyle(accent, stacking),
    );
    this.log.debug("drag engaged: %s", session.window.get_title() ?? "?");
    return true;
  }

  // Where the window would go if dropped at the pointer now.
  private resolveDrop(session: DragSession, px: number, py: number, mods: number): DropResolution {
    // Floating windows drag freely by default. Only engage drop-preview /
    // auto-tile when the user is explicitly holding Ctrl. Tiled drags are
    // always live (the user already opted into tiling for those windows).
    if (session.wasFloating && (mods & CTRL_MASK) === 0) return { kind: "none" };

    // Find which monitor the cursor is over (work-area hit test).
    const monitorCount = this.hooks.workspaceManager.getMonitorCount();
    let cursorMon = -1;
    let workArea: WorkAreaRect | null = null;
    for (let m = 0; m < monitorCount; m += 1) {
      const wa = this.hooks.workspaceManager.getWorkAreaForMonitor(session.workspaceId, m);
      if (px >= wa.x && px < wa.x + wa.width && py >= wa.y && py < wa.y + wa.height) {
        cursorMon = m;
        workArea = wa;
        break;
      }
    }

    if (cursorMon < 0 || !workArea) return { kind: "none" };

    const gapInner = this.hooks.settings?.gapInner ?? 0;
    const gapOuter = this.hooks.settings?.gapOuter ?? 0;

    // A monitor in focus mode takes no drops: its tiles are not on screen.
    if (this.hooks.isFocusMode(session.workspaceId, cursorMon)) return { kind: "none" };

    // A tiled window dropped where tiling is off stays where it is dropped.
    if (this.hooks.isNoTiling(session.workspaceId, cursorMon)) {
      return session.wasFloating ? { kind: "none" } : { kind: "release" };
    }

    const tree = this.hooks.model.treeFor(session.workspaceId, cursorMon);
    if (!tree) {
      // Empty monitor: dragged window becomes the root tile. Preview matches
      // the actual post-relayout position (single tile → all sides flush → gapOuter).
      const [gappedArea] = applyGaps([{ window: session.window, ...workArea }], workArea, gapInner, gapOuter);
      const previewRect: Rect = { x: gappedArea.x, y: gappedArea.y, width: gappedArea.width, height: gappedArea.height };
      return { kind: "empty-monitor", targetMon: cursorMon, previewRect };
    }

    return this.resolveOnTiles(session, tree, cursorMon, workArea, gapInner, gapOuter, px, py, mods);
  }

  // A drop on a monitor with tiles: onto the tile under the pointer, or back
  // onto the window's own.
  private resolveOnTiles(
    session: DragSession, tree: TreeNode, cursorMon: number, workArea: WorkAreaRect,
    gapInner: number, gapOuter: number, px: number, py: number, mods: number,
  ): DropResolution {
    let frames = session.framesByMonitor.get(cursorMon);
    let rawFrames = session.rawFramesByMonitor.get(cursorMon);
    if (!frames || !rawFrames) {
      rawFrames = flattenToFrames(tree, workArea);
      frames = applyGaps(rawFrames, workArea, gapInner, gapOuter);
      session.framesByMonitor.set(cursorMon, frames);
      session.rawFramesByMonitor.set(cursorMon, rawFrames);
    }
    let hit: WindowFrame | null = null;
    for (const f of frames) {
      // Skip the dragged window itself; it should not be a drop target.
      if (f.window === session.window) continue;
      if (px >= f.x && px < f.x + f.width && py >= f.y && py < f.y + f.height) {
        hit = f;
        break;
      }
    }

    if (!hit) {
      // Cursor over our own source tile? That's snap-back.
      // For floating sources there's no source tile to compare against.
      if (!session.wasFloating && session.sourceFrame) {
        const sf = session.sourceFrame;
        if (px >= sf.x && px < sf.x + sf.width && py >= sf.y && py < sf.y + sf.height) {
          return { kind: "snap-back", previewRect: sf };
        }
      }
      return { kind: "none" };
    }

    const zone = zoneFor(hit, px, py, this.hooks.settings?.dragZoneEdgeFraction ?? 0.25);

    // (Self-hit is impossible — the loop above skips session.window. Snap-back
    // for cursor-over-source-tile is handled by the no-hit branch above using
    // session.sourceFrame.)

    if (zone === "center") {
      const fullRect: Rect = { x: hit.x, y: hit.y, width: hit.width, height: hit.height };
      // Ctrl turns the centre into a stack drop (PR-39). A floating window
      // drops only with Ctrl held, so it always stacks there.
      if (session.wasFloating || (mods & CTRL_MASK) !== 0) {
        return { kind: "stack", targetMon: cursorMon, target: hit.window, previewRect: fullRect };
      }
      return {
        kind: "swap",
        targetMon: cursorMon,
        target: hit.window,
        previewRect: fullRect,
      };
    }

    return splitInsertAt(hit, zone, rawFrames, workArea, gapInner, gapOuter, cursorMon);
  }

  private onResizeGrabBegin(window: MetaWindow, op: number, isCorner: boolean): void {
    if (!this.hooks.tracker.isManaged(window)) return;
    if (this.hooks.floating.isFloating(window)) return; // pass through to native Mutter resize

    const workspaceId = this.hooks.workspaceManager.getWorkspaceIdForWindow(window);
    const monitorIndex = this.hooks.workspaceManager.getMonitorIndexForWindow(window);
    // Tiling off (PR-15): no splits to resize, and nothing to snap back to.
    if (this.hooks.isNoTiling(workspaceId, monitorIndex)) return;
    let session: ResizeSession;
    let needsTick = true;
    if (this.hooks.isFocusMode(workspaceId, monitorIndex)) {
      // Focus mode (PR-57): no splits to resize. The centred window is held
      // like a tile: Mutter resizes it for the grab, and the relayout at its
      // end puts it back.
      session = { kind: "snap-back", window };
      needsTick = false;
    } else if (isCorner) {
      const corner = cornerForOp(op);
      if (!corner) return;
      const [px, py] = global.get_pointer();
      session = {
        kind: "pending-corner",
        window,
        workspaceId,
        monitorIndex,
        corner,
        startX: px,
        startY: py,
      };
    } else {
      const edge = edgeForOp(op);
      if (!edge) return;
      const locked = this.buildLockedSession(window, workspaceId, monitorIndex, edge);
      if (locked) {
        session = locked;
      } else {
        // No matching ancestor split — Mutter resizes freely; finalizeResize
        // on grab-op-end will snap the window back to its tile rect.
        session = { kind: "snap-back", window };
        needsTick = false;
      }
    }

    this.dragging.add(window);
    this.resizeSession = session;
    if (needsTick) this.startTick(window);
    this.log.debug("resize begin (%s, %s): %s", isCorner ? "corner" : "cardinal", session.kind, window.get_title() ?? "?");
  }

  private buildLockedSession(
    window: MetaWindow,
    workspaceId: number,
    monitorIndex: number,
    edge: Edge,
  ): ResizeLocked | null {
    const tree = this.hooks.model.treeFor(workspaceId, monitorIndex);
    if (!tree) return null;

    const focusedLeaf = findLeaf(tree, window);
    if (!focusedLeaf) return null;

    const wantedAxis = axisForEdge(edge);
    const found = splitForEdge(focusedLeaf, edge);
    if (!found) return null; // no ancestor where this edge is a split line — no-op
    const { split, node } = found;

    const workArea = this.hooks.workspaceManager.getWorkAreaForMonitor(workspaceId, monitorIndex);
    const splitRect = splitNodeRect(tree, split, workArea);
    if (!splitRect) return null;

    const splitLineTotal = wantedAxis === "vertical" ? splitRect.width : splitRect.height;
    // Degenerate span would make ratio derivation produce ±Infinity or NaN
    // and corrupt SplitNode.ratio for all subsequent layouts. Reject and let
    // the caller fall through to snap-back.
    if (splitLineTotal <= 0) return null;

    const companion = companionOf(tree, node, edge, workArea);
    const companionSplit = companion?.split;
    const companionFarWidth = companion?.farWidth;
    const bounds = this.lockedBounds(split, splitLineTotal, edge, companion);

    return {
      kind: "locked",
      window,
      workspaceId,
      monitorIndex,
      targetSplit: split,
      splitLineOrigin: wantedAxis === "vertical" ? splitRect.x : splitRect.y,
      splitLineTotal,
      edge,
      // The strip is along the top: only the top edge is inset.
      edgeInset: edge === "n" ? this.hooks.stackInset(window) : 0,
      companionSplit,
      companionFarWidth,
      bounds,
    };
  }

  // How far a locked split's ratio may go before a window on either side is
  // asked for less than its minimum size.
  private lockedBounds(
    split: SplitNode, splitLineTotal: number, edge: Edge, companion: Companion | null,
  ): RatioBounds {
    const wantedAxis = axisForEdge(edge);
    const wantsFirst = edgeOnFirst(edge);
    const gapInner = this.hooks.settings?.gapInner ?? 0;
    const gapOuter = this.hooks.settings?.gapOuter ?? 0;
    const bounds = ratioBounds(split, splitLineTotal, this.hooks.minFrameSize, gapInner, gapOuter);
    // ratioBounds treats the companion's side as a split that keeps its ratio,
    // but tickResize changes the companion's ratio on every tick so that its
    // far child keeps a fixed pixel width. What bounds that side is the near
    // child's minimum plus that fixed width. The share formula is badly off
    // here: with the far child at its minimum it pins the bound to the
    // current ratio, and the drag does nothing at all.
    if (companion) {
      // The companion's child next to the dragged edge.
      const near = wantsFirst ? companion.split.second : companion.split.first;
      const sideMin =
        subtreeMinSpan(near, wantedAxis, this.hooks.minFrameSize, leafGapFor(gapInner, gapOuter)) +
        companion.farWidth;
      // The companion is the side the dragged edge belongs to: split.first
      // when the edge is e/s, split.second when it is w/n.
      if (wantsFirst) bounds.lo = sideMin / splitLineTotal;
      else bounds.hi = 1 - sideMin / splitLineTotal;
    }
    return bounds;
  }

  private tickResize(): void {
    const session = this.resizeSession;
    if (!session) return;
    if (session.kind === "snap-back") return; // no work until grab-op-end

    if (session.kind === "pending-corner") {
      this.lockCorner(session);
      return; // a locked session applies its ratio from the next tick
    }

    // Read the dragged window's actual frame — Mutter's truth — and derive the
    // ratio from where the dragged edge has landed. Because we compute the
    // ratio FROM the window's frame, the dragged window's tile matches where
    // it already is; the relayout leaves it out while it is dragged, so there
    // is no fight and no jitter. Only the sibling subtree gets repositioned.
    const frame = session.window.get_frame_rect();
    // The tile's edge: a stack's shown window starts below its strip.
    const edgePos = edgeCoord(frame, session.edge) - session.edgeInset;
    // The gapped window edge sits inside the un-gapped split line by the same
    // amount applyGaps applied: ceilHalf for right/bottom (E/S) sides,
    // floorHalf for left/top (N/W) sides. Add it back to recover the split line.
    const gapInner = this.hooks.settings?.gapInner ?? 0;
    const floorHalf = Math.floor(gapInner / 2);
    const ceilHalf = gapInner - floorHalf;
    const wantsFirst = edgeOnFirst(session.edge);
    const splitEdge = edgePos + (wantsFirst ? ceilHalf : -floorHalf);
    const computed = (splitEdge - session.splitLineOrigin) / session.splitLineTotal;
    // At hard boundaries (RATIO_MIN, RATIO_MAX) and where a window on the shrinking side
    // reaches its minimum size, the split stops at the bound itself, not at
    // the last tick before it: one tick of a fast drag can jump from well
    // inside to well past a bound, and the release must still land the
    // neighbour exactly at it. Mutter keeps resizing the dragged window past
    // the bound for the rest of the grab, over its neighbour; the relayout at
    // grab-op-end snaps it back. Once there, the RATIO_EPSILON check below
    // keeps further ticks from relayouting.
    const proposed = Math.min(RATIO_MAX, Math.max(RATIO_MIN, computed));
    const ratio = constrainRatio(session.targetSplit.ratio, proposed, session.bounds);
    if (Math.abs(ratio - session.targetSplit.ratio) < RATIO_EPSILON) return;
    this.hooks.model.moveSplit(session.targetSplit, ratio);

    this.moveCompanion(session, ratio, wantsFirst);
    this.hooks.requestRelayout();
  }

  // A corner grab locks to the axis the pointer has clearly moved along.
  private lockCorner(session: ResizePendingCorner): void {
    const [px, py] = global.get_pointer();
    const dx = Math.abs(px - session.startX);
    const dy = Math.abs(py - session.startY);
    // Wait until one axis clearly dominates before locking.
    if (Math.abs(dx - dy) < CORNER_LOCK_THRESHOLD_PX) return;
    const wantedAxis: SplitAxis = dx > dy ? "vertical" : "horizontal";
    const lockedEdge = edgeForCorner(session.corner, wantedAxis);
    const locked = this.buildLockedSession(session.window, session.workspaceId, session.monitorIndex, lockedEdge);
    if (!locked) {
      // Locked axis has no matching ancestor — keep dragging marked so
      // Mutter's free resize doesn't trigger relayout fights, and snap back
      // on grab-op-end.
      this.resizeSession = { kind: "snap-back", window: session.window };
      this.stopTick();
      return;
    }
    this.resizeSession = locked;
  }

  // Adjust companion split to keep its far child stationary. The companion's
  // new total span is derived from the same integer-split formula that
  // flattenToFrames will use, so companion.ratio stays in sync.
  private moveCompanion(session: ResizeLocked, ratio: number, wantsFirst: boolean): void {
    if (session.companionSplit === undefined || session.companionFarWidth === undefined) return;
    const firstSpan = Math.round(ratio * session.splitLineTotal);
    const secondSpan = session.splitLineTotal - firstSpan;
    const companionNewTotal = wantsFirst ? firstSpan : secondSpan;
    if (companionNewTotal > 0) {
      // wantsFirst=true: far = companion.first → ratio = farWidth / total
      // wantsFirst=false: far = companion.second → ratio = 1 - farWidth / total
      const raw = wantsFirst
        ? session.companionFarWidth / companionNewTotal
        : 1 - session.companionFarWidth / companionNewTotal;
      this.hooks.model.moveSplit(session.companionSplit, Math.max(RATIO_MIN, Math.min(RATIO_MAX, raw)));
    }
  }

  private finalizeResize(): void {
    const session = this.resizeSession;
    if (!session) return;
    this.resizeSession = null;
    this.stopTick();
    // Order matters: unmark before relayout so the dragged window is included
    // in the final frames and snapped back to its tile rect (the relayout
    // filter in performRelayout otherwise excludes it).
    this.dragging.delete(session.window);
    this.hooks.requestRelayout();
    this.log.debug("resize end (%s): %s", session.kind, session.window.get_title() ?? "?");
  }

  private showOverlay(rect: Rect, stacking = false): void {
    if (!this.overlay) return;
    this.overlay.show(rect, stacking);
  }

  private hideOverlay(): void {
    if (!this.overlay) return;
    this.overlay.hide();
  }

  private tearDownOverlay(): void {
    if (this.overlay) {
      this.overlay.destroy();
      this.overlay = null;
    }
  }
}

function makeOverlay(opacity: number, style: (stacking: boolean) => string): {
  show: (rect: Rect, stacking: boolean) => void;
  hide: () => void;
  destroy: () => void;
} {
  // Named for the sandbox's frame trace, which finds it in uiGroup.
  const widget = new St.Widget({ name: "parquet-drag-preview", reactive: false });
  let lastStacking = false;
  widget.set_style(style(lastStacking));
  widget.set_opacity(Math.max(0, Math.min(255, Math.round(opacity * 255))));
  widget.hide();
  Main.uiGroup.add_child(widget);

  let lastRect: Rect | null = null;

  return {
    show(rect: Rect, stacking: boolean): void {
      if (stacking !== lastStacking) {
        lastStacking = stacking;
        widget.set_style(style(stacking));
      }
      if (
        !lastRect ||
        lastRect.x !== rect.x ||
        lastRect.y !== rect.y ||
        lastRect.width !== rect.width ||
        lastRect.height !== rect.height
      ) {
        widget.set_position(rect.x, rect.y);
        widget.set_size(rect.width, rect.height);
        lastRect = { ...rect };
      }
      widget.show();
    },
    hide(): void {
      widget.hide();
      lastRect = null;
    },
    destroy(): void {
      try {
        Main.uiGroup.remove_child(widget);
      } catch {
        // ignore
      }
      widget.destroy();
    },
  };
}
