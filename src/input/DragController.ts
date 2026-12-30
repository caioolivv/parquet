// SPDX-License-Identifier: GPL-3.0-or-later

import Clutter from "gi://Clutter";
import Meta from "gi://Meta";
import St from "gi://St";

import * as Main from "resource:///org/gnome/shell/ui/main.js";

import { dropOnTile, type DropResolution } from "../model/Drop.js";
import type { FloatingState } from "../model/FloatingState.js";
import { applyGaps } from "../model/Gaps.js";
import type { LayoutModel } from "../model/LayoutModel.js";
import {
  findLeaf,
  flattenToFrames,
  type LeafNode,
  leafRect,
  membersOf,
  type SplitNode,
  splitNodeRect,
  type TreeNode,
} from "../model/LayoutTree.js";
import { Logger } from "../model/Logger.js";
import {
  constrainRatio,
  leafGapFor,
  RATIO_MAX,
  RATIO_MIN,
  ratioBounds,
  type RatioBounds,
  subtreeMinSpan,
} from "../model/MinSize.js";
import { work } from "../model/Stats.js";
import { transientAncestor } from "../model/Transients.js";
import type {
  MetaWindow,
  MetaWindowActor,
  SplitAxis,
  WindowFrame,
  WindowGrab,
  WorkAreaRect,
} from "../model/types.js";
import { readAccentHex } from "../shell/Accent.js";
import type { Settings } from "../shell/Settings.js";
import type { WindowTracker } from "../shell/WindowTracker.js";
import type { WorkspaceManager } from "../shell/WorkspaceManager.js";

// Owns active move and resize grabs and their previews. Translates pointer
// movement into layout edits while keeping grabbed windows out of relayouts.

// What a drag asks of its owner.
export interface DragHooks {
  model: LayoutModel;
  tracker: WindowTracker;
  workspaceManager: WorkspaceManager;
  floating: FloatingState;
  settings: Settings | undefined;
  requestRelayout: () => void;
  animationsEnabled: () => boolean;
  // Ends an animation of ours that follows the window's frame, which
  // would otherwise go on drawing it toward a tile while the grab moves it.
  endFollowingAnimation: (w: MetaWindow) => void;
  minFrameSize: (w: MetaWindow) => { width: number; height: number };
  trySwap: (workspaceId: number, a: MetaWindow, b: MetaWindow) => boolean;
  // Moves a window beside a target tile, or refuses with nothing changed
  // when it would not fit there.
  tryInsertNextTo: (
    workspaceId: number,
    window: MetaWindow,
    targetMon: number,
    target: MetaWindow,
    axis: SplitAxis,
    place: "before" | "after",
  ) => boolean;
  // Puts a window in a stack with a tiled window, or refuses with
  // nothing changed.
  stackOnto: (window: MetaWindow, target: MetaWindow) => boolean;
  moveLeaf: (
    workspaceId: number,
    window: MetaWindow,
    targetMon: number,
    insertion: { target: MetaWindow; axis: SplitAxis; place: "before" | "after" } | null,
  ) => boolean;
  stackLeafOnto: (workspaceId: number, window: MetaWindow, targetMon: number, target: MetaWindow) => boolean;
  restInTile: (window: MetaWindow, grabbedAt: WorkAreaRect) => RestInTile | null;
  // Whether a (workspace, monitor) is in focus mode: its layout is
  // suspended, so drags neither start from it nor drop onto it.
  isFocusMode: (workspaceId: number, monitorIndex: number) => boolean;
  // Whether tiling is off on a (workspace, monitor): drags there are
  // Mutter's own, and a drop there stays where it lands.
  isNoTiling: (workspaceId: number, monitorIndex: number) => boolean;
  // Moves a window's leaf to the tree of where the window now is, if it is
  // not there already.
  rehome: (window: MetaWindow) => void;
  // Ends an Alt-drop, or a drag off a monitor with tiling off that tiled
  // nothing: the window floats where it was dropped, or, on a monitor with
  // tiling off, only stays there.
  dropFloat: (window: MetaWindow) => void;
}

// A window's tile, and its frame at rest there: below a stack's strip, and
// smaller than its room if its client's maximum size is. On an axis where it is
// smaller, it rests where it was grabbed: it need not be in the middle yet.
export interface RestInTile {
  tile: WorkAreaRect;
  frame: WorkAreaRect;
}

type Rect = WorkAreaRect;
type DragSession = {
  window: MetaWindow;
  workspaceId: number;
  sourceMon: number;
  sourceFrame: Rect | null;
  wasFloating: boolean;
  wholeStack: boolean;
  // Tiled in the model, but dragged as a floating window.
  fromNoTiling: boolean;
  // The centered window of focus mode: it has no tiles to be dropped on.
  inFocusMode: boolean;
  resolved: DropResolution;
  // Pointer position at grab-begin, and whether the pointer has since traveled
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
  // Hit-test cache for the drag: the model is not mutated while a grab runs,
  // so per-monitor frame lists are reused across ticks.
  framesByMonitor: Map<number, WindowFrame[]>; // gapped — used for hit-testing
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
  grabbedAt: Rect;
};

// Axis determined; actively adjusting the target split's ratio.
type ResizeLocked = {
  kind: "locked";
  window: MetaWindow;
  workspaceId: number;
  monitorIndex: number;
  targetSplit: SplitNode;
  splitLineOrigin: number; // x for vertical axis, y for horizontal axis
  splitLineTotal: number; // width for vertical, height for horizontal
  edge: Edge; // window edge being dragged; defines where the split line lives
  // How far right of or below its tile's edge the dragged edge is at rest: 0
  // for a window that fills its tile (see restInTile).
  edgeInset: number;
  // When the subtree containing the dragged window is itself a SplitNode on
  // the same axis, its ratio is adjusted in tandem so its far child (the one
  // at the opposite end) stays stationary.
  companionSplit?: SplitNode;
  companionFarWidth?: number; // original pixel span of the far child (stays fixed)
  // How far targetSplit's ratio may go before a window on either side is
  // asked for less than its minimum size. Fixed for the grab: neither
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
const DRAG_PREVIEW_OPACITY = 0.4;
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
// and a drop in a tile's center with it held stacks the window there. Not
// Shift, which Mutter uses for edge snapping during a move (see docs/mutter.md,
// "Size and position changes").
const CTRL_MASK = 1 << 2;
// Clutter.ModifierType.MOD1_MASK: Alt. A drop with it held floats the window.
const ALT_MASK = 1 << 3;
// Clutter.ModifierType.BUTTON1_MASK: the primary button, held through a
// pointer drag (a keyboard move holds none, and never sets buttonSeen).
const BUTTON1_MASK = 1 << 8;

type Edge = "n" | "s" | "e" | "w";
type Corner = "ne" | "nw" | "se" | "sw";

// Whether Alt is held to float the window. Not when Alt is the user's
// window-action key: every drag made with that key holds it.
function altFloats(mods: number): boolean {
  return (mods & ALT_MASK) !== 0 && (Meta.prefs_get_mouse_button_mods() & ALT_MASK) === 0;
}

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
  if (axis === "vertical") return corner === "ne" || corner === "se" ? "e" : "w";
  return corner === "ne" || corner === "nw" ? "n" : "s";
}

function axisForEdge(edge: Edge): SplitAxis {
  return edge === "e" || edge === "w" ? "vertical" : "horizontal";
}

// Whether the dragged edge is the line after the window's side of its split:
// its right or bottom edge, the window being in the split's first child.
function edgeOnFirst(edge: Edge): boolean {
  return edge === "e" || edge === "s";
}

function edgeCoord(frame: WorkAreaRect, edge: Edge): number {
  switch (edge) {
    case "n":
      return frame.y;
    case "s":
      return frame.y + frame.height;
    case "w":
      return frame.x;
    case "e":
      return frame.x + frame.width;
  }
}

function overlayStyle(accentHex: string, stacking = false): string {
  // The widget's set_opacity multiplies on top of the fill's alpha, so the
  // preview opacity dims border and fill uniformly. A stack
  // drop covers the same tile as a swap, so it is told apart by a thicker
  // border over a lighter fill.
  const r = parseInt(accentHex.slice(1, 3), 16);
  const g = parseInt(accentHex.slice(3, 5), 16);
  const b = parseInt(accentHex.slice(5, 7), 16);
  return (
    `background-color: rgba(${r}, ${g}, ${b}, ${stacking ? 0.12 : 0.3});` +
    `border: ${stacking ? 6 : 2}px solid ${accentHex};` +
    `border-radius: ${OVERLAY_BORDER_RADIUS_PX}px;`
  );
}

// The split whose line the dragged edge is, and the child of it that holds
// the dragged window; null when no ancestor has that edge as its line.
function splitForEdge(leaf: LeafNode, edge: Edge): { split: SplitNode; node: TreeNode } | null {
  const wantedAxis = axisForEdge(edge);
  // The dragged edge is a split line only when the leaf sits on the matching
  // side of that split: e/s edges need the leaf under `first`, w/n edges under
  // `second`. Otherwise the nearest same-axis ancestor would be locked onto
  // although the dragged edge is at its outer boundary, giving wrong ratios.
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

// If the subtree holding the dragged window (node) is itself a SplitNode on
// the same axis, it is the "companion": its ratio follows the outer split's
// so that its far child, at the opposite end, stays stationary.
function companionOf(tree: TreeNode, node: TreeNode, edge: Edge, workArea: WorkAreaRect): Companion | null {
  const wantedAxis = axisForEdge(edge);
  const wantsFirst = edgeOnFirst(edge);
  if (node.kind !== "split" || node.axis !== wantedAxis) return null;
  const companionRect = splitNodeRect(tree, node, workArea);
  if (!companionRect) return null;
  const totalSpan = wantedAxis === "vertical" ? companionRect.width : companionRect.height;
  // The far child is at the opposite end from the dragged edge: node.second
  // for "w", node.first for "e".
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
  private timeline: Clutter.Timeline | null = null;
  private overlay: ReturnType<typeof makeOverlay> | null = null;
  private session: DragSession | null = null;
  private resizeSession: ResizeSession | null = null;
  private stackPress: {
    filter: number;
    grab: Clutter.Grab;
    members: MetaWindow[];
    clicked: MetaWindow | null;
    frameOrigin: { x: number; y: number };
    // The last tick found the button up.
    released: boolean;
  } | null = null;
  private overviewId: number | null = null;

  constructor(hooks: DragHooks) {
    this.hooks = hooks;
  }

  start(): void {
    if (this.grabBeginId !== null) return;
    this.overviewId = Main.overview.connect("showing", () => this.cancelStackDrag());
    this.grabBeginId = global.display.connect(
      "grab-op-begin",
      (_display, window: MetaWindow, op: Meta.GrabOp) => this.onGrabBegin(window, op),
    );
    this.grabEndId = global.display.connect("grab-op-end", (_display, window: MetaWindow) =>
      this.onGrabEnd(window),
    );
  }

  destroy(): void {
    this.cancelStackDrag();
    if (this.overviewId !== null) Main.overview.disconnect(this.overviewId);
    this.overviewId = null;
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
    this.dragging.clear();
  }

  isDragging(window: MetaWindow): boolean {
    return this.dragging.has(window);
  }

  anyDragging(): boolean {
    return this.dragging.size > 0;
  }

  // A window closed while held still gets its grab-op-end, which would act on
  // it: its drag ends here instead.
  forget(window: MetaWindow): void {
    if (this.stackPress?.members.includes(window)) this.cancelStackDrag(window);
    else this.interruptStackDrag();
    this.dragging.delete(window);
    if (this.session?.window !== window && this.resizeSession?.window !== window) return;
    this.stopTick();
    this.tearDownOverlay();
    this.session = null;
    this.resizeSession = null;
  }

  grabOn(window: MetaWindow): WindowGrab | null {
    if (!this.dragging.has(window)) return null;
    return this.resizeSession?.window === window ? "resize" : "move";
  }

  // A drag-resize holding a split: the one grab that can relayout as the
  // pointer moves. A move drag or a held window does not.
  isResizing(): boolean {
    return this.resizeSession?.kind === "locked";
  }

  // A stage grab keeps the pointer on the bar even beyond its bounds. Move
  // the shown window by the pointer delta in stage coordinates, including
  // the offset above its frame. See docs/mutter.md, "Focus and keyboard grabs".
  pressStack(actor: Clutter.Actor, leaf: LeafNode, clicked: MetaWindow | null, event: Clutter.Event): void {
    // A press whose release never arrived ends here, or its grab would leak.
    this.finishStackDrop();
    const window = leaf.window;
    const { workspaceManager, model } = this.hooks;
    // A window on every workspace reports the active one, not the one its
    // tile is on, which the drop needs: such a stack only takes the click.
    const placed = model.contains(
      window,
      workspaceManager.getWorkspaceIdForWindow(window),
      workspaceManager.getMonitorIndexForWindow(window),
    );
    if (!this.anyDragging() && leaf.stack && placed) this.onMoveGrabBegin(window);
    if (this.session?.window !== window) {
      clicked?.activate(global.get_current_time());
      return;
    }
    this.session.wholeStack = true;
    [this.session.startX, this.session.startY] = event.get_coords();
    const frame = window.get_frame_rect();
    const grab = global.stage.grab(actor);
    // A stage filter sees motion even when the pressed tab no longer picks.
    const filter = Clutter.Event.add_filter(global.stage, (event) => this.stackEvent(event));
    this.stackPress = {
      filter,
      grab,
      members: [...membersOf(leaf)],
      clicked,
      frameOrigin: { x: frame.x, y: frame.y },
      released: false,
    };
    for (const member of this.stackPress.members) this.dragging.add(member);
  }

  private stackEvent(event: Clutter.Event): boolean {
    const press = this.stackPress;
    const session = this.session;
    if (!press || !session) return Clutter.EVENT_PROPAGATE;
    if (event.type() === Clutter.EventType.MOTION) {
      if ((event.get_state() & BUTTON1_MASK) === 0) {
        this.finishStackDrop();
        return Clutter.EVENT_PROPAGATE;
      }
      const [x, y] = event.get_coords();
      this.moveStack(session, x, y, event.get_state());
      return Clutter.EVENT_STOP;
    }
    if (event.type() === Clutter.EventType.BUTTON_RELEASE && event.get_button() === Clutter.BUTTON_PRIMARY) {
      const [x, y] = event.get_coords();
      this.moveStack(session, x, y, event.get_state());
      this.finishStackDrop();
      return Clutter.EVENT_STOP;
    }
    if (event.type() === Clutter.EventType.KEY_PRESS && event.get_key_symbol() === Clutter.KEY_Escape) {
      this.cancelStackDrag();
      return Clutter.EVENT_STOP;
    }
    return Clutter.EVENT_PROPAGATE;
  }

  private moveStack(session: DragSession, x: number, y: number, mods: number): void {
    const press = this.stackPress;
    if (!press) return;
    if (!session.engaged) {
      if (!this.engage(session, x, y)) return;
      // A window that opened or closed since the press can have changed it.
      session.sourceFrame = this.tileOf(session.window, session.workspaceId, session.sourceMon);
      this.hooks.endFollowingAnimation(session.window);
      session.window.activate(global.get_current_time());
      // The focus moving elsewhere cancels the drag from inside the call.
      if (this.stackPress !== press) return;
    }
    session.window.move_frame(
      true,
      Math.round(press.frameOrigin.x + x - session.startX),
      Math.round(press.frameOrigin.y + y - session.startY),
    );
    this.preview(session, x, y, mods);
  }

  private finishStackDrop(): void {
    const press = this.stackPress;
    const session = this.session;
    if (!press || !session) return;
    this.finishStackPress();
    if (!session.engaged) press.clicked?.activate(global.get_current_time());
    else if (session.resolved.kind === "release")
      this.releaseStack(session, press.members, session.resolved.targetMon);
    this.onGrabEnd(session.window);
  }

  private finishStackPress(): void {
    const press = this.stackPress;
    if (!press) return;
    this.stackPress = null;
    Clutter.Event.remove_filter(press.filter);
    press.grab.dismiss();
    for (const member of press.members) this.dragging.delete(member);
  }

  cancelStackDrag(closing?: MetaWindow): void {
    const session = this.session;
    const press = this.stackPress;
    if (!press || !session) return;
    if (session.engaged && session.window !== closing)
      session.window.move_frame(true, press.frameOrigin.x, press.frameOrigin.y);
    this.finishStackPress();
    session.resolved = { kind: "none" };
    this.onGrabEnd(session.window);
  }

  validateStackDrag(): void {
    const press = this.stackPress;
    const session = this.session;
    if (!press || !session) return;
    const leaf = this.hooks.model.leafOf(session.window);
    const members = leaf ? membersOf(leaf) : [];
    if (
      press.grab.is_revoked() ||
      leaf?.window !== session.window ||
      !this.hooks.model.contains(session.window, session.workspaceId, session.sourceMon) ||
      members.length !== press.members.length ||
      members.some((w, i) => w !== press.members[i]) ||
      this.hooks.isFocusMode(session.workspaceId, session.sourceMon) ||
      this.hooks.isNoTiling(session.workspaceId, session.sourceMon)
    ) {
      this.cancelStackDrag();
    }
  }

  // Activating a window with a modal dialog focuses the dialog.
  stackFocusChanged(window: MetaWindow): void {
    const held = this.session?.window;
    if (window !== held && !transientAncestor(window, (w) => w === held)) this.interruptStackDrag();
  }

  // Ends a stack's drag, but not a press that may still be a click.
  interruptStackDrag(): void {
    if (this.session?.engaged) this.cancelStackDrag();
  }

  private releaseStack(session: DragSession, members: MetaWindow[], targetMon: number): void {
    const shown = session.window;
    const frame = shown.get_frame_rect();
    const area = this.hooks.workspaceManager.getWorkAreaForMonitor(session.workspaceId, targetMon);
    const onTarget = this.hooks.workspaceManager.getMonitorIndexForWindow(shown) === targetMon;
    for (const window of members) this.dragging.add(window);
    // The pointer can reach another monitor before enough of the frame does.
    // Only in that case place the shown window within the destination first.
    if (!onTarget) {
      const x = Math.max(area.x, Math.min(frame.x, area.x + area.width - frame.width));
      const y = Math.max(area.y, Math.min(frame.y, area.y + area.height - frame.height));
      shown.move_frame(true, x, y);
      if (this.hooks.workspaceManager.getMonitorIndexForWindow(shown) !== targetMon)
        shown.move_to_monitor(targetMon);
    }
    const landed = shown.get_frame_rect();
    for (const window of members) {
      if (window !== shown) {
        window.move_resize_frame(true, landed.x, landed.y, landed.width, landed.height);
        if (this.hooks.workspaceManager.getMonitorIndexForWindow(window) !== targetMon)
          window.move_to_monitor(targetMon);
      }
      this.hooks.rehome(window);
    }
    for (const window of members) this.dragging.delete(window);
    session.resolved = { kind: "none" };
  }

  private onGrabBegin(window: MetaWindow, op: Meta.GrabOp): void {
    const {
      MOVING,
      MOVING_UNCONSTRAINED,
      KEYBOARD_MOVING,
      RESIZING_N,
      RESIZING_S,
      RESIZING_E,
      RESIZING_W,
      RESIZING_NE,
      RESIZING_NW,
      RESIZING_SE,
      RESIZING_SW,
    } = Meta.GrabOp;

    const isMove = op === MOVING || op === MOVING_UNCONSTRAINED;
    const isCardinal = op === RESIZING_N || op === RESIZING_S || op === RESIZING_E || op === RESIZING_W;
    const isCorner = op === RESIZING_NE || op === RESIZING_NW || op === RESIZING_SE || op === RESIZING_SW;

    // Resized by the user, by keyboard too: a float's size and center are then
    // the ones it has.
    if (!isMove && op !== KEYBOARD_MOVING) this.hooks.floating.clearHeading(window);

    // A cascade following the window's frame would hold the window at its
    // tile while the grab moves the frame. Any grab: the cascade's own size
    // check catches a resize drag only once it resizes.
    if (isMove || isCardinal || isCorner) this.hooks.endFollowingAnimation(window);

    if (isCardinal || isCorner) {
      this.onResizeGrabBegin(window, op, isCorner);
      return;
    }

    // Explicit allowlist of the pointer-driven move ops: a bitmask test is too
    // permissive. See docs/mutter.md, "Size and position changes".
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
    // Focus mode: the centered window is held like a tile. Mutter moves it,
    // and the relayout at the end puts it back unless it was floated.
    const inFocusMode = !wasFloating && this.hooks.isFocusMode(workspaceId, sourceMon);

    // Dragged off a monitor with tiling off, a window is handled as a
    // floating one: tiled only with Ctrl, floating where it is dropped
    // otherwise.
    const fromNoTiling = !wasFloating && this.hooks.isNoTiling(workspaceId, sourceMon);
    const floats = wasFloating || fromNoTiling;

    const frame = window.get_frame_rect();
    const sourceFrame: Rect | null = floats
      ? { x: frame.x, y: frame.y, width: frame.width, height: frame.height }
      : this.tileOf(window, workspaceId, sourceMon);

    const [startX, startY] = global.get_pointer();

    this.session = {
      window,
      workspaceId,
      sourceMon,
      sourceFrame,
      wasFloating: floats,
      wholeStack: false,
      fromNoTiling,
      inFocusMode,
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
    // click costs no St.Widget and no accent lookup.
    this.startTick(window);
    this.log.debug("drag begin: %s (floating=%s)", window.get_title() ?? "?", wasFloating);
  }

  // The window's tile, gaps taken off; null when it has none on that monitor.
  private tileOf(window: MetaWindow, workspaceId: number, monitorIndex: number): Rect | null {
    const tree = this.hooks.model.treeFor(workspaceId, monitorIndex);
    const leaf = tree ? findLeaf(tree, window) : null;
    if (!tree || !leaf) return null;
    const workArea = this.hooks.workspaceManager.getWorkAreaForMonitor(workspaceId, monitorIndex);
    const r = leafRect(tree, leaf, workArea);
    if (!r) return null;
    const gapInner = this.hooks.settings?.gapInner ?? 0;
    const gapOuter = this.hooks.settings?.gapOuter ?? 0;
    const [gapped] = applyGaps([{ window, ...r }], workArea, gapInner, gapOuter);
    return { x: gapped.x, y: gapped.y, width: gapped.width, height: gapped.height };
  }

  private onGrabEnd(window: MetaWindow): void {
    if (this.resizeSession && this.resizeSession.window === window) {
      this.finalizeResize();
      return;
    }
    const session = this.session;
    if (!session || session.window !== window) return;

    this.stopTick();
    this.tearDownOverlay();
    this.session = null;
    this.dragging.delete(window);
    let resolved = session.resolved;
    // Edge tiling maximizes on the drop, after the last tick.
    if (resolved.kind === "float" && window.is_maximized()) {
      const [px, py, mods] = global.get_pointer();
      resolved = this.resolveDrop(session, px, py, mods);
    }
    const where = session.inFocusMode ? " in focus mode" : "";
    this.log.debug("drag end%s: %s -> %s", where, window.get_title() ?? "?", resolved.kind);
    // Floated while it was held: it stays where it was dropped.
    if (!session.wasFloating && this.hooks.floating.isFloating(window)) {
      this.hooks.requestRelayout();
      return;
    }
    this.applyDrop(session, resolved);
  }

  // Carries out the drop the last tick resolved. The grab's own state is
  // already torn down, so the dragged window is in the relayouts this asks for.
  private applyDrop(session: DragSession, resolved: DropResolution): void {
    const window = session.window;
    switch (resolved.kind) {
      case "float":
        this.hooks.dropFloat(window);
        this.hooks.requestRelayout();
        return;

      case "release":
        this.hooks.rehome(window);
        this.hooks.requestRelayout();
        return;

      case "none":
      case "snap-back":
        if (session.fromNoTiling) this.hooks.dropFloat(window);
        this.hooks.requestRelayout();
        return;

      case "swap": {
        // Both windows must still be in trees on this workspace and fit their
        // new tiles once the splits make what room they can. Otherwise
        // nothing changes and the relayout snaps the dragged window back.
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
        if (
          !(session.wholeStack
            ? this.hooks.stackLeafOnto(session.workspaceId, window, resolved.targetMon, resolved.target)
            : this.hooks.stackOnto(window, resolved.target))
        ) {
          if (session.fromNoTiling) this.hooks.dropFloat(window);
          this.hooks.requestRelayout();
          return;
        }
        if (session.wasFloating) this.hooks.floating.unfloat(session.window);
        if (session.wholeStack) this.hooks.requestRelayout();
        return;
      }

      case "empty-monitor": {
        if (session.wasFloating) this.hooks.floating.unfloat(session.window);
        // Also for one dragged as floating from a tree; a floating
        // window has no leaf to remove.
        if (session.wholeStack) this.hooks.moveLeaf(session.workspaceId, window, resolved.targetMon, null);
        else this.hooks.model.placeAlone(session.window, session.workspaceId, resolved.targetMon);
        this.hooks.requestRelayout();
        return;
      }

      case "split-insert": {
        // A refused insert (no room even after refitting the splits above)
        // leaves the model as it was: a tiled window snaps back, a floating
        // one stays where it was dropped, un-floated only once accepted.
        if (
          !(session.wholeStack
            ? this.hooks.moveLeaf(session.workspaceId, window, resolved.targetMon, resolved)
            : this.hooks.tryInsertNextTo(
                session.workspaceId,
                session.window,
                resolved.targetMon,
                resolved.target,
                resolved.axis,
                resolved.place,
              ))
        ) {
          if (session.fromNoTiling) this.hooks.dropFloat(window);
          this.hooks.requestRelayout();
          return;
        }
        if (session.wasFloating) this.hooks.floating.unfloat(session.window);
        this.hooks.requestRelayout();
        return;
      }
    }
  }

  // Ticks once per frame of the display the dragged window is on, and only
  // while a grab needs it. A timeline, not a before-redraw later, since a
  // pointer moving over a still scene repaints nothing (see docs/mutter.md,
  // "Stage painting"). Its actor is the window's own, which is mapped for the
  // whole grab; the drop preview is built only once a move drag engages.
  private startTick(window: MetaWindow): void {
    if (this.timeline !== null) return;
    // The fallback is defensive only: a managed window has an actor.
    const actor = (window.get_compositor_private() as MetaWindowActor | null) ?? Main.uiGroup;
    this.timeline = new Clutter.Timeline({ actor, duration: TICK_TIMELINE_MS, repeat_count: -1 });
    this.timeline.connect("new-frame", () => this.tick());
    this.timeline.start();
  }

  private stopTick(): void {
    const timeline = this.timeline;
    this.timeline = null;
    timeline?.stop();
  }

  // The drag tick's timeline, while a grab runs it.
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
    if (this.stackPress) {
      this.validateStackDrag();
      if (!this.stackPress) return;
      // A quick click's release may already be queued when the press installs
      // the event filter, which then never sees it. One tick is left for the
      // filter, whose events carry where the button was let go.
      const up = (mods & BUTTON1_MASK) === 0;
      if (up && this.stackPress.released) this.finishStackDrop();
      else if (!up && session.engaged) this.preview(session, px, py, mods);
      if (this.stackPress) this.stackPress.released = up;
      return;
    }
    if ((mods & BUTTON1_MASK) !== 0) session.buttonSeen = true;
    else if (session.buttonSeen) return;

    if (!session.engaged && !this.engage(session, px, py)) return;

    this.preview(session, px, py, mods);
  }

  private preview(session: DragSession, px: number, py: number, mods: number): void {
    const resolved = this.resolveDrop(session, px, py, mods);
    session.resolved = resolved;
    if ("previewRect" in resolved) this.showOverlay(resolved.previewRect, resolved.kind === "stack");
    else this.hideOverlay();
  }

  // Real pointer travel is required before the drop preview engages, so that
  // merely holding a click is not a drag. Engagement is sticky: re-testing
  // every tick would flicker the overlay off whenever the pointer wandered
  // back toward the press point. Returns whether the drag is engaged.
  private engage(session: DragSession, px: number, py: number): boolean {
    if (Math.hypot(px - session.startX, py - session.startY) < DRAG_ENGAGE_THRESHOLD_PX) {
      session.resolved = { kind: "none" };
      return false;
    }
    session.engaged = true;
    const accent = readAccentHex();
    this.overlay ??= makeOverlay((stacking) => overlayStyle(accent, stacking));
    this.log.debug("drag engaged: %s", session.window.get_title() ?? "?");
    return true;
  }

  // Where the window would go if dropped at the pointer now.
  private resolveDrop(session: DragSession, px: number, py: number, mods: number): DropResolution {
    // Alt wins over Ctrl, and a focus-mode drag takes no other drop. A window
    // still maximized does not float: the layout would take its room back.
    const alt = !session.wholeStack && altFloats(mods) && !session.window.is_maximized();
    if (session.inFocusMode) return alt ? { kind: "float" } : { kind: "none" };
    // Floating windows drag freely unless Ctrl is held; tiled drags are
    // always live.
    if (session.wasFloating && (alt || (mods & CTRL_MASK) === 0)) return { kind: "none" };
    // Wherever the pointer is, on the top panel too.
    if (alt) return { kind: "float" };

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

    // A monitor in focus mode takes no drops: its tiles are not on screen. Only
    // a window from a monitor with tiling off joins its strip, and only with
    // Ctrl.
    if (this.hooks.isFocusMode(session.workspaceId, cursorMon)) {
      return session.fromNoTiling ? { kind: "release", targetMon: cursorMon } : { kind: "none" };
    }

    // A tiled window dropped where tiling is off stays where it is dropped.
    if (this.hooks.isNoTiling(session.workspaceId, cursorMon)) {
      return session.wasFloating ? { kind: "none" } : { kind: "release", targetMon: cursorMon };
    }

    const tree = this.hooks.model.treeFor(session.workspaceId, cursorMon);
    if (!tree) {
      // Empty monitor: the dragged window becomes the root tile, so the
      // preview has only the outer gap around it.
      const [gappedArea] = applyGaps([{ window: session.window, ...workArea }], workArea, gapInner, gapOuter);
      const previewRect: Rect = {
        x: gappedArea.x,
        y: gappedArea.y,
        width: gappedArea.width,
        height: gappedArea.height,
      };
      return { kind: "empty-monitor", targetMon: cursorMon, previewRect };
    }

    return this.resolveOnTiles(session, tree, cursorMon, workArea, gapInner, gapOuter, px, py, mods);
  }

  // A drop on a monitor with tiles: onto the tile under the pointer, or back
  // onto the window's own.
  private resolveOnTiles(
    session: DragSession,
    tree: TreeNode,
    cursorMon: number,
    workArea: WorkAreaRect,
    gapInner: number,
    gapOuter: number,
    px: number,
    py: number,
    mods: number,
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
      // The dragged window is not a drop target.
      if (f.window === session.window) continue;
      if (px >= f.x && px < f.x + f.width && py >= f.y && py < f.y + f.height) {
        hit = f;
        break;
      }
    }

    if (!hit) {
      // Over the window's own source tile: snap back. A floating source has
      // no tile.
      if (!session.wasFloating && session.sourceFrame) {
        const sf = session.sourceFrame;
        if (px >= sf.x && px < sf.x + sf.width && py >= sf.y && py < sf.y + sf.height) {
          return { kind: "snap-back", previewRect: sf };
        }
      }
      return { kind: "none" };
    }

    return dropOnTile(
      hit,
      px,
      py,
      session.wasFloating || (mods & CTRL_MASK) !== 0,
      rawFrames,
      workArea,
      gapInner,
      gapOuter,
      cursorMon,
    );
  }

  private onResizeGrabBegin(window: MetaWindow, op: number, isCorner: boolean): void {
    if (!this.hooks.tracker.isManaged(window)) return;
    if (this.hooks.floating.isFloating(window)) return; // pass through to native Mutter resize

    const workspaceId = this.hooks.workspaceManager.getWorkspaceIdForWindow(window);
    const monitorIndex = this.hooks.workspaceManager.getMonitorIndexForWindow(window);
    // Tiling off: no splits to resize, and nothing to snap back to.
    if (this.hooks.isNoTiling(workspaceId, monitorIndex)) return;
    const { x, y, width, height } = window.get_frame_rect();
    const grabbedAt = { x, y, width, height };
    let session: ResizeSession;
    let needsTick = true;
    if (this.hooks.isFocusMode(workspaceId, monitorIndex)) {
      // Focus mode: no splits to resize. Mutter resizes the centered window
      // and the relayout at the end puts it back.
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
        grabbedAt,
      };
    } else {
      const edge = edgeForOp(op);
      if (!edge) return;
      const locked = this.buildLockedSession(window, workspaceId, monitorIndex, edge, grabbedAt);
      if (locked) {
        session = locked;
      } else {
        // No split to resize: Mutter resizes freely and finalizeResize snaps
        // the window back at grab-op-end.
        session = { kind: "snap-back", window };
        needsTick = false;
      }
    }

    this.dragging.add(window);
    this.resizeSession = session;
    if (needsTick) this.startTick(window);
    this.log.debug(
      "resize begin (%s, %s): %s",
      isCorner ? "corner" : "cardinal",
      session.kind,
      window.get_title() ?? "?",
    );
  }

  private buildLockedSession(
    window: MetaWindow,
    workspaceId: number,
    monitorIndex: number,
    edge: Edge,
    grabbedAt: Rect,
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
    // A degenerate span would make the ratio ±Infinity or NaN and corrupt
    // SplitNode.ratio; the caller falls through to snap-back.
    if (splitLineTotal <= 0) return null;

    const companion = companionOf(tree, node, edge, workArea);
    const companionSplit = companion?.split;
    const companionFarWidth = companion?.farWidth;
    const bounds = this.lockedBounds(split, splitLineTotal, edge, companion);
    const rest = this.hooks.restInTile(window, grabbedAt);

    return {
      kind: "locked",
      window,
      workspaceId,
      monitorIndex,
      targetSplit: split,
      splitLineOrigin: wantedAxis === "vertical" ? splitRect.x : splitRect.y,
      splitLineTotal,
      edge,
      edgeInset: rest ? edgeCoord(rest.frame, edge) - edgeCoord(rest.tile, edge) : 0,
      companionSplit,
      companionFarWidth,
      bounds,
    };
  }

  // How far a locked split's ratio may go before a window on either side is
  // asked for less than its minimum size.
  private lockedBounds(
    split: SplitNode,
    splitLineTotal: number,
    edge: Edge,
    companion: Companion | null,
  ): RatioBounds {
    const wantedAxis = axisForEdge(edge);
    const wantsFirst = edgeOnFirst(edge);
    const gapInner = this.hooks.settings?.gapInner ?? 0;
    const gapOuter = this.hooks.settings?.gapOuter ?? 0;
    const bounds = ratioBounds(split, splitLineTotal, this.hooks.minFrameSize, gapInner, gapOuter);
    // ratioBounds assumes the companion keeps its ratio, but tickResize
    // changes it so the far child keeps a fixed width: that side is bounded
    // by the near child's minimum plus that width, else the drag would do
    // nothing with the far child at its minimum.
    if (companion) {
      // The companion's child next to the dragged edge.
      const near = wantsFirst ? companion.split.second : companion.split.first;
      const sideMin =
        subtreeMinSpan(near, wantedAxis, this.hooks.minFrameSize, leafGapFor(gapInner, gapOuter)) +
        companion.farWidth;
      // The companion is split.first for an e/s edge, split.second for w/n.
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

    // The ratio is derived from where the dragged edge has landed, so the
    // dragged window's tile matches where it already is: no fight with Mutter
    // and no jitter. Only the sibling subtree is repositioned.
    const frame = session.window.get_frame_rect();
    // The tile's edge, which the window's own can be short of (see restInTile).
    const edgePos = edgeCoord(frame, session.edge) - session.edgeInset;
    // The gapped edge sits inside the split line by what applyGaps took:
    // ceilHalf on the e/s sides, floorHalf on w/n. Adding it back recovers the
    // split line.
    const gapInner = this.hooks.settings?.gapInner ?? 0;
    const floorHalf = Math.floor(gapInner / 2);
    const ceilHalf = gapInner - floorHalf;
    const wantsFirst = edgeOnFirst(session.edge);
    const splitEdge = edgePos + (wantsFirst ? ceilHalf : -floorHalf);
    const computed = (splitEdge - session.splitLineOrigin) / session.splitLineTotal;
    // The split stops at the bound itself, not the last tick before it: one
    // tick of a fast drag can jump well past it, and the release must still
    // land the neighbor exactly there. Mutter keeps resizing the dragged window
    // past the bound until grab-op-end snaps it back (see docs/mutter.md,
    // "Size and position changes").
    const proposed = Math.min(RATIO_MAX, Math.max(RATIO_MIN, computed));
    const ratio = constrainRatio(session.targetSplit.ratio, proposed, session.bounds);
    if (Math.abs(ratio - session.targetSplit.ratio) < RATIO_EPSILON) return;
    this.hooks.model.moveSplit(session.targetSplit, ratio);

    this.moveCompanion(session, ratio, wantsFirst);
    // The other windows following the edge is motion like any other: with the
    // desktop's animations off they take their new size once, at the release.
    if (this.hooks.animationsEnabled()) this.hooks.requestRelayout();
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
    const locked = this.buildLockedSession(
      session.window,
      session.workspaceId,
      session.monitorIndex,
      lockedEdge,
      session.grabbedAt,
    );
    if (!locked) {
      // No split on that axis: keep the window marked as dragged so no
      // relayout fights Mutter's free resize, and snap back at grab-op-end.
      this.resizeSession = { kind: "snap-back", window: session.window };
      this.stopTick();
      return;
    }
    this.resizeSession = locked;
  }

  // Adjusts the companion split to keep its far child stationary. Its new
  // total span comes from the same integer-split formula flattenToFrames
  // uses, so the ratio stays in sync.
  private moveCompanion(session: ResizeLocked, ratio: number, wantsFirst: boolean): void {
    if (session.companionSplit === undefined || session.companionFarWidth === undefined) return;
    const firstSpan = Math.round(ratio * session.splitLineTotal);
    const secondSpan = session.splitLineTotal - firstSpan;
    const companionNewTotal = wantsFirst ? firstSpan : secondSpan;
    if (companionNewTotal > 0) {
      // The far child is companion.first when wantsFirst, else .second.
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
    // Unmarked before the relayout, which leaves out dragged windows, so the
    // window is snapped back to its tile.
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

function makeOverlay(style: (stacking: boolean) => string): {
  show: (rect: Rect, stacking: boolean) => void;
  hide: () => void;
  destroy: () => void;
} {
  // Named for the sandbox's frame trace, which finds it in uiGroup.
  const widget = new St.Widget({ name: "parquet-drag-preview", reactive: false });
  let lastStacking = false;
  widget.set_style(style(lastStacking));
  widget.set_opacity(Math.round(DRAG_PREVIEW_OPACITY * 255));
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
