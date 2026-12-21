// SPDX-License-Identifier: GPL-3.0-or-later

import { chooseInsertion, emptyMonitorInDirection } from "../model/Insertion.js";
import { tryInsertNextTo, tryLayoutChange, tryStackOnto, trySwap, type EditScope } from "../model/LayoutEdits.js";
import type { LayoutModel } from "../model/LayoutModel.js";
import {
  cycleStack,
  directionAxis,
  exchangeChildren,
  extractWindows,
  findLeaf,
  findWindowInDirection,
  flattenToFrames,
  membersOf,
  rotateClockwise,
  splitNodeRect,
  type Direction,
  type LeafNode,
  type SplitNode,
  type TreeNode,
} from "../model/LayoutTree.js";
import { Logger } from "../model/Logger.js";
import type { FloatingState } from "../model/FloatingState.js";
import { constrainRatio, ratioBounds, RATIO_MAX, RATIO_MIN, type MinFrameSize } from "../model/MinSize.js";
import { rectToString } from "../model/Rect.js";
import { ancestorSplits, splitsAround } from "../model/Refit.js";
import type { MetaWindow, WindowFrame, WorkAreaRect } from "../model/types.js";
import type { Settings } from "../shell/Settings.js";
import type { WindowTracker } from "../shell/WindowTracker.js";
import type { WorkspaceManager } from "../shell/WorkspaceManager.js";
import type { FocusMode } from "../ui/FocusMode.js";
import type { RelayoutSchedule } from "./RelayoutSchedule.js";

// What the user's commands do to the focused window: focus, swap, stack,
// move and resize in a direction, cycle a stack, rotate. They own no state:
// each reads the layout and the screens' modes, changes the layout through
// LayoutEdits, and requests the relayout that shows it.

const log = new Logger("Commands");

export interface CommandHooks {
  model: LayoutModel;
  workspaceManager: WorkspaceManager;
  tracker: WindowTracker;
  floating: FloatingState;
  focusMode: FocusMode;
  relayouts: RelayoutSchedule;
  settings: Settings | undefined;
  editScope: (workspaceId: number) => EditScope;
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
  // Starts a thumbnail selection instead, if focus mode's strip is that way.
  startSelection: (focused: MetaWindow, direction: Direction) => boolean;
  // Raises a window directional focus moved to.
  raise: (window: MetaWindow) => void;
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
  if (h.blockedByFocusMode(focused, "focus")) return;
  const workspaceId = h.workspaceManager.getWorkspaceIdForWindow(focused);
  const monitorIndex = h.workspaceManager.getMonitorIndexForWindow(focused);
  const frames: WindowFrame[] = [];
  for (let m = 0; m < h.workspaceManager.getMonitorCount(); m += 1) {
    const tree = h.model.treeFor(workspaceId, m);
    if (!tree) continue;
    // With tiling off, the windows are where they are drawn, not on tiles:
    // focus moves among those of the focused window's own monitor.
    if (m === monitorIndex && h.isNoTiling(workspaceId, m)) {
      frames.push(...extractWindows(tree).map((window) => ({ window, ...h.readFrame(window) })));
    } else if (!h.isSuspended(workspaceId, m)) {
      frames.push(...flattenToFrames(tree, h.workspaceManager.getWorkAreaForMonitor(workspaceId, m)));
    }
  }

  const target = findWindowInDirection(frames, focused, direction);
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
  if (!trySwap(h.editScope(workspaceId), `swap ${direction}`, focused, target)) return;
  h.relayouts.request();
}

// Puts the focused window in a stack with the tiled window in `direction`: it
// leaves its own tile (or stack) and joins that one's, shown there. Nothing
// happens at a boundary.
export function stackInDirection(h: CommandHooks, direction: Direction): void {
  const focused = h.tracker.getFocusedManaged();
  if (!focused) return;
  if (h.blockedByMode(focused, "stack")) return;
  if (h.floating.isFloating(focused)) return;
  const workspaceId = h.workspaceManager.getWorkspaceIdForWindow(focused);
  const target = findWindowInDirection(tiledFrames(h, workspaceId), focused, direction);
  if (!target) return;
  stackOnto(h, focused, target, `stack ${direction}`);
}

// Puts `window` in a stack with `target`, a tiled window: it leaves its own
// tile and joins `target`'s, shown there. Returns whether it did.
export function stackOnto(h: CommandHooks, window: MetaWindow, target: MetaWindow, what: string): boolean {
  const workspaceId = h.workspaceManager.getWorkspaceIdForWindow(target);
  const targetMon = h.workspaceManager.getMonitorIndexForWindow(target);
  const stack = tryStackOnto(h.editScope(workspaceId), what, window, targetMon, target);
  if (!stack) return false;
  log.info(
    "%s: %s joins %s's stack (%d windows)",
    what, window.get_title() ?? "unknown", target.get_title() ?? "unknown", membersOf(stack).length,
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
  const next = cycleStack(leaf, steps);
  if (!next || next === focused) return;
  log.debug("stack: %s -> %s", focused.get_title() ?? "unknown", next.get_title() ?? "unknown");
  // In focus mode the stack's window is the centred one, so the new one
  // takes its place there before the relayout: left to the relayout, the
  // old one, no longer shown, would hand the centre to another window
  // until the focus below brought it back.
  if (h.focusMode.isActive(workspaceId, monitorIndex) && h.focusMode.centredFor(workspaceId, monitorIndex) === focused) {
    h.focusMode.setCentred(workspaceId, monitorIndex, next);
  }
  // Shown at once, before it takes focus, so focus never sits on a hidden
  // window.
  h.relayouts.request({ immediate: true });
  next.focus(global.get_current_time());
}

// Moves the focused window in `direction`: out of its stack, beside the
// tile there, onto an empty monitor beyond the edge, or round its sibling
// at the edge. Refused, with nothing changed, when the windows would not fit.
export function moveInDirection(h: CommandHooks, direction: Direction): void {
  const focused = h.tracker.getFocusedManaged();
  if (!focused) return;
  if (h.blockedByMode(focused, "move")) return;
  if (h.floating.isFloating(focused)) return;

  const workspaceId = h.workspaceManager.getWorkspaceIdForWindow(focused);
  const sourceMon = h.workspaceManager.getMonitorIndexForWindow(focused);
  const frames = tiledFrames(h, workspaceId);
  const sourceTree = h.model.treeFor(workspaceId, sourceMon);
  const focusedLeaf = sourceTree ? findLeaf(sourceTree, focused) : null;
  // A window of a stack moves out of it, beside its tile.
  if (focusedLeaf?.stack) {
    moveOutOfStack(h, focused, workspaceId, sourceMon, direction);
    return;
  }

  const target = findWindowInDirection(frames, focused, direction);
  const move = { focused, workspaceId, sourceMon, direction };
  let moved: boolean;
  if (!target) {
    moved = moveAtEdge(h, move, frames, focusedLeaf);
  } else {
    const siblings = sourceTree && focusedLeaf ? siblingSplit(sourceTree, focusedLeaf, target, direction) : null;
    moved = siblings && sourceTree
      ? exchangeSiblings(h, move, sourceTree, siblings)
      : insertBeside(h, move, frames, target);
  }
  if (moved) h.relayouts.request();
}

interface Move {
  focused: MetaWindow;
  workspaceId: number;
  sourceMon: number;
  direction: Direction;
}

// Takes `window` out of its stack, into a tile of its own beside the
// stack's in `direction`.
function moveOutOfStack(h: CommandHooks, window: MetaWindow, workspaceId: number, monitorIndex: number, direction: Direction): void {
  const tree = h.model.treeFor(workspaceId, monitorIndex);
  const leaf = tree ? findLeaf(tree, window) : null;
  // Any other member names the stack's tile, which stays.
  const other = leaf ? membersOf(leaf).find((w) => w !== window) : undefined;
  if (!other) return;
  const place = direction === "left" || direction === "up" ? "before" : "after";
  if (!tryInsertNextTo(h.editScope(workspaceId), `unstack ${direction}`, window, monitorIndex, other, directionAxis(direction), place)) {
    return;
  }
  h.relayouts.request();
}

// No window in `direction`: onto an adjacent empty monitor that way, or else
// round the window's sibling, so it ends up on that side of their split.
function moveAtEdge(h: CommandHooks, move: Move, frames: WindowFrame[], focusedLeaf: LeafNode | null): boolean {
  const { focused, workspaceId, sourceMon, direction } = move;
  const srcTile = frames.find((f) => f.window === focused);
  const emptyMon = srcTile ? findEmptyMonitorInDirection(h, workspaceId, sourceMon, srcTile, direction) : null;
  if (emptyMon !== null) {
    h.model.placeAlone(focused, workspaceId, emptyMon);
    return true;
  }
  if (!focusedLeaf || !focusedLeaf.parent) return false;
  const parent = focusedLeaf.parent;
  const wantedAxis = directionAxis(direction);
  const wantsFirst = direction === "left" || direction === "up";
  const sibling = parent.first === focusedLeaf ? parent.second : parent.first;
  const alreadyOnTargetSide = wantsFirst ? parent.first === focusedLeaf : parent.second === focusedLeaf;
  if (parent.axis === wantedAxis && alreadyOnTargetSide) return false;
  const was = { axis: parent.axis, ratio: parent.ratio, first: parent.first, second: parent.second };
  return tryLayoutChange(
    h.editScope(workspaceId),
    `move ${direction}`,
    [sourceMon],
    () => {
      parent.axis = wantedAxis;
      parent.ratio = 0.5;
      parent.first = wantsFirst ? focusedLeaf : sibling;
      parent.second = wantsFirst ? sibling : focusedLeaf;
      return splitsAround(parent);
    },
    () => Object.assign(parent, was),
  );
}

// The split along the move's axis whose two leaves are the focused window
// and the target, or null. A sibling that is a subtree is not this case: the
// target is then a leaf inside it, with another parent.
function siblingSplit(tree: TreeNode, focusedLeaf: LeafNode, target: MetaWindow, direction: Direction): SplitNode | null {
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
// Tiles keep their size to the pixel, but what the window is drawn at need
// not: applyGaps insets an edge flush with the work area by gap-outer and an
// interior edge by half of gap-inner. When exactly one side of the split
// touches the work area's edge on this axis (a nested pair, X | A | B), each
// window's drawn size changes by gap-outer - ceil(gap-inner / 2), 4px with
// the default gaps. So the exchange still goes through the refit, which
// moves the split, or refuses the move, for a window that the narrower inset
// would push past its minimum.
function exchangeSiblings(h: CommandHooks, move: Move, tree: TreeNode, parent: SplitNode): boolean {
  const workArea = h.workspaceManager.getWorkAreaForMonitor(move.workspaceId, move.sourceMon);
  const rect = splitNodeRect(tree, parent, workArea);
  const span = rect ? (parent.axis === "vertical" ? rect.width : rect.height) : undefined;
  const was = { ratio: parent.ratio, first: parent.first, second: parent.second };
  return tryLayoutChange(
    h.editScope(move.workspaceId),
    `move ${move.direction}`,
    [move.sourceMon],
    () => {
      exchangeChildren(parent, span);
      return [parent, ...ancestorSplits(parent)];
    },
    () => Object.assign(parent, was),
  );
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
    direction, focused.get_title() ?? "unknown", target.get_title() ?? "unknown",
    rectToString(srcFrame), sourceMon, rectToString(tgtFrame), targetMon,
    crossMonitor ? `, relative to work areas ${rectToString(srcArea)} / ${rectToString(tgtArea)}` : "",
    axis, place,
  );
  return tryInsertNextTo(h.editScope(workspaceId), `move ${direction}`, focused, targetMon, target, axis, place);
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
export function resizeInDirection(h: CommandHooks, direction: Direction): void {
  const focused = h.tracker.getFocusedManaged();
  if (!focused) return;
  if (h.blockedByMode(focused, "resize")) return;
  if (h.floating.isFloating(focused)) return;

  const workspaceId = h.workspaceManager.getWorkspaceIdForWindow(focused);
  const monitorIndex = h.workspaceManager.getMonitorIndexForWindow(focused);
  const tree = h.model.treeFor(workspaceId, monitorIndex);
  if (!tree) return;
  const focusedLeaf = findLeaf(tree, focused);
  if (!focusedLeaf) return;

  const wantedAxis = directionAxis(direction);
  const grows = direction === "right" || direction === "down";
  let node: TreeNode = focusedLeaf;
  let split: SplitNode | null = focusedLeaf.parent;
  while (split && split.axis !== wantedAxis) {
    node = split;
    split = split.parent;
  }
  if (!split) return;

  const step = h.settings?.resizeStep ?? 0.05;
  const delta = (grows ? step : -step) * (split.first === node ? 1 : -1);
  let next = Math.min(RATIO_MAX, Math.max(RATIO_MIN, split.ratio + delta));
  // Stop where the shrinking side reaches its windows' minimum size. Past it
  // the client refuses the smaller tile, so the growing side only overlaps
  // it and pushes it off the monitor.
  const splitRect = splitNodeRect(tree, split, h.workspaceManager.getWorkAreaForMonitor(workspaceId, monitorIndex));
  if (splitRect) {
    const span = split.axis === "vertical" ? splitRect.width : splitRect.height;
    const bounds = ratioBounds(split, span, h.tileMinSize, h.settings?.gapInner ?? 0, h.settings?.gapOuter ?? 0);
    const bounded = constrainRatio(split.ratio, next, bounds);
    if (bounded !== next) {
      log.debug(
        "resize %s: ratio %s -> %s capped at %s by minimum sizes (bounds %s..%s)",
        direction,
        split.ratio.toFixed(3), next.toFixed(3), bounded.toFixed(3),
        bounds.lo.toFixed(3), bounds.hi.toFixed(3),
      );
    }
    next = bounded;
  }
  if (Math.abs(next - split.ratio) < 1e-9) return;
  split.ratio = next;
  h.relayouts.request();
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
  const was = { axis: parent.axis, ratio: parent.ratio, first: parent.first, second: parent.second };
  const rotated = tryLayoutChange(
    h.editScope(workspaceId),
    "rotate",
    [sourceMon],
    () => {
      rotateClockwise(focusedLeaf, span);
      return splitsAround(parent);
    },
    () => Object.assign(parent, was),
  );
  if (!rotated) return;
  const isFirst = parent.first === focusedLeaf;
  log.debug(
    "rotate %s: now %s its neighbor",
    focused.get_title() ?? "unknown",
    parent.axis === "vertical" ? (isFirst ? "left of" : "right of") : (isFirst ? "above" : "below"),
  );
  h.relayouts.request();
}
