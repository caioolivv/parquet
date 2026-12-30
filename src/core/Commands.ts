// SPDX-License-Identifier: GPL-3.0-or-later

import type { Resize } from "../input/ResizeHold.js";
import {
  type CenteredFrame,
  centerOf,
  floatEntry,
  floatSized,
  floatSizeLimit,
  floatStep,
  nearestByCenter,
  type Side,
  type SizeLimits,
  windowUnderCenter,
} from "../model/FloatGeometry.js";
import type { FloatingState } from "../model/FloatingState.js";
import { heldRatio, HOLD_DELAY_MS, RESIZE_STEP } from "../model/HeldResize.js";
import { chooseInsertion, emptyMonitorInDirection } from "../model/Insertion.js";
import type { EditScope } from "../model/LayoutEdits.js";
import type { LayoutModel } from "../model/LayoutModel.js";
import {
  type Direction,
  directionAxis,
  findLeaf,
  findWindowInDirection,
  flattenToFrames,
  type LeafNode,
  membersOf,
  type SplitNode,
  splitNodeRect,
  type TreeNode,
} from "../model/LayoutTree.js";
import { Logger } from "../model/Logger.js";
import { constrainRatio, type MinFrameSize, RATIO_MAX, RATIO_MIN, ratioBounds } from "../model/MinSize.js";
import { rectToString, sameRect } from "../model/Rect.js";
import type { MetaWindow, WindowFrame, WorkAreaRect } from "../model/types.js";
import type { Settings } from "../shell/Settings.js";
import type { WindowTracker } from "../shell/WindowTracker.js";
import type { WorkspaceManager } from "../shell/WorkspaceManager.js";
import type { FocusMode } from "../ui/FocusMode.js";
import type { RelayoutSchedule } from "./RelayoutSchedule.js";

// What the user's commands do to the focused window: focus, swap, stack,
// move and resize in a direction, cycle a stack, rotate. They own no state:
// each reads the layout and the screens' modes, changes the layout through
// LayoutModel, and requests the relayout that shows it.

const log = new Logger("Commands");

// Between the steps of a float a held move shortcut carries on.
const FLOAT_REPEAT_MS = 100;

export interface CommandHooks {
  model: LayoutModel;
  workspaceManager: WorkspaceManager;
  tracker: WindowTracker;
  floating: FloatingState;
  focusMode: FocusMode;
  relayouts: RelayoutSchedule;
  settings: Settings | undefined;
  editScope: (workspaceId: number, window: MetaWindow, afterDrop?: boolean) => EditScope;
  shake: (window: MetaWindow) => void;
  // A window's minimum size as the bounds on its tile count it.
  tileMinSize: MinFrameSize;
  readFrame: (window: MetaWindow) => WorkAreaRect;
  isNoTiling: (workspaceId: number, monitorIndex: number) => boolean;
  // Focus mode or tiling off: the screen's tiles are not on screen.
  isSuspended: (workspaceId: number, monitorIndex: number) => boolean;
  isOnNoTilingKey: (window: MetaWindow) => boolean;
  // Whether `command` does nothing on the window's screen, as its mode says.
  blockedByMode: (window: MetaWindow, command: string) => boolean;
  blockedByFocusMode: (window: MetaWindow, command: string) => boolean;
  blockedByNoTiling: (window: MetaWindow, command: string) => boolean;
  // Starts a thumbnail selection instead, if focus mode's strip is that way.
  startSelection: (focused: MetaWindow, direction: Direction) => boolean;
  // Raises a window directional focus moved to.
  raise: (window: MetaWindow) => void;
  // Sends a floating window the user moves to `rect`.
  moveFloating: (window: MetaWindow, rect: WorkAreaRect) => void;
  // Sends a floating window the user resizes to `to`, at once while `held`.
  resizeFloating: (window: MetaWindow, to: CenteredFrame, held: boolean) => void;
  // The frame sizes a window's client accepts.
  sizeLimits: (window: MetaWindow) => SizeLimits;
}

// Every tile on the workspace's screens that show theirs: a screen in focus
// mode, or with tiling off, has no tiles to go to.
function tiledFrames(h: CommandHooks, workspaceId: number): WindowFrame[] {
  const frames: WindowFrame[] = [];
  for (let m = 0; m < h.workspaceManager.getMonitorCount(); m += 1) {
    const tree = h.model.treeFor(workspaceId, m);
    if (!tree || h.isSuspended(workspaceId, m)) continue;
    frames.push(...flattenToFrames(tree, h.workspaceManager.getWorkAreaForMonitor(workspaceId, m)));
  }
  return frames;
}

export function focusInDirection(h: CommandHooks, direction: Direction): void {
  const focused = h.tracker.getFocusedManaged();
  if (!focused) return;
  if (h.startSelection(focused, direction)) return;
  if (h.blockedByMode(focused, "focus")) return;
  const workspaceId = h.workspaceManager.getWorkspaceIdForWindow(focused);
  const tiles = tiledFrames(h, workspaceId);
  // Out of a float, to a tile: with none that way, the one it covers.
  if (h.floating.isFloating(focused)) {
    const from = h.floating.standsAt(focused, h.readFrame(focused));
    focusWindow(h, nearestByCenter(from, tiles, direction) ?? windowUnderCenter(from, tiles));
    return;
  }
  focusWindow(h, findWindowInDirection(tiles, focused, direction));
}

function focusWindow(h: CommandHooks, target: MetaWindow | null): void {
  if (!target) return;
  h.raise(target);
  target.focus(global.get_current_time());
}

export function swapInDirection(h: CommandHooks, direction: Direction): void {
  const focused = h.tracker.getFocusedManaged();
  if (!focused) return;
  if (h.blockedByMode(focused, "swap")) return;
  const workspaceId = h.workspaceManager.getWorkspaceIdForWindow(focused);
  const target = findWindowInDirection(tiledFrames(h, workspaceId), focused, direction);
  if (!target) return;
  if (!h.model.trySwap(h.editScope(workspaceId, focused), `swap ${direction}`, focused, target)) return;
  h.relayouts.request();
}

// Takes the focused window out of its stack, or joins the tiled window in
// `direction` if it has a tile of its own.
export function stackInDirection(h: CommandHooks, direction: Direction): void {
  const focused = h.tracker.getFocusedManaged();
  if (!focused) return;
  if (h.blockedByMode(focused, "stack")) return;
  if (h.floating.isFloating(focused)) return;
  const workspaceId = h.workspaceManager.getWorkspaceIdForWindow(focused);
  const sourceMon = h.workspaceManager.getMonitorIndexForWindow(focused);
  if (h.model.leafOf(focused)?.stack) {
    moveOutOfStack(h, focused, workspaceId, sourceMon, direction);
    return;
  }
  const target = findWindowInDirection(tiledFrames(h, workspaceId), focused, direction);
  if (!target) return;
  stackOnto(h, focused, target, `stack ${direction}`);
}

// Puts `window` in a stack with `target`, a tiled window: it leaves its own
// tile and joins `target`'s, shown there. Returns whether it did.
export function stackOnto(
  h: CommandHooks,
  window: MetaWindow,
  target: MetaWindow,
  what: string,
  afterDrop = false,
): boolean {
  const workspaceId = h.workspaceManager.getWorkspaceIdForWindow(target);
  const targetMon = h.workspaceManager.getMonitorIndexForWindow(target);
  const stack = h.model.tryStackOnto(
    h.editScope(workspaceId, window, afterDrop),
    what,
    window,
    targetMon,
    target,
  );
  if (!stack) return false;
  log.info(
    "%s: %s joins %s's stack (%d windows)",
    what,
    window.get_title() ?? "unknown",
    target.get_title() ?? "unknown",
    membersOf(stack).length,
  );
  h.relayouts.request();
  return true;
}

// Shows the window `steps` places along the focused window's stack, and
// focuses it. Nothing happens outside a stack.
export function cycleFocusedStack(h: CommandHooks, steps: number): void {
  const focused = h.tracker.getFocusedManaged();
  if (!focused || h.isOnNoTilingKey(focused)) return;
  const workspaceId = h.workspaceManager.getWorkspaceIdForWindow(focused);
  const monitorIndex = h.workspaceManager.getMonitorIndexForWindow(focused);
  const tree = h.model.treeFor(workspaceId, monitorIndex);
  const leaf = tree ? findLeaf(tree, focused) : null;
  if (!leaf?.stack) return;
  const next = h.model.cycleStack(leaf, steps);
  if (!next || next === focused) return;
  log.debug("stack: %s -> %s", focused.get_title() ?? "unknown", next.get_title() ?? "unknown");
  // In focus mode the stack's window is the centered one, so the new one
  // takes its place there before the relayout: left to the relayout, the
  // old one, hidden by then, would hand the center to another window
  // until the focus below brought it back.
  if (
    h.focusMode.isActive(workspaceId, monitorIndex) &&
    h.focusMode.centeredFor(workspaceId, monitorIndex) === focused
  ) {
    h.focusMode.setCentered(workspaceId, monitorIndex, next);
  }
  // Shown at once, before it takes focus, so focus never sits on a hidden
  // window.
  h.relayouts.request({ immediate: true });
  next.focus(global.get_current_time());
}

// Moves the focused window or its whole stack in `direction`: beside the
// tile there, onto an empty monitor beyond the edge, or round its sibling
// at the edge. Refused, with nothing changed, when the windows would not fit.
// A floating window moves by a step instead, and is returned if it did, for a
// shortcut still held to carry on. `repeated`: the keyboard's autorepeat,
// which moves tiles again but leaves a float to the hold.
export function moveInDirection(h: CommandHooks, direction: Direction, repeated: boolean): MetaWindow | null {
  const focused = h.tracker.getFocusedManaged();
  if (!focused) return null;
  if (h.blockedByNoTiling(focused, "move")) return null;
  // Before focus mode: a float is not in its strip.
  if (h.floating.isFloating(focused)) return !repeated && moveFloat(h, focused, direction) ? focused : null;
  if (h.blockedByFocusMode(focused, "move")) return null;

  const workspaceId = h.workspaceManager.getWorkspaceIdForWindow(focused);
  const sourceMon = h.workspaceManager.getMonitorIndexForWindow(focused);
  const frames = tiledFrames(h, workspaceId);
  const sourceTree = h.model.treeFor(workspaceId, sourceMon);
  const focusedLeaf = sourceTree ? findLeaf(sourceTree, focused) : null;

  const target = findWindowInDirection(frames, focused, direction);
  const move = { focused, workspaceId, sourceMon, direction };
  let moved: boolean;
  if (!target) {
    moved = moveAtEdge(h, move, frames, focusedLeaf);
  } else {
    const siblings =
      sourceTree && focusedLeaf ? siblingSplit(sourceTree, focusedLeaf, target, direction) : null;
    moved =
      siblings && sourceTree
        ? exchangeSiblings(h, move, sourceTree, siblings)
        : insertBeside(h, move, frames, target);
  }
  if (moved) h.relayouts.request();
  return null;
}

// Where a floating window stands, for a move to count from: where it was sent
// while the client has yet to answer.
function floatStance(h: CommandHooks, window: MetaWindow): FloatStance {
  const frame = h.floating.movesFrom(window, h.readFrame(window));
  const workspaceId = h.workspaceManager.getWorkspaceIdForWindow(window);
  const areas = Array.from({ length: h.workspaceManager.getMonitorCount() }, (_, monitorIndex) => ({
    monitorIndex,
    area: h.workspaceManager.getWorkAreaForMonitor(workspaceId, monitorIndex),
  }));
  const { x, y } = centerOf(frame);
  // By its center, not get_monitor(), which lags a client yet to answer.
  const own =
    areas.find(({ area: a }) => x >= a.x && x < a.x + a.width && y >= a.y && y < a.y + a.height) ??
    areas[h.workspaceManager.getMonitorIndexForWindow(window)];
  return { frame, area: own.area, others: areas.filter((a) => a !== own) };
}

interface FloatStance {
  frame: WorkAreaRect;
  area: WorkAreaRect;
  others: Array<{ monitorIndex: number; area: WorkAreaRect }>;
}

const isHeldInPlace = (window: MetaWindow): boolean =>
  window.is_fullscreen() || window.maximized_horizontally || window.maximized_vertically;

// A press of the move shortcut on a float: a step, or from the screen's edge
// onto the monitor beyond it. Returns whether it moved.
function moveFloat(h: CommandHooks, window: MetaWindow, direction: Direction): boolean {
  // Maximized, snapped or full screen: not the user's to place by steps.
  if (isHeldInPlace(window)) return false;
  const { frame, area, others } = floatStance(h, window);
  let next = floatStep(frame, area, direction);
  if (!next) {
    // Where tiling is off, no shortcut could bring it back.
    const workspaceId = h.workspaceManager.getWorkspaceIdForWindow(window);
    const reachable = others.filter((o) => !h.isNoTiling(workspaceId, o.monitorIndex));
    // The whole work area as the tile: any monitor beyond that edge.
    const beyond = emptyMonitorInDirection(area, area, direction, reachable);
    const target = reachable.find((o) => o.monitorIndex === beyond);
    if (!target) {
      h.shake(window);
      return false;
    }
    next = floatEntry(frame, target.area, direction);
  }
  log.debug("move %s: float %s -> %s", direction, window.get_title() ?? "unknown", rectToString(next));
  h.moveFloating(window, next);
  return true;
}

// What a held move shortcut does to the float its press moved, each frame: one
// more step every FLOAT_REPEAT_MS after the delay, up to the screen's edge.
export function floatRepeat(
  h: CommandHooks,
  window: MetaWindow,
  direction: Direction,
): (heldMs: number) => boolean {
  let due = HOLD_DELAY_MS;
  return (heldMs) => {
    if (h.tracker.getFocusedManaged() !== window || !h.floating.isFloating(window)) return false;
    if (isHeldInPlace(window) || h.isOnNoTilingKey(window)) return false;
    if (heldMs < due) return true;
    const { frame, area } = floatStance(h, window);
    const next = floatStep(frame, area, direction);
    if (!next) return false;
    due += FLOAT_REPEAT_MS;
    h.moveFloating(window, next);
    return true;
  };
}

interface Move {
  focused: MetaWindow;
  workspaceId: number;
  sourceMon: number;
  direction: Direction;
}

// Takes `window` out of its stack, into a tile of its own beside the
// stack's in `direction`.
function moveOutOfStack(
  h: CommandHooks,
  window: MetaWindow,
  workspaceId: number,
  monitorIndex: number,
  direction: Direction,
): void {
  const tree = h.model.treeFor(workspaceId, monitorIndex);
  const leaf = tree ? findLeaf(tree, window) : null;
  // Any other member names the stack's tile, which stays.
  const other = leaf ? membersOf(leaf).find((w) => w !== window) : undefined;
  if (!other) return;
  const place = direction === "left" || direction === "up" ? "before" : "after";
  const scope = h.editScope(workspaceId, window);
  if (
    !h.model.tryInsertNextTo(
      scope,
      `unstack ${direction}`,
      window,
      monitorIndex,
      other,
      directionAxis(direction),
      place,
    )
  ) {
    return;
  }
  h.relayouts.request();
}

// No window in `direction`: onto an adjacent empty monitor that way, or else
// round the window's sibling, so it ends up on that side of their split.
function moveAtEdge(
  h: CommandHooks,
  move: Move,
  frames: WindowFrame[],
  focusedLeaf: LeafNode | null,
): boolean {
  const { focused, workspaceId, sourceMon, direction } = move;
  const srcTile = frames.find((f) => f.window === focused);
  const emptyMon = srcTile
    ? findEmptyMonitorInDirection(h, workspaceId, sourceMon, srcTile, direction)
    : null;
  if (emptyMon !== null) {
    if (focusedLeaf?.stack) {
      return h.model.tryMoveLeaf(
        h.editScope(workspaceId, focused),
        `move ${direction}`,
        focused,
        emptyMon,
        null,
      );
    }
    h.model.placeAlone(focused, workspaceId, emptyMon);
    return true;
  }
  if (!focusedLeaf || !focusedLeaf.parent) return false;
  const parent = focusedLeaf.parent;
  const wantedAxis = directionAxis(direction);
  const wantsFirst = direction === "left" || direction === "up";
  const alreadyOnTargetSide = wantsFirst ? parent.first === focusedLeaf : parent.second === focusedLeaf;
  if (parent.axis === wantedAxis && alreadyOnTargetSide) return false;
  const scope = h.editScope(workspaceId, focused);
  return h.model.tryMoveRound(scope, `move ${direction}`, sourceMon, focusedLeaf, wantedAxis, wantsFirst);
}

// The split along the move's axis whose two leaves are the focused window
// and the target, or null. A sibling that is a subtree is not this case: the
// target is then a leaf inside it, with another parent.
function siblingSplit(
  tree: TreeNode,
  focusedLeaf: LeafNode,
  target: MetaWindow,
  direction: Direction,
): SplitNode | null {
  const targetLeaf = findLeaf(tree, target);
  const parent = focusedLeaf.parent;
  if (!targetLeaf || !parent || parent !== targetLeaf.parent) return null;
  return parent.axis === directionAxis(direction) ? parent : null;
}

// The two leaves of a split trade places and each keeps its size: the
// split's children are exchanged and its ratio mirrored, so the 70% window
// of a 70/30 pair becomes the other side's 70%. That is what tells move
// apart from swap, which trades the windows and keeps the tiles.
//
// Drawn sizes can still change: when exactly one side of the split touches
// the work area's edge on this axis (a nested pair, X | A | B), each window's
// drawn size changes by gap-outer - ceil(gap-inner / 2), as applyGaps insets
// an outer edge and an inner edge differently. So the exchange goes through
// the refit, which moves the split or refuses a move that would push a
// window past its minimum.
function exchangeSiblings(h: CommandHooks, move: Move, tree: TreeNode, parent: SplitNode): boolean {
  const workArea = h.workspaceManager.getWorkAreaForMonitor(move.workspaceId, move.sourceMon);
  const rect = splitNodeRect(tree, parent, workArea);
  const span = rect ? (parent.axis === "vertical" ? rect.width : rect.height) : undefined;
  const scope = h.editScope(move.workspaceId, move.focused);
  return h.model.tryExchange(scope, `move ${move.direction}`, move.sourceMon, parent, span);
}

// Inserts the focused window beside the target, on the side its frame and
// the target's say. Refused, with nothing changed, when the window would not
// fit there.
function insertBeside(h: CommandHooks, move: Move, frames: WindowFrame[], target: MetaWindow): boolean {
  const { focused, workspaceId, sourceMon, direction } = move;
  const srcFrame = frames.find((f) => f.window === focused);
  const tgtFrame = frames.find((f) => f.window === target);
  if (!srcFrame || !tgtFrame) return false;

  const targetMon = h.workspaceManager.getMonitorIndexForWindow(target);
  // Across monitors, each frame's edges are judged against its own work
  // area: the monitors' top bars, resolutions and offsets differ.
  const srcArea = h.workspaceManager.getWorkAreaForMonitor(workspaceId, sourceMon);
  const tgtArea = h.workspaceManager.getWorkAreaForMonitor(workspaceId, targetMon);
  const crossMonitor = sourceMon !== targetMon;
  const { axis, place } = crossMonitor
    ? chooseInsertion(direction, srcFrame, tgtFrame, srcArea, tgtArea)
    : chooseInsertion(direction, srcFrame, tgtFrame);
  log.debug(
    "move %s %s: insert next to %s, %s (monitor %d) -> %s (monitor %d)%s: %s split, %s",
    direction,
    focused.get_title() ?? "unknown",
    target.get_title() ?? "unknown",
    rectToString(srcFrame),
    sourceMon,
    rectToString(tgtFrame),
    targetMon,
    crossMonitor ? `, relative to work areas ${rectToString(srcArea)} / ${rectToString(tgtArea)}` : "",
    axis,
    place,
  );
  const scope = h.editScope(workspaceId, focused);
  return h.model.leafOf(focused)?.stack
    ? h.model.tryMoveLeaf(scope, `move ${direction}`, focused, targetMon, { target, axis, place })
    : h.model.tryInsertNextTo(scope, `move ${direction}`, focused, targetMon, target, axis, place);
}

// The nearest monitor in `direction` with no windows and tiling on, that the
// focused window's tile shares a border with.
function findEmptyMonitorInDirection(
  h: CommandHooks,
  workspaceId: number,
  srcMon: number,
  srcTile: WorkAreaRect,
  direction: Direction,
): number | null {
  const candidates = [];
  for (let m = 0; m < h.workspaceManager.getMonitorCount(); m += 1) {
    if (h.isNoTiling(workspaceId, m) || m === srcMon || h.model.treeFor(workspaceId, m)) continue;
    candidates.push({ monitorIndex: m, area: h.workspaceManager.getWorkAreaForMonitor(workspaceId, m) });
  }
  const srcArea = h.workspaceManager.getWorkAreaForMonitor(workspaceId, srcMon);
  return emptyMonitorInDirection(srcArea, srcTile, direction, candidates);
}

// Grows or shrinks the focused window's tile: left and right move the
// nearest vertical split above it, up and down the nearest horizontal one,
// by the resize step. The ratio grows when the window is the split's first
// child and the key points away from it, and shrinks the other way round.
// A floating window is resized around its center instead. Returns what
// changed, for a shortcut still held to carry on.
export function resizeInDirection(h: CommandHooks, direction: Direction): Resize | FloatResize | null {
  const focused = h.tracker.getFocusedManaged();
  if (!focused) return null;
  if (h.blockedByNoTiling(focused, "resize")) return null;
  // Before focus mode, as for a move.
  if (h.floating.isFloating(focused)) return resizeFloat(h, focused, direction);
  if (h.blockedByFocusMode(focused, "resize")) return null;

  const wantedAxis = directionAxis(direction);
  const grows = direction === "right" || direction === "down";
  let node: TreeNode | null = h.model.leafOf(focused);
  let split: SplitNode | null = node?.parent ?? null;
  while (split && split.axis !== wantedAxis) {
    node = split;
    split = split.parent;
  }
  if (!split) return null;

  const sign = grows === (split.first === node) ? 1 : -1;
  const wanted = Math.min(RATIO_MAX, Math.max(RATIO_MIN, split.ratio + sign * RESIZE_STEP));
  const next = boundRatio(h, focused, split, wanted);
  if (next !== wanted) {
    log.debug(
      "resize %s: ratio %s -> %s capped at %s by minimum sizes",
      direction,
      split.ratio.toFixed(3),
      wanted.toFixed(3),
      next.toFixed(3),
    );
  }
  if (Math.abs(next - split.ratio) < 1e-9) {
    h.shake(focused);
    return null;
  }
  h.model.moveSplit(split, next);
  h.relayouts.request();
  return { window: focused, split, sign };
}

const within = (size: number, limit: number, sign: 1 | -1): number =>
  sign > 0 ? Math.min(size, limit) : Math.max(size, limit);

// What a press of a resize shortcut did to a float, `to` where it sent it.
export interface FloatResize {
  window: MetaWindow;
  side: Side;
  sign: 1 | -1;
  to: CenteredFrame;
}

// A press of the resize shortcut on a float: a step of the work area.
function resizeFloat(h: CommandHooks, window: MetaWindow, direction: Direction): FloatResize | null {
  if (isHeldInPlace(window)) return null;
  const side = direction === "left" || direction === "right" ? "width" : "height";
  const sign = direction === "right" || direction === "down" ? 1 : -1;
  const { area } = floatStance(h, window);
  const from = h.floating.resizesFrom(window, h.readFrame(window));
  const size = from.frame[side];
  const limit = floatSizeLimit(from.frame, area, h.sizeLimits(window), side, sign);
  if (size === limit) {
    h.shake(window);
    return null;
  }
  const step = Math.max(1, Math.round(area[side] * RESIZE_STEP));
  const to = floatSized(from, area, side, within(size + sign * step, limit, sign));
  log.debug("resize %s: float %s -> %s", direction, window.get_title() ?? "unknown", rectToString(to.frame));
  h.resizeFloating(window, to, false);
  return { window, side, sign, to };
}

// What a held resize shortcut does to the float its press resized, each frame:
// it goes on at the pace of a tile's split, up to the limit.
export function floatResizeHold(
  h: CommandHooks,
  { window, side, sign, to: from }: FloatResize,
): (heldMs: number) => boolean {
  let last = from.frame;
  return (heldMs) => {
    if (h.tracker.getFocusedManaged() !== window || !h.floating.isFloating(window)) return false;
    if (isHeldInPlace(window) || h.isOnNoTilingKey(window)) return false;
    // Moved or resized by something else.
    if (!sameRect(h.floating.standsAt(window, h.readFrame(window)), last)) return false;
    if (heldMs < HOLD_DELAY_MS) return true;
    const { area } = floatStance(h, window);
    const limit = floatSizeLimit(last, area, h.sizeLimits(window), side, sign);
    const wanted = Math.round(from.frame[side] + heldRatio(0, sign, heldMs) * area[side]);
    const size = within(wanted, limit, sign);
    if (size !== last[side]) {
      const to = floatSized(from, area, side, size);
      last = to.frame;
      h.resizeFloating(window, to, true);
    }
    if (size !== limit) return true;
    // After the placement, which would end the shake.
    h.shake(window);
    return false;
  };
}

// `ratio` for a split above `window`, stopped where the shrinking side reaches
// its windows' minimum size. Past it the client refuses the smaller tile, so
// the growing side only overlaps it and pushes it off the monitor.
export function boundRatio(h: CommandHooks, window: MetaWindow, split: SplitNode, ratio: number): number {
  const workspaceId = h.workspaceManager.getWorkspaceIdForWindow(window);
  const monitorIndex = h.workspaceManager.getMonitorIndexForWindow(window);
  const tree = h.model.treeFor(workspaceId, monitorIndex);
  if (!tree) return ratio;
  const workArea = h.workspaceManager.getWorkAreaForMonitor(workspaceId, monitorIndex);
  const rect = splitNodeRect(tree, split, workArea);
  if (!rect) return ratio;
  const span = split.axis === "vertical" ? rect.width : rect.height;
  const { gapInner = 0, gapOuter = 0 } = h.settings ?? {};
  return constrainRatio(split.ratio, ratio, ratioBounds(split, span, h.tileMinSize, gapInner, gapOuter));
}

// Whether `window` can still be resized along `split`: it has the focus, on a
// screen that shows its tile, and the split is still above it.
export function canResize(h: CommandHooks, window: MetaWindow, split: SplitNode): boolean {
  if (h.tracker.getFocusedManaged() !== window || h.floating.isFloating(window)) return false;
  if (window.is_fullscreen() || window.maximized_horizontally || window.maximized_vertically) return false;
  const workspaceId = h.workspaceManager.getWorkspaceIdForWindow(window);
  const monitorIndex = h.workspaceManager.getMonitorIndexForWindow(window);
  if (workspaceId !== h.workspaceManager.getActiveWorkspaceId()) return false;
  if (h.isSuspended(workspaceId, monitorIndex)) return false;
  for (let node = h.model.leafOf(window)?.parent ?? null; node; node = node.parent) {
    if (node === split) return true;
  }
  return false;
}

// The focused window goes a quarter turn clockwise around its sibling.
export function rotateFocused(h: CommandHooks): void {
  const focused = h.tracker.getFocusedManaged();
  if (!focused) return;
  if (h.blockedByMode(focused, "orientation")) return;
  if (h.floating.isFloating(focused)) return;

  const workspaceId = h.workspaceManager.getWorkspaceIdForWindow(focused);
  const sourceMon = h.workspaceManager.getMonitorIndexForWindow(focused);
  const sourceTree = h.model.treeFor(workspaceId, sourceMon);
  if (!sourceTree) return;
  const focusedLeaf = findLeaf(sourceTree, focused);
  if (!focusedLeaf || !focusedLeaf.parent) return;

  const parent = focusedLeaf.parent;
  const workArea = h.workspaceManager.getWorkAreaForMonitor(workspaceId, sourceMon);
  const span = splitNodeRect(sourceTree, parent, workArea)?.width;
  const rotated = h.model.tryRotate(h.editScope(workspaceId, focused), sourceMon, focusedLeaf, span);
  if (!rotated) return;
  const isFirst = parent.first === focusedLeaf;
  log.debug(
    "rotate %s: now %s its neighbor",
    focused.get_title() ?? "unknown",
    parent.axis === "vertical" ? (isFirst ? "left of" : "right of") : isFirst ? "above" : "below",
  );
  h.relayouts.request();
}
