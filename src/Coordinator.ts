// SPDX-License-Identifier: GPL-3.0-or-later

import GLib from "gi://GLib";
import Meta from "gi://Meta";
import { describeFocusMode, describeTiles, describeTree, type Snapshot, type SnapshotTile, type SnapshotTree, type WindowRef } from "./DebugSnapshot.js";
import { DeferredRaise } from "./DeferredRaise.js";
import { DragController } from "./DragController.js";
import type { Size } from "./AppSizes.js";
import { computeFloatFrame, coversMostOfWorkArea, isStillAtPlacement } from "./FloatGeometry.js";
import { computeFocusLayout, parseFocusSide, type FocusLayout } from "./FocusLayout.js";
import { FocusMode, iconOverhang, type FocusModeInfo } from "./FocusMode.js";
import { LayoutModes, nextMode, renumbering, type LayoutMode } from "./LayoutModes.js";
import { configuredMode, ConfiguredModes } from "./ModeOverrides.js";
import { PanelIndicator, type PanelHost } from "./PanelIndicator.js";
import { scatterRects } from "./Scatter.js";
import { WindowHider } from "./WindowHider.js";
import { Stacks } from "./Stacks.js";
import { computeStackLayout, type StackLayout } from "./StripLayout.js";
import { BAR_PADDING_PX } from "./TabStyle.js";
import { STACK_STRIP, StackStrips, type StackStripEntry } from "./StackStrip.js";
import { awayFromStrip, nearestSlot, step, towardStrip } from "./FocusSelection.js";
import { FocusSelectionGrab } from "./FocusSelectionGrab.js";
import { FloatingState } from "./FloatingState.js";
import { chooseInsertion, isCentredOn } from "./Insertion.js";
import { KeybindingRegistry } from "./Keybindings.js";
import { LayoutApplier } from "./LayoutApplier.js";
import { LayoutModel } from "./LayoutModel.js";
import { applyGaps } from "./LayoutEngine.js";
import { LockGuard } from "./LockGuard.js";
import { containsNode, copyTree, cycleStack, exchangeChildren, extractVisibleWindows, extractWindows, findLeaf, findNearestFrame, findNearestWindow, findWindowInDirection, flattenToFrames, hiddenMembersOf, insertNextTo, makeLeaf, membersOf, reattach, restackAt, rotateClockwise, showMember, splitNodeRect, stackInto, stackLeaves, swapWindowsInTrees } from "./LayoutTree.js";
import type { Direction, LeafNode, SplitNode, TreeNode } from "./LayoutTree.js";
import type { SplitAxis } from "./types.js";
import { Logger } from "./Logger.js";
import { mergeOrphansIntoTree } from "./MonitorMerge.js";
import { constrainRatio, containFrame, ratioBounds, RATIO_MAX, RATIO_MIN } from "./MinSize.js";
import { ancestorSplits, fitInsertion, measureOverflow, refit, splitsAround, worsened, type FitEnv, type FitTree } from "./Refit.js";
import { type Place, type Presized, SpawnPresize } from "./SpawnPresize.js";
import { StrategyRegistry } from "./StrategyRegistry.js";
import type { MetaWindow, WindowFrame, WorkAreaRect } from "./types.js";
import { WindowFilter } from "./WindowFilter.js";
import { identifiersOf } from "./WindowRules.js";
import { WindowTracker } from "./WindowTracker.js";
import type { AddedTiming } from "./WindowTracker.js";
import { WorkspaceManager } from "./WorkspaceManager.js";
import type { Settings } from "./Settings.js";
import { animationLog, type AnimationRecord, animationsSince, work, type WorkReport } from "./Stats.js";
import { animationsEnabled, type MotionKind, withMotion } from "./Animations.js";

function rectToString(rect: WorkAreaRect): string {
  return `${rect.width}x${rect.height}+${rect.x}+${rect.y}`;
}

// Which side of `tile` the rect `frame` sits on, as a split to insert with.
// Offsets are normalized by the tile's own extent so the comparison is about
// which edge the window is nearer, not which axis happens to be longer in
// pixels: a third of the way off-centre in a narrow tile beats the same
// pixel offset in a wide one.
// The tree position a window occupied before it was floated, as the inverse of
// the removal that took it out: removeWindow collapses the window's parent and
// promotes its sibling, so re-splitting that same sibling on the same axis,
// ratio and side reproduces the original tree exactly.
//
// A window floated out of a stack (PR-39) left the stack's leaf in place, so
// its origin is that leaf and its place in the stack's order instead.
type FloatOrigin =
  | { kind: "split"; sibling: TreeNode; axis: SplitAxis; ratio: number; place: "before" | "after" }
  | { kind: "stack"; leaf: LeafNode; index: number; shown: boolean };

function chooseSideOfTile(
  frame: WorkAreaRect,
  tile: WorkAreaRect,
): { axis: SplitAxis; place: "before" | "after" } {
  const dx = (frame.x + frame.width / 2) - (tile.x + tile.width / 2);
  const dy = (frame.y + frame.height / 2) - (tile.y + tile.height / 2);
  const nx = tile.width > 0 ? dx / tile.width : 0;
  const ny = tile.height > 0 ? dy / tile.height : 0;

  if (Math.abs(nx) >= Math.abs(ny)) {
    return { axis: "vertical", place: nx < 0 ? "before" : "after" };
  }
  return { axis: "horizontal", place: ny < 0 ? "before" : "after" };
}

// Mirrors the gschema default for float-default-fraction; only reached when
// the Coordinator was constructed without Settings (tests / bare embedding).
const DEFAULT_FLOAT_FRACTION = 0.4;
// Likewise for focus-mode-fraction and focus-mode-thumbnail-size.
const DEFAULT_FOCUS_MODE_FRACTION = 0.97;
const DEFAULT_FOCUS_MODE_THUMBNAIL_SIZE = 120;
// And for stack-tab-height.
const DEFAULT_STACK_TAB_HEIGHT = 34;

// More relayouts than this within RELAYOUT_RATE_WINDOW_US is a feedback loop,
// not user activity: a spawn burst or a hot-plug merge stays well under it.
const RELAYOUT_RATE_LIMIT = 20;
const RELAYOUT_RATE_WINDOW_US = 1_000_000;

function directionAxis(direction: Direction): SplitAxis {
  return (direction === "left" || direction === "right") ? "vertical" : "horizontal";
}

type MinFrame = { width: number; height: number };

// What DragController may reach on the Coordinator (see dragContext).
export interface DragContext {
  model: LayoutModel;
  tracker: WindowTracker;
  workspaceManager: WorkspaceManager;
  floating: FloatingState;
  settings: Settings | undefined;
  requestRelayout: () => void;
  markPendingCrossMonitor: (w: MetaWindow) => void;
  markDragging: (w: MetaWindow) => void;
  unmarkDragging: (w: MetaWindow) => void;
  // Ends an animation of ours that follows the window's frame (PR-79), which
  // would otherwise go on drawing it toward a tile while the grab moves it.
  endFollowingAnimation: (w: MetaWindow) => void;
  forgetFloatOrigin: (w: MetaWindow) => void;
  minFrameSize: (w: MetaWindow) => MinFrame;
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

export class Coordinator {
  private readonly log = new Logger("Coordinator");
  private readonly floating = new FloatingState();
  private readonly filter: WindowFilter;
  private readonly tracker: WindowTracker;
  private readonly model = new LayoutModel();
  private readonly registry = new StrategyRegistry();
  private readonly applier: LayoutApplier;
  private readonly workspaceManager = new WorkspaceManager();
  // Gives new windows their tile before they are first drawn (PR-81).
  private readonly presize = new SpawnPresize({
    predict: (window, ahead): Place | null => this.predictTile(window, ahead),
    hasSibling: (window): boolean => this.hasSibling(window),
    rejected: (window, own): void => this.placeRejected(window, own),
  });
  readonly keybindings = new KeybindingRegistry();
  private readonly unsubscribers: Array<() => void> = [];
  private readonly settings: Settings | undefined;

  private relayoutSourceId: number | null = null;
  // The relayout for pre-sized windows, before the next paint, or 0 (PR-81).
  private openingLaterId = 0;
  // Windows at their first frame whose opening relayout has not run yet: what
  // makes room for them moves as they open, quickly (PR-80).
  private readonly opening = new Set<MetaWindow>();
  // The motion of the un-maximize being issued right now (PR-80).
  private unmaximizeMotion: MotionKind | null = null;
  // Idle activations of thumbnails that maximized or went fullscreen
  // (PR-57b), by window, cancelled on removal and disable.
  private readonly pendingThumbnailActivations = new Map<MetaWindow, number>();
  // Focus mode as it was when the screen locked, restored on unlock (PR-57b).
  // The windows are shown for the lock, so nothing hidden sits under it.
  private focusModeBeforeLock: FocusModeInfo[] = [];
  private started = false;
  private applying = false;
  // Set when a relayout is requested while performRelayout is already running
  // (e.g. an {immediate: true} new-window placement landing mid-apply during a
  // spawn burst). Retried via the coalescing idle path once the in-flight
  // apply finishes, instead of being silently dropped.
  private relayoutMissed = false;
  // How the windows of the missed one move, for its retry (PR-80).
  private missedMotion: MotionKind | "either" | null = null;
  // How the windows of the pending relayout move (PR-80): quick only when
  // every request it gathers is a window opening or closing.
  private pendingMotion: MotionKind | "either" | null = null;
  // Monotonic timestamps of the relayouts in the last second, for the storm
  // warning; relayoutRateWarned keeps it to one line per burst.
  private relayoutTimes: number[] = [];
  private relayoutRateWarned = false;
  // Each window's frame as captured the moment before we first tiled it —
  // i.e. the size the app asked for. Used to give a floated window its
  // "natural" size rather than whatever tile it happened to occupy. Holds
  // strong MetaWindow refs, so entries are dropped on onRemoved and cleared
  // in stop().
  private readonly naturalSizes = new Map<MetaWindow, WorkAreaRect>();
  // The frame we centred each floating window to, kept so un-float can tell a
  // window the user has since moved from one still sitting where we put it.
  // Same strong-ref discipline as naturalSizes.
  private readonly floatPlacements = new Map<MetaWindow, WorkAreaRect>();
  // Where each floating window sat in its tree before it left: the sibling it
  // was split from, and how. Enough to put it back exactly, which its frame is
  // not — the tree re-flows the moment the window leaves it, so by un-float
  // time the saved rect can describe a tile that no longer exists.
  // Holds a subtree, so it pins every MetaWindow inside it until cleared.
  private readonly floatOrigins = new Map<MetaWindow, FloatOrigin>();
  // Windows our own commands (swap, keyboard move, drop) are about to move
  // across monitors. Diagnostic only: onMoved clears the entry and uses it to
  // label its log line, but no longer suppresses anything on it. What keeps
  // those moves from being re-homed is that the model is updated first, so
  // onMoved finds the window already in its tree (see onMoved).
  private readonly pendingCrossMonitorSwap = new Set<MetaWindow>();
  private readonly draggingWindows = new Set<MetaWindow>();
  // One in-flight deferred un-maximize per window (see scheduleUnmaximize).
  // Cancelled on window removal and on disable so no idle fires after teardown.
  private readonly pendingUnmaximize = new Map<MetaWindow, number>();
  // A directional-focus raise waiting for an un-maximize animation to end.
  private readonly deferredRaise = new DeferredRaise();
  private readonly dragController: DragController;
  private readonly lockGuard = new LockGuard();
  // Per-(workspace, monitor) focus mode (PR-57). Owns hidden actors and their
  // clones, so it is torn down first on disable and on lock.
  private readonly focusMode: FocusMode;
  // The keys with tiling turned off (PR-15), by Meta workspace.
  private readonly modes = new LayoutModes<unknown>();
  // The mode last applied to each screen from the configuration (PR-23).
  private readonly configuredModes = new ConfiguredModes<unknown>();
  // The workspaces by index, as the model and focus mode know them.
  private workspaces: unknown[] = [];
  // Every window actor the extension hides (focus mode, stacks).
  private readonly hider = new WindowHider();
  // Keeps the hidden members of every stack hidden (PR-39).
  private readonly stacks = new Stacks(this.hider);
  // The strips of tabs along the top of stacks' tiles (PR-39).
  private readonly stackStrips = new StackStrips({
    animationsEnabled,
    activeWorkspaceId: (): number => this.workspaceManager.getActiveWorkspaceId(),
    relayout: (): void => this.requestRelayout(),
  });
  // Holds the keyboard while a thumbnail is selected (PR-57c).
  private readonly selectionGrab: FocusSelectionGrab;
  // Set instead of acting when a relayout / monitors-changed lands while the
  // session is locked; drained once by handleUnlocked() on the locked ->
  // unlocked edge. See LockGuard.
  private pendingRelayoutWhileLocked = false;
  private pendingMonitorsChanged = false;
  // The configured modes changed, or a screen appeared, while locked.
  private pendingConfiguredModes = false;
  private pendingConfigChanged = false;
  // The top bar's button (PR-70), while shown.
  private panel: PanelIndicator | null = null;

  constructor(settings?: Settings) {
    this.settings = settings;
    this.filter = new WindowFilter(settings);
    this.tracker = new WindowTracker(this.filter, this.floating);
    this.applier = new LayoutApplier(
      this.floating,
      settings,
      (window) => this.tracker.isManaged(window),
      {
        requestRelayout: (): void => this.requestRelayout(),
        isDragging: (window): boolean => this.draggingWindows.has(window),
        isLaidOut: (window): boolean => !this.isOnNoTilingKey(window),
      },
    );
    this.focusMode = new FocusMode({
      animationsEnabled,
      activeWorkspaceId: (): number => this.workspaceManager.getActiveWorkspaceId(),
      animateFrom: (window, rect): void => this.applier.animateFrom(window, rect),
      revealOnNextPlacement: (window): void => this.applier.revealOnNextPlacement(window),
      selectionEnded: (): void => this.selectionGrab.end(),
      relayout: (): void => this.requestRelayout(),
    }, this.hider);
    this.selectionGrab = new FocusSelectionGrab(
      (action) => this.keybindings.nameOfAction(action),
      {
        keybinding: (name): void => this.onSelectionKeybinding(name),
        activate: (): void => this.promoteSelection(),
        cancel: (reason): void => this.focusMode.clearSelection(reason),
        click: (x, y): void => this.onSelectionClick(x, y),
        motion: (x, y): void => this.focusMode.pointerMoved(x, y),
        scroll: (event, x, y): void => this.focusMode.scrollDuringSelection(event, x, y),
      },
    );
    this.keybindings.register("toggle-focus-mode", "keybinding-toggle-focus-mode", () => this.toggleFocusMode());
    this.keybindings.register("toggle-no-tiling", "keybinding-toggle-no-tiling", () => this.toggleNoTiling());
    this.keybindings.register("toggle-float", "keybinding-toggle-float", () => {
      const focused = this.tracker.getFocusedManaged();
      if (focused) this.toggleFloat(focused);
    });
    this.keybindings.register("focus-left",  "keybinding-focus-left",  () => this.focusInDirection("left"));
    this.keybindings.register("focus-right", "keybinding-focus-right", () => this.focusInDirection("right"));
    this.keybindings.register("focus-up",    "keybinding-focus-up",    () => this.focusInDirection("up"));
    this.keybindings.register("focus-down",  "keybinding-focus-down",  () => this.focusInDirection("down"));
    this.keybindings.register("swap-left",   "keybinding-swap-left",   () => this.swapInDirection("left"));
    this.keybindings.register("swap-right",  "keybinding-swap-right",  () => this.swapInDirection("right"));
    this.keybindings.register("swap-up",     "keybinding-swap-up",     () => this.swapInDirection("up"));
    this.keybindings.register("swap-down",   "keybinding-swap-down",   () => this.swapInDirection("down"));
    this.keybindings.register("move-left",   "keybinding-move-left",   () => this.moveInDirection("left"));
    this.keybindings.register("move-right",  "keybinding-move-right",  () => this.moveInDirection("right"));
    this.keybindings.register("move-up",     "keybinding-move-up",     () => this.moveInDirection("up"));
    this.keybindings.register("move-down",   "keybinding-move-down",   () => this.moveInDirection("down"));
    this.keybindings.register("stack-left",  "keybinding-stack-left",  () => this.stackInDirection("left"));
    this.keybindings.register("stack-right", "keybinding-stack-right", () => this.stackInDirection("right"));
    this.keybindings.register("stack-up",    "keybinding-stack-up",    () => this.stackInDirection("up"));
    this.keybindings.register("stack-down",  "keybinding-stack-down",  () => this.stackInDirection("down"));
    this.keybindings.register("stack-next",  "keybinding-stack-next",  () => this.cycleFocusedStack(1));
    this.keybindings.register("stack-prev",  "keybinding-stack-prev",  () => this.cycleFocusedStack(-1));
    // Still named for the axis toggle it replaced, so custom bindings keep working.
    this.keybindings.register("toggle-orientation", "keybinding-toggle-orientation", () => this.rotateFocused());
    this.keybindings.register("resize-left",  "keybinding-resize-left",  () => this.resizeInDirection("left"));
    this.keybindings.register("resize-right", "keybinding-resize-right", () => this.resizeInDirection("right"));
    this.keybindings.register("resize-up",    "keybinding-resize-up",    () => this.resizeInDirection("up"));
    this.keybindings.register("resize-down",  "keybinding-resize-down",  () => this.resizeInDirection("down"));
    this.dragController = new DragController(this);
  }

  /** Narrow context exposed to DragController; do not depend on this elsewhere. */
  dragContext(): DragContext {
    return {
      model: this.model,
      tracker: this.tracker,
      workspaceManager: this.workspaceManager,
      floating: this.floating,
      settings: this.settings,
      requestRelayout: (): void => this.requestRelayout(),
      markPendingCrossMonitor: (w: MetaWindow): void => {
        this.pendingCrossMonitorSwap.add(w);
      },
      markDragging: (w: MetaWindow): void => {
        this.draggingWindows.add(w);
      },
      unmarkDragging: (w: MetaWindow): void => {
        this.draggingWindows.delete(w);
      },
      endFollowingAnimation: (w: MetaWindow): void => this.applier.endFollowingAnimation(w),
      // A drag that drops a floating window back into the layout un-floats it
      // without going through toggleFloat, so it has to drop the record too —
      // the window is being placed where it was dropped, not where it came
      // from, and a kept record would pin a detached subtree.
      forgetFloatOrigin: (w: MetaWindow): void => {
        this.floatOrigins.delete(w);
      },
      minFrameSize: (w: MetaWindow): MinFrame => this.tileMinSize(w),
      trySwap: (workspaceId: number, a: MetaWindow, b: MetaWindow): boolean =>
        this.trySwap("drag swap", workspaceId, a, b),
      tryInsertNextTo: (
        workspaceId: number, window: MetaWindow, targetMon: number, target: MetaWindow,
        axis: SplitAxis, place: "before" | "after",
      ): boolean => this.tryInsertNextTo("drop", workspaceId, window, targetMon, target, axis, place),
      stackOnto: (window: MetaWindow, target: MetaWindow): boolean => this.stackOnto(window, target, "drop"),
      stackInset: (window: MetaWindow): number => this.stackInset(window),
      isFocusMode: (workspaceId: number, monitorIndex: number): boolean =>
        this.focusMode.isActive(workspaceId, monitorIndex),
      isNoTiling: (workspaceId: number, monitorIndex: number): boolean =>
        this.isNoTiling(workspaceId, monitorIndex),
      rehome: (w: MetaWindow): void => this.rehomeIfMoved(w),
      dropFree: (w: MetaWindow): void => this.dropFree(w),
    };
  }

  start(): void {
    if (this.started) {
      return;
    }

    this.started = true;

    if (this.settings) {
      this.keybindings.enable(this.settings);
    }

    // Before the tracker, so a trace sees window-created no later than it does.
    this.applier.spawnTrace.start();

    this.workspaces = this.workspaceManager.getWorkspaces();

    const initialWindows = this.workspaceManager.listAllWindows();
    this.log.info("starting, %d initial windows", initialWindows.length);
    this.tracker.start(initialWindows);
    this.presize.enable();

    // Seed the trees with pre-existing windows. Track previous-window per
    // (workspace, monitor) so the dwindle algorithm produces a sensible
    // initial layout within each monitor's tree.
    const prevByKey = new Map<string, MetaWindow>();
    for (const window of this.tracker.getManagedWindows()) {
      const workspaceId = this.workspaceManager.getWorkspaceIdForWindow(window);
      const monitorIndex = this.workspaceManager.getMonitorIndexForWindow(window);
      const key = `${workspaceId}:${monitorIndex}`;
      const prev = prevByKey.get(key) ?? null;
      const workArea = this.workspaceManager.getWorkAreaForMonitor(workspaceId, monitorIndex);
      const strategy = this.registry.getFor(workspaceId, monitorIndex);
      this.model.insertWindow(workspaceId, monitorIndex, window, prev, strategy, workArea);
      this.fitInserted("seed", workspaceId, monitorIndex, window);
      prevByKey.set(key, window);
    }

    this.unsubscribers.push(
      this.tracker.onAdded((window, ctx) => {
        const presized = this.presize.settle(window);
        this.captureNaturalSize(window, ctx.timing, presized?.own ?? null);
        if (ctx.timing === "first-frame") {
          this.applier.noteArriving(window);
          this.opening.add(window);
        }
        if (this.filter.shouldFloatByDefault(window)) {
          // Managed, but never entered the layout: it is floating from birth,
          // so there is no tile to come back to and nothing to re-tile around.
          // The float shortcut still works on it and inserts it into the layout.
          this.floating.save(window, this.readFrame(window));
          this.placeOnFloat(window, { rememberPlacement: false });
          this.log.info("floating by default: %s", window.get_title?.() ?? "unknown");
          return;
        }
        const workspaceId = this.workspaceManager.getWorkspaceIdForWindow(window);
        const monitorIndex = this.monitorToTileOn(window, presized);
        const workArea = this.workspaceManager.getWorkAreaForMonitor(workspaceId, monitorIndex);
        const strategy = this.registry.getFor(workspaceId, monitorIndex);
        this.model.insertWindow(workspaceId, monitorIndex, window, ctx.focusAtCreation, strategy, workArea);
        this.fitInserted("open", workspaceId, monitorIndex, window);
        // With tiling off it stays where Mutter put it, on screen already as
        // far as the layout is concerned: tiling it later is an ordinary move.
        if (this.isNoTiling(workspaceId, monitorIndex)) this.applier.noteShown(window);
        // In focus mode, the new window becomes the centred one, so its first
        // frame is the centred frame (PR-57b).
        this.joinFocusMode(window, workspaceId, monitorIndex, "opened");
        // Apply synchronously (not via idle): we're inside the first-frame
        // handler, and the idle path runs *after* the compositor redraw, so the
        // window would paint at its native size for a frame before snapping to
        // its tile. Placing it now closes that gap.
        //
        // A pre-sized window is at its tile already, and there is no gap to
        // close. Its neighbours' relayout waits until just before the next
        // paint, the first one to show them move either way: a snapshot of
        // one taken here, between paints, shows black for a frame (PR-81).
        if (presized && this.isAtTile(window, workspaceId, monitorIndex)) this.relayoutBeforeNextPaint();
        else this.requestRelayout({ immediate: true, motion: "quick" });
      }),
    );

    this.unsubscribers.push(
      this.tracker.onRemoved((window) => {
        this.pendingCrossMonitorSwap.delete(window);
        this.draggingWindows.delete(window);
        this.opening.delete(window);
        this.cancelPendingUnmaximize(window);
        this.cancelThumbnailActivation(window);
        this.forgetFromSavedFocusMode(window);
        this.deferredRaise.forget(window);
        this.naturalSizes.delete(window);
        this.floatPlacements.delete(window);
        this.floatOrigins.delete(window);
        this.forgetFloatOriginsContaining(window);
        // Its thumbnail goes; a closed centred window is replaced, or the
        // mode ends, at the relayout below (see focusFrames).
        this.focusMode.forget(window);
        this.stacks.forget(window);
        this.hider.forget(window);
        this.applier.forgetWindow(window);
        this.model.removeWindow(window);
        this.requestRelayout({ motion: "quick" });
      }),
    );

    this.unsubscribers.push(
      this.tracker.onMoved((window) => {
        const title = window.get_title?.() ?? "unknown";
        // Suppress mid-drag monitor-transition events; DragController owns
        // the model mutation and will request a relayout on grab-op-end.
        if (this.draggingWindows.has(window)) {
          this.log.debug("onMoved %s: ignored, dragging", title);
          return;
        }
        // Marked by our own cross-monitor moves (swap, keyboard move, drop).
        // It used to suppress this event outright, which was needed while
        // moves were read one step late. Now the already-home check below
        // recognises our own moves on its own, so the marker is only cleared
        // here. Suppressing on it would let a marker whose move never came
        // (the window was already on that monitor, as after a drag that
        // crossed monitors mid-grab) swallow the window's next genuine move.
        const hadPendingMove = this.pendingCrossMonitorSwap.delete(window);
        // Suppress while locked: DPMS/monitor blanking during a long lock can
        // fire spurious monitor/position events, and this handler destroys
        // kept-maximized state and re-inserts into a different tree -- not
        // safe to run against a state the user cannot see. handleUnlocked()
        // repairs any real drift via handleMonitorsChanged()'s Phase 2 once
        // the session unlocks, via Phase 2's model.contains() drift check,
        // which re-homes the window into its new (workspace, monitor) tree.
        // Deliberate side effect: because this handler (and its
        // clearMaximized() call below) never ran, a window actually moved to
        // another monitor while locked keeps its kept-maximized membership
        // across the drain and stays excluded from frames until focus policy
        // or a manual un-maximize releases it -- arguably preferable to
        // surprise-un-maximizing it the instant the user unlocks.
        if (this.lockGuard.isLocked()) {
          this.log.debug("onMoved %s: deferred, locked", title);
          this.pendingRelayoutWhileLocked = true;
          return;
        }
        // A moved maximized window should re-tile in its new location. Drop its
        // kept-maximized membership so it is no longer excluded from relayout;
        // LayoutApplier.apply then un-maximizes and places it. This is a
        // deliberate exception to the focus-driven "iff" policy below: a
        // window landing on a new workspace/monitor needs to re-tile there
        // regardless of what has focus. Done before the already-home check
        // below, so it also covers a window whose model entry moved before the
        // window did: a hot-plug merge can re-home a kept-maximized window
        // ahead of its notify::main-monitor.
        this.cancelPendingUnmaximize(window);
        this.tracker.clearMaximized(window);
        // Already in the tree for where it now is: nothing moved as far as the
        // layout is concerned. This is the normal case when our own layout
        // moves a window across monitors (a keyboard move, a swap, a drop, a
        // hot-plug merge), since the model is updated before the window
        // moves. Removing and re-inserting would restructure that tree around
        // the focused window for no reason, and re-run a relayout to undo it.
        if (!this.floating.isFloating(window)) {
          const ws = this.workspaceManager.getWorkspaceIdForWindow(window);
          const mon = this.workspaceManager.getMonitorIndexForWindow(window);
          if (this.model.contains(window, ws, mon)) {
            this.log.debug(
              "onMoved %s: already in workspace %d monitor %d%s",
              title, ws, mon, hadPendingMove ? " (our own cross-monitor move)" : "",
            );
            // Still re-apply the layout once it has landed. Mutter constrains
            // a move_resize_frame against the monitor the window is on when
            // asked, i.e. the one it is leaving, so a window moved from a
            // monitor with a top bar arrives short by the bar's height (1048
            // instead of 1064 here). This second pass is on the new monitor and
            // stays there, so it cannot feed back into another move.
            // It changes nothing in the layout, so it leaves the motion to
            // whatever else its pass gathers: a closing window passes here
            // first, then asks for a quick one (PR-80).
            this.requestRelayout({ motion: "either" });
            return;
          }
          if (hadPendingMove) {
            this.log.debug("onMoved %s: pending cross-monitor marker was stale, re-homing", title);
          }
        }
        this.rehome(window);
        this.requestRelayout();
      }),
    );

    this.unsubscribers.push(
      this.tracker.onFocusChanged((newFocus) => {
        // A thumbnail's window got focus: clicked, Alt+Tab, the dock, or the
        // app itself. It becomes the centred window, so nobody types into a
        // window they cannot see. On the relayout's idle, never inside this
        // notify (PR-34).
        if (this.focusMode.promote(newFocus)) this.requestRelayout();
        // Likewise a hidden window of a stack: it is the one shown (PR-39).
        if (this.showInStack(newFocus, "focused")) this.requestRelayout();
        // A screen waiting for focus mode may now have what it needs (PR-23).
        if (this.awaitsFocus(newFocus)) this.requestRelayout();
        this.handleFocusChanged(newFocus);
        this.panel?.refresh();
      }),
    );

    this.unsubscribers.push(
      this.tracker.onMaximized((window) => this.onWindowMaximized(window)),
    );

    this.unsubscribers.push(
      this.tracker.onUntrackedFocus((window) => {
        // A dialog took focus. If its parent (or an ancestor) is a thumbnail,
        // the dialog sits over a window nobody can see: centre the parent,
        // so the user sees what the dialog belongs to (PR-57b).
        const ancestor = this.thumbnailAncestorOf(window);
        if (ancestor && this.focusMode.promote(ancestor)) {
          this.log.debug(
            "focus mode: %s's dialog %s took focus, promoting it",
            ancestor.get_title?.() ?? "unknown", window.get_title?.() ?? "unknown",
          );
          this.requestRelayout();
        }
        // Likewise a dialog of a window hidden in a stack shows that window.
        const hiddenAncestor = this.ancestorWhere(window, (w) => this.stacks.isHidden(w));
        if (hiddenAncestor && this.showInStack(hiddenAncestor, `its dialog ${window.get_title?.() ?? "unknown"} took focus`)) {
          this.requestRelayout();
        }
        this.panel?.refresh();
      }),
    );

    this.unsubscribers.push(
      this.tracker.onMaximizeCleared((window) => {
        // The window un-maximized itself (Super+Down / titlebar), or the
        // maximize policy un-maximized it; re-tile so it lands in the current
        // layout instead of Mutter's stale restored frame. The flags flip
        // before the client has answered, so the relayout must wait for its
        // commit: without that it sent its move into the in-flight configure,
        // and started a size-change animation from the maximized frame on top
        // of the shell's own stretch (PR-43).
        const workArea = this.workspaceManager.getWorkAreaForMonitor(
          this.workspaceManager.getWorkspaceIdForWindow(window),
          this.workspaceManager.getMonitorIndexForWindow(window),
        );
        this.applier.awaitUnmaximizeCommit(window, workArea);
        this.requestRelayout({ motion: this.unmaximizeMotion ?? "deliberate" });
      }),
    );

    this.unsubscribers.push(
      this.tracker.onFullscreenCleared((window) => {
        // Left full screen: Mutter restores the frame the window had before,
        // which is not always its place in the layout now. A thumbnail
        // promoted by going full screen (PR-57b) had its hidden square, and
        // would stay there, visible, until some other relayout. Re-placed as
        // an un-maximize is, waiting for the client's commit first.
        const monitorIndex = this.workspaceManager.getMonitorIndexForWindow(window);
        const g = global.display.get_monitor_geometry?.(monitorIndex);
        if (g) this.applier.awaitUnmaximizeCommit(window, { x: g.x, y: g.y, width: g.width, height: g.height });
        this.requestRelayout();
      }),
    );

    this.unsubscribers.push(
      this.workspaceManager.onActiveWorkspaceChanged(() => {
        this.focusMode.clearSelection("workspace changed");
        this.focusMode.onActiveWorkspaceChanged();
        this.stackStrips.onActiveWorkspaceChanged();
        this.requestRelayout();
      }),
    );

    this.unsubscribers.push(
      this.workspaceManager.onWorkspacesRenumbered(() => this.handleWorkspacesRenumbered()),
    );

    this.unsubscribers.push(
      this.workspaceManager.onMonitorsChanged(() => {
        this.handleMonitorsChanged();
      }),
    );

    if (this.settings) {
      this.unsubscribers.push(
        this.settings.onChanged("blacklist-wm-classes", () => {
          for (const window of this.tracker.getManagedWindows()) {
            if (!this.filter.shouldTile(window)) {
              this.tracker.release(window);
            }
          }
          // And the other way: a window no rule matches any more is managed
          // again, as if it had just opened. Floating windows never stopped
          // being managed, and the filter refuses a dialog while it has a parent.
          for (const window of this.workspaceManager.listAllWindows()) {
            if (this.tracker.isManaged(window) || !this.filter.shouldTile(window)) continue;
            this.tracker.adopt(window, this.tracker.getFocused());
          }
        }),
      );
      this.unsubscribers.push(this.settings.onChanged("gap-inner", () => this.requestRelayout()));
      this.unsubscribers.push(this.settings.onChanged("gap-outer", () => this.requestRelayout()));
      for (const k of ["stack-tab-height", "focus-mode-fraction", "focus-mode-side", "focus-mode-thumbnail-size"]) {
        this.unsubscribers.push(this.settings.onChanged(k, () => this.requestRelayout()));
      }
      for (const k of ["default-layout-mode", "layout-mode-overrides"]) {
        this.unsubscribers.push(this.settings.onChanged(k, () => this.applyConfiguredModes("settings changed", true)));
      }
      this.unsubscribers.push(this.settings.onChanged("show-panel-indicator", () => this.syncPanel()));
      for (const key of ["panel-indicator-box", "panel-indicator-position", "panel-indicator-organizer"]) {
        this.unsubscribers.push(this.settings.onChanged(key, () => {
          if (this.settings) this.panel?.setPlacement(this.settings.panelPlacement);
        }));
      }
    }

    this.lockGuard.start();
    this.unsubscribers.push(
      this.lockGuard.onUnlocked(() => this.handleUnlocked()),
    );
    // The top bar's button is gone while locked, with any pick it had going.
    this.unsubscribers.push(this.lockGuard.onLocked(() => this.syncPanel()));
    this.unsubscribers.push(this.lockGuard.onUnlocked(() => this.syncPanel()));
    // Locking ends focus mode everywhere, so no window is left hidden behind
    // the lock screen. The windows go back to their tiles on unlock, through
    // the relayout the lock deferred.
    this.unsubscribers.push(
      this.lockGuard.onLocked(() => {
        if (this.focusMode.isEmpty()) return;
        this.focusModeBeforeLock = this.focusMode.describe();
        this.focusMode.endAllNow("locked");
        this.pendingRelayoutWhileLocked = true;
      }),
    );

    this.dragController.start();
    this.applier.start();

    // Every screen takes its configured mode (PR-23).
    this.applyConfiguredModes("enabled");
    this.syncPanel();
    this.requestRelayout();
  }

  destroy(): void {
    if (!this.started) {
      return;
    }

    // First, while every actor and tree is still valid: focus mode shows its
    // hidden windows, destroys its clones, and its windows go back to their
    // tiles at once. Left at the centred frame they share, they would all
    // overlap once the extension is off. Not while locked: no geometry is
    // written behind the lock screen, and locking already ended the mode.
    this.focusModeBeforeLock = [];
    this.focusMode.clearSelection("disabled");
    this.selectionGrab.end();
    this.endFocusModeForDisable();
    this.panel?.destroy();
    this.panel = null;
    this.modes.clear();
    this.configuredModes.clear();
    this.pendingConfiguredModes = false;
    this.pendingConfigChanged = false;
    // Nothing may stay hidden once the extension is gone: a stack's members
    // are shown at its tile, on top of each other.
    this.stackStrips.dropAll();
    this.stacks.releaseAll();
    this.hider.releaseAll();

    this.started = false;
    this.log.info("stopping");

    this.dragController.destroy();
    this.keybindings.disable();
    this.lockGuard.destroy();
    this.pendingRelayoutWhileLocked = false;
    this.pendingMonitorsChanged = false;

    if (this.relayoutSourceId !== null) {
      GLib.source_remove(this.relayoutSourceId);
      this.relayoutSourceId = null;
    }
    this.cancelOpeningRelayout();
    this.opening.clear();
    this.pendingMotion = null;
    this.relayoutMissed = false;
    this.missedMotion = null;

    while (this.unsubscribers.length > 0) {
      const unsubscribe = this.unsubscribers.pop();
      if (unsubscribe) {
        unsubscribe();
      }
    }

    this.presize.disable();
    this.tracker.stop();
    this.workspaceManager.destroy();
    this.model.clear();
    this.floating.clear();
    this.naturalSizes.clear();
    this.floatPlacements.clear();
    this.floatOrigins.clear();
    this.pendingCrossMonitorSwap.clear();
    this.draggingWindows.clear();
    for (const sourceId of this.pendingUnmaximize.values()) {
      GLib.source_remove(sourceId);
    }
    this.pendingUnmaximize.clear();
    for (const sourceId of this.pendingThumbnailActivations.values()) {
      GLib.source_remove(sourceId);
    }
    this.pendingThumbnailActivations.clear();
    this.deferredRaise.cancel();
    this.applier.destroy();
  }

  // Records the window's frame as the app asked for it, before the first
  // relayout overwrites it with a tile. This is the closest thing we have to a
  // preferred size: Mutter exposes no size hints to us here, and the frame at
  // first-frame is what the app itself chose.
  //
  // Two cases must not be captured:
  //   - "adopted" windows (already open when we started to manage them) carry
  //     whatever geometry they were left at — often a tile.
  //   - windows that spawn maximized or full screen, whose frame is the whole
  //     work area or monitor. It would be remembered for the app, too (PR-81).
  // Both fall through to the fraction default at float time.
  //
  // A pre-sized window opened at its tile: `own` is the size its app would
  // have picked, known from an earlier window (PR-81).
  private captureNaturalSize(window: MetaWindow, timing: AddedTiming, own: Size | null): void {
    if (timing !== "first-frame") return;
    if (window.maximized_horizontally || window.maximized_vertically || window.is_fullscreen?.()) return;

    const frame = window.get_frame_rect?.() ?? window.get_frame?.();
    if (!frame || frame.width <= 0 || frame.height <= 0) return;

    const { width, height } = own ?? frame;
    this.naturalSizes.set(window, { x: frame.x, y: frame.y, width, height });
    if (!own) this.presize.learn(window, { width, height });
    this.log.debug(
      "float-geometry: captured natural size for %s: %dx%d%s",
      window.get_title?.() ?? "unknown", width, height, own ? " (its app's)" : "",
    );
  }

  toggleFloat(window: MetaWindow): void {
    if (!this.tracker.isManaged(window)) return;
    if (this.blockedByMode(window, "float")) return;

    if (this.floating.isFloating(window)) {
      const saved = this.floating.restore(window);
      const workspaceId = this.workspaceManager.getWorkspaceIdForWindow(window);
      const monitorIndex = this.workspaceManager.getMonitorIndexForWindow(window);
      const workArea = this.workspaceManager.getWorkAreaForMonitor(workspaceId, monitorIndex);
      const strategy = this.registry.getFor(workspaceId, monitorIndex);
      const liveFrame = window.get_frame_rect?.() ?? window.get_frame?.() ?? saved ?? { x: 0, y: 0, width: 0, height: 0 };
      // Re-tile where the window *is*, unless it is still sitting exactly
      // where we centred it on float — that position carries no intent (it is
      // just the middle of the screen), so fall back to the tile it came from
      // and make float/un-float a round trip. A float the user has dragged
      // somewhere re-tiles there instead.
      //
      // A window that was maximized when floated has no usable pre-float tile
      // (its saved frame is the whole work area), so it re-tiles from its
      // live position like a moved one.
      const placed = this.floatPlacements.get(window);
      const untouched = placed !== undefined && isStillAtPlacement(placed, liveFrame);
      const savedIsUsable = saved !== null && !coversMostOfWorkArea(saved, workArea);
      const usePreFloat = untouched && savedIsUsable;
      const floatFrame = usePreFloat && saved ? saved : liveFrame;
      this.floatPlacements.delete(window);
      this.log.debug(
        "float-geometry: un-float %s — placed=%s live=%s saved=%s untouched=%s savedUsable=%s -> %s",
        window.get_title?.() ?? "unknown",
        placed ? rectToString(placed) : "none",
        rectToString(liveFrame),
        saved ? rectToString(saved) : "none",
        String(untouched), String(savedIsUsable),
        usePreFloat ? "pre-float" : "live",
      );
      // An untouched float goes back to the tree position it left, not to the
      // tile its saved rect describes: with the window gone the tree re-flows,
      // so that rect can name a tile nobody occupies any more. Re-splitting the
      // sibling it was parted from restores the original layout exactly, and
      // reaches interior nodes that no frame-based search can (the sibling is
      // often a whole subtree, not a single tile).
      const restored = usePreFloat
        && this.restoreToFloatOrigin(workspaceId, monitorIndex, window);
      this.floatOrigins.delete(window);
      if (!restored) {
        this.insertAtFrame(workspaceId, monitorIndex, window, floatFrame, workArea, strategy);
        this.fitInserted("un-float", workspaceId, monitorIndex, window);
      }
      this.log.info(
        "re-tiled: %s (%s)",
        window.get_title?.() ?? "unknown",
        restored
          ? "restored to its original tree position"
          : `anchored on ${usePreFloat ? "pre-float" : "live"} frame`,
      );
    } else {
      // Save the tile to come back to, not necessarily the window's current
      // frame: a maximized window's frame is the whole work area, whose centre
      // is just the centre of the screen and tells us nothing about where it
      // belongs. Its tile is still in the tree at this point, so read that
      // instead — which is what makes maximize -> float -> un-float a round
      // trip like any other.
      this.floating.save(window, this.tileFrameOf(window) ?? this.readFrame(window));
      this.rememberFloatOrigin(window);
      this.model.removeWindow(window);
      this.log.info("floating: %s", window.get_title?.() ?? "unknown");
      this.placeOnFloat(window);
    }

    this.requestRelayout();
  }

  // Drops any float origin whose recorded subtree contains `window`. A closing
  // window is spliced out of the live tree, but a detached subtree recorded
  // here is not, so without this the record would keep pointing at a leaf for a
  // window that no longer exists — and keep that MetaWindow alive.
  //
  // This is deliberately conservative rather than exact: a window closing two
  // or more levels down collapses an interior split without detaching the
  // recorded sibling itself, so that record would still have been usable, and
  // dropping it sends the un-float down the insertAtFrame fallback instead.
  // Releasing the reference is worth more than the last few exact restores.
  private forgetFloatOriginsContaining(window: MetaWindow): void {
    for (const [floated, origin] of this.floatOrigins) {
      const holds = origin.kind === "split" ? findLeaf(origin.sibling, window) !== null : membersOf(origin.leaf).includes(window);
      if (holds) {
        this.floatOrigins.delete(floated);
      }
    }
  }

  // Records where `window` sits in its tree, to be called while it is still in
  // one. A sole window has no sibling to anchor to and records nothing, which
  // is correct: removing it empties the tree, and re-inserting it is the empty
  // case insertAtFrame already handles.
  private rememberFloatOrigin(window: MetaWindow): void {
    const workspaceId = this.workspaceManager.getWorkspaceIdForWindow(window);
    const monitorIndex = this.workspaceManager.getMonitorIndexForWindow(window);
    const tree = this.model.treeFor(workspaceId, monitorIndex);
    const leaf = tree ? findLeaf(tree, window) : null;
    if (leaf?.stack) {
      this.floatOrigins.set(window, {
        kind: "stack", leaf, index: leaf.stack.indexOf(window), shown: leaf.window === window,
      });
      return;
    }
    const parent = leaf?.parent;
    if (!leaf || !parent) return;
    this.floatOrigins.set(window, {
      kind: "split",
      sibling: parent.first === leaf ? parent.second : parent.first,
      axis: parent.axis,
      ratio: parent.ratio,
      // The window was `first`, so it has to become `first` again.
      place: parent.first === leaf ? "before" : "after",
    });
  }

  // Puts `window` back where rememberFloatOrigin saw it. Returns false when
  // there is nothing to go back to — no record, or the sibling has since left
  // the tree (it closed, or the window is un-floating onto another monitor).
  // Testing reachability in the destination tree covers all of those at once;
  // the caller then falls back to placing it by geometry.
  private restoreToFloatOrigin(
    workspaceId: number,
    monitorIndex: number,
    window: MetaWindow,
  ): boolean {
    const origin = this.floatOrigins.get(window);
    if (!origin) return false;
    const tree = this.model.treeFor(workspaceId, monitorIndex);
    if (origin.kind === "stack") {
      if (!tree || !containsNode(tree, origin.leaf)) return false;
      this.log.debug(
        "float-geometry: restore %s into its stack at %d (%s)",
        window.get_title?.() ?? "unknown", origin.index, origin.shown ? "shown" : "hidden",
      );
      restackAt(origin.leaf, window, origin.index, origin.shown);
      return true;
    }
    if (!tree || !containsNode(tree, origin.sibling)) return false;
    this.log.debug(
      "float-geometry: restore %s beside its original sibling -> split %s/%s at %s",
      window.get_title?.() ?? "unknown", origin.axis, origin.place, origin.ratio.toFixed(2),
    );
    // insertNextTo returns a new root when the sibling *was* the root, so the
    // result has to go back through setTree rather than being discarded.
    this.model.setTree(
      workspaceId,
      monitorIndex,
      insertNextTo(tree, origin.sibling, makeLeaf(window), origin.axis, origin.ratio, origin.place),
    );
    return true;
  }

  // The tile the layout currently gives `window`, or null when it is not in a
  // tree. Gaps are not applied: this is used as a position, not as geometry.
  private tileFrameOf(window: MetaWindow): WorkAreaRect | null {
    const workspaceId = this.workspaceManager.getWorkspaceIdForWindow(window);
    const monitorIndex = this.workspaceManager.getMonitorIndexForWindow(window);
    const tree = this.model.treeFor(workspaceId, monitorIndex);
    if (!tree) return null;
    const workArea = this.workspaceManager.getWorkAreaForMonitor(workspaceId, monitorIndex);
    const frame = flattenToFrames(tree, workArea).find((f) => f.window === window);
    return frame ? { x: frame.x, y: frame.y, width: frame.width, height: frame.height } : null;
  }

  // Copies field by field: Mutter hands back an Mtk.Rectangle whose fields are
  // prototype getters, so anything that later spreads it gets an empty object.
  // That has already caused two silent bugs on this branch.
  private readFrame(window: MetaWindow): WorkAreaRect {
    const rect = window.get_frame_rect?.() ?? window.get_frame?.();
    if (!rect) return { x: 0, y: 0, width: 0, height: 0 };
    return { x: rect.x, y: rect.y, width: rect.width, height: rect.height };
  }

  // Inserts `window` into the (workspace, monitor) tree at the position
  // `frame` describes, splitting the tile that frame sits over on the side it
  // sits on.
  //
  // model.insertWindow() cannot do this: it only takes an *anchor window* and
  // lets the strategy pick the side, so an un-float always landed on whatever
  // half dwindle happened to hand out — a window dragged to the top-right
  // corner re-tiled into the bottom-right one. This mirrors DragController's
  // "split-insert" drop, which already resolves the same question from a
  // pointer position.
  private insertAtFrame(
    workspaceId: number,
    monitorIndex: number,
    window: MetaWindow,
    frame: WorkAreaRect,
    workArea: WorkAreaRect,
    strategy: ReturnType<StrategyRegistry["getFor"]>,
  ): void {
    const tree = this.model.treeFor(workspaceId, monitorIndex);
    const nearest = tree ? findNearestFrame(tree, frame, workArea) : null;
    const targetLeaf = tree && nearest ? findLeaf(tree, nearest.window) : null;
    if (!tree || !nearest || !targetLeaf) {
      // Empty monitor, or the tile vanished under us: let the strategy place it.
      const anchor = tree ? findNearestWindow(tree, frame, workArea) : null;
      this.model.insertWindow(workspaceId, monitorIndex, window, anchor, strategy, workArea);
      return;
    }

    const { axis, place } = chooseSideOfTile(frame, nearest);
    this.log.debug(
      "insert %s at %s — nearest tile %s (%s) -> split %s/%s",
      window.get_title?.() ?? "unknown", rectToString(frame),
      rectToString(nearest), nearest.window.get_title?.() ?? "unknown",
      axis, place,
    );
    this.model.setTree(
      workspaceId,
      monitorIndex,
      insertNextTo(tree, targetLeaf, makeLeaf(window), axis, 0.5, place),
    );
  }

  // Centres a just-floated window on its own monitor and gives it a sensible
  // size: the size the app spawned at when we captured one, otherwise a
  // fraction of the work area. Without this a float keeps its tile geometry,
  // which almost always needs a manual move and resize straight afterwards.
  //
  // Gaps are deliberately not applied: they are a tiling concern, and a
  // centred window has no neighbours to be spaced from.
  private placeOnFloat(
    window: MetaWindow,
    options?: { rememberPlacement?: boolean },
  ): void {
    // The window is leaving the layout, so it must also leave the maximize
    // policy's state — otherwise it stays in the kept set and a later focus
    // change tries to un-maximize a window the policy no longer governs.
    // Above the kill switch, not below it: the window leaves the layout either
    // way, and float-center-enabled only decides whether we re-place it.
    this.cancelPendingUnmaximize(window);
    this.tracker.clearMaximized(window);

    if (this.settings?.floatCenterEnabled === false) return;

    const workspaceId = this.workspaceManager.getWorkspaceIdForWindow(window);
    const monitorIndex = this.workspaceManager.getMonitorIndexForWindow(window);
    const workArea = this.workspaceManager.getWorkAreaForMonitor(workspaceId, monitorIndex);
    const { rect, source } = computeFloatFrame({
      workArea,
      natural: this.naturalSizes.get(window) ?? null,
      fraction: this.settings?.floatDefaultFraction ?? DEFAULT_FLOAT_FRACTION,
    });

    this.log.debug(
      "float-geometry: %s -> %dx%d+%d+%d (%s)",
      window.get_title?.() ?? "unknown", rect.width, rect.height, rect.x, rect.y, source,
    );

    // Remembering the placement is what lets un-float tell "still where we put
    // it" (anchor on the pre-float tile) from "the user moved it" (anchor
    // where it sits). A window that floated from birth has no pre-float tile,
    // so it must always take the second branch.
    if (options?.rememberPlacement !== false) {
      this.floatPlacements.set(window, rect);
    }
    this.applier.placeFloating({ window, ...rect });
  }

  // Maximize is tied to window identity, not workspace or monitor. Any number
  // of windows may be kept maximized concurrently (one per (workspace,
  // monitor) in practice). A kept window un-maximizes if and only if focus
  // moves to a *different* window on its own workspace AND monitor. A
  // workspace switch, a switch to another monitor of the same workspace, and
  // a round-trip refocusing the same window (newFocus === km) all keep it
  // maximized.
  //
  // Resolution here is deliberately strict (no active-workspace / monitor-0
  // fallback): if either window's workspace or monitor can't be determined,
  // the window is kept maximized rather than risk an indeterminate read
  // comparing equal to the (almost always active) workspace/monitor of
  // newFocus and wrongly un-maximizing it. WorkspaceManager's getters fall
  // back for other callers that need a best-effort answer; this policy can't
  // afford to fail open.
  private handleFocusChanged(newFocus: MetaWindow): void {
    this.reconcileMaximizePolicy(newFocus);
  }

  // Evaluates the policy above against `newFocus` and schedules an
  // un-maximize for every kept window it no longer holds for.
  //
  // This is a state predicate, not an event handler: it can become true
  // without any focus change — the focused window can be *moved* onto a kept
  // window's monitor (keyboard move, drag, cross-monitor swap), or a monitor
  // hot-plug can merge the two onto one monitor. That is why performRelayout
  // re-runs it rather than relying on the focus signal alone.
  private reconcileMaximizePolicy(newFocus: MetaWindow | null): void {
    const kept = this.tracker.getKeptMaximized();
    if (kept.size === 0 || !newFocus) return;

    for (const km of [...kept]) {
      if (this.shouldUnmaximize(km, newFocus)) {
        this.scheduleUnmaximize(km, this.opening.has(newFocus) ? "quick" : "deliberate");
      }
    }
  }

  // The policy predicate for a single kept window, factored out so the
  // deferred un-maximize can re-check it at fire time (focus may have moved
  // back, or the window may have moved, in the intervening turn).
  private shouldUnmaximize(km: MetaWindow, newFocus: MetaWindow): boolean {
    if (km === newFocus) return false;
    if (this.floating.isFloating(km)) return false;
    if (this.isDescendantOf(newFocus, km)) {
      this.log.debug(
        "maximize-policy: kept %s — focus on its own child %s",
        km.get_title?.() ?? "unknown", newFocus.get_title?.() ?? "unknown",
      );
      return false;
    }

    const kmWorkspace = this.workspaceManager.getWorkspaceIdForWindowStrict(km);
    const kmMonitor = this.workspaceManager.getMonitorIndexForWindowStrict(km);
    const newFocusWorkspace = this.workspaceManager.getWorkspaceIdForWindowStrict(newFocus);
    const newFocusMonitor = this.workspaceManager.getMonitorIndexForWindowStrict(newFocus);

    if (kmWorkspace === null || newFocusWorkspace === null || kmMonitor === null || newFocusMonitor === null) {
      this.log.debug(
        "maximize-policy: kept %s — indeterminate workspace/monitor",
        km.get_title?.() ?? "unknown",
      );
      return false;
    }
    if (kmWorkspace !== newFocusWorkspace) {
      this.log.debug(
        "maximize-policy: kept %s (ws=%d mon=%d) — focus on ws=%d mon=%d (workspace mismatch)",
        km.get_title?.() ?? "unknown", kmWorkspace, kmMonitor, newFocusWorkspace, newFocusMonitor,
      );
      return false;
    }
    if (kmMonitor !== newFocusMonitor) {
      this.log.debug(
        "maximize-policy: kept %s — monitor mismatch (mon=%d vs mon=%d)",
        km.get_title?.() ?? "unknown", kmMonitor, newFocusMonitor,
      );
      return false;
    }
    // With tiling off nothing needs the room: a maximized window stays so.
    if (this.isNoTiling(kmWorkspace, kmMonitor)) {
      this.log.debug("maximize-policy: kept %s — tiling off", km.get_title?.() ?? "unknown");
      return false;
    }
    // In focus mode, focus moving to another window is a promotion, by
    // design: the maximized window becomes a thumbnail, still maximized.
    if (this.focusMode.isActive(kmWorkspace, kmMonitor)) {
      this.log.debug("maximize-policy: kept %s — focus mode", km.get_title?.() ?? "unknown");
      return false;
    }
    return true;
  }

  // The nearest window up `window`'s transient chain that is a focus-mode
  // thumbnail, cycle-safe like isDescendantOf.
  private thumbnailAncestorOf(window: MetaWindow): MetaWindow | null {
    return this.ancestorWhere(window, (w) => this.focusMode.isThumbnail(w));
  }

  // The nearest window up `window`'s transient-for chain for which `test`
  // holds.
  private ancestorWhere(window: MetaWindow, test: (w: MetaWindow) => boolean): MetaWindow | null {
    const seen = new Set<MetaWindow>([window]);
    let current = window.get_transient_for?.() ?? null;
    for (let depth = 0; current && depth < 8; depth++) {
      if (test(current)) return current;
      if (seen.has(current)) return null;
      seen.add(current);
      current = current.get_transient_for?.() ?? null;
    }
    return null;
  }

  // Whether `window` is transient for `ancestor`, directly or through a chain
  // of dialogs (a picker opened from a preferences dialog). Attached dialogs
  // are transient for their parent too, so they are covered.
  //
  // A backstop, not the PR-45 fix: dialogs normally never reach the maximize
  // policy at all, because WindowTracker only reports focus on windows past
  // first-frame and WindowFilter rejects dialogs there. This catches a window
  // that was accepted as a toplevel and only declared its parent afterwards.
  // The walk is bounded, and tracks what it has visited, so a cycle in
  // client-supplied parentage cannot hang the shell.
  private isDescendantOf(window: MetaWindow, ancestor: MetaWindow): boolean {
    const seen = new Set<MetaWindow>([window]);
    let current = window.get_transient_for?.() ?? null;
    for (let depth = 0; current && depth < 8; depth++) {
      if (current === ancestor) return true;
      if (seen.has(current)) return false;
      seen.add(current);
      current = current.get_transient_for?.() ?? null;
    }
    return false;
  }

  // Un-maximizes a kept window on its own main-loop turn, never from inside
  // the relayout pass (PR-42), and leaves it in the kept set until Mutter's
  // falling-edge notify arrives. WindowTracker then emits maximize-cleared and
  // the Coordinator re-tiles from there, the same path a manual un-maximize
  // takes.
  //
  // The un-maximize itself goes through LayoutApplier.unmaximizeForRetile,
  // which animates the whole change as one transition from full screen to the
  // tile, in place of the shell's stretch toward the restored frame (PR-43).
  // That relayout does put the window back in the frames on the very next
  // pass, since maximized_* flips synchronously on unmaximize() (PR-33), and
  // it runs before the client has committed. The settle that
  // unmaximizeForRetile opens is what makes that safe: the relayout only
  // retargets it, and the move waits for the commit.
  //
  // Deferring to an idle also sidesteps the re-entrancy hazard the old code
  // documented: on the focus path this runs inside the notify::focus-window
  // emission, where mutating window state synchronously can re-enter Mutter.
  //
  // `motion` is how the window moves: quickly when it makes room for one
  // that has just opened (PR-80).
  private scheduleUnmaximize(km: MetaWindow, motion: MotionKind): void {
    if (this.pendingUnmaximize.has(km)) return;

    const sourceId = GLib.idle_add(GLib.PRIORITY_DEFAULT, () => {
      this.pendingUnmaximize.delete(km);
      if (!this.started) return GLib.SOURCE_REMOVE;
      // This idle was armed before the session locked and is not routed
      // through performRelayout()'s gate — re-check here so an unmaximize()
      // never fires against a screen the user cannot see. We don't re-arm
      // this idle directly; setting the pending flag routes through
      // handleUnlocked() -> handleMonitorsChanged() -> performRelayout() on
      // unlock, and reconcileMaximizePolicy() re-evaluates the predicate and
      // calls scheduleUnmaximize() again from there if focus is still
      // elsewhere — the same choke point that arms it in the first place.
      if (this.lockGuard.isLocked()) {
        this.pendingRelayoutWhileLocked = true;
        return GLib.SOURCE_REMOVE;
      }
      // The window may have been closed, released, or re-focused during the
      // turn we waited — re-check before touching it.
      if (!this.tracker.isManaged(km) || !this.tracker.isKeptMaximized(km)) {
        return GLib.SOURCE_REMOVE;
      }
      const focused = this.tracker.getFocused();
      if (!focused || !this.shouldUnmaximize(km, focused)) {
        return GLib.SOURCE_REMOVE;
      }
      // Already un-maximized by some other path while we waited: drop the
      // membership ourselves, since no falling edge is coming.
      if (!this.isMaximizedNonFloating(km)) {
        this.tracker.clearMaximized(km);
        this.requestRelayout({ motion });
        return GLib.SOURCE_REMOVE;
      }

      this.log.debug(
        "maximize-policy: un-maximizing %s — focus moved to %s",
        km.get_title?.() ?? "unknown", focused.get_title?.() ?? "unknown",
      );
      // Mutter's falling-edge notify clears the kept membership and emits
      // maximize-cleared, which requests the re-tile. Nothing to do here.
      this.unmaximizeMotion = motion;
      try {
        withMotion(motion, () => this.applier.unmaximizeForRetile(km, "policy"));
      } finally {
        this.unmaximizeMotion = null;
      }
      return GLib.SOURCE_REMOVE;
    });

    this.pendingUnmaximize.set(km, sourceId);
  }

  private cancelPendingUnmaximize(window: MetaWindow): void {
    const sourceId = this.pendingUnmaximize.get(window);
    if (sourceId !== undefined) {
      GLib.source_remove(sourceId);
      this.pendingUnmaximize.delete(window);
    }
  }

  private isMaximizedNonFloating(window: MetaWindow): boolean {
    return (
      Boolean(window.maximized_horizontally || window.maximized_vertically) &&
      !this.floating.isFloating(window)
    );
  }

  private focusInDirection(direction: Direction): void {
    const focused = this.tracker.getFocusedManaged();
    if (!focused) return;
    if (this.startSelection(focused, direction)) return;
    if (this.blockedByFocusMode(focused, "focus")) return;
    const workspaceId = this.workspaceManager.getWorkspaceIdForWindow(focused);
    const monitorCount = this.workspaceManager.getMonitorCount();

    const monitorIndex = this.workspaceManager.getMonitorIndexForWindow(focused);
    const frames: WindowFrame[] = [];
    for (let m = 0; m < monitorCount; m += 1) {
      const tree = this.model.treeFor(workspaceId, m);
      if (!tree) continue;
      // With tiling off, the windows are where they are drawn, not on tiles:
      // focus moves among those of the focused window's own monitor.
      if (m === monitorIndex && this.isNoTiling(workspaceId, m)) {
        frames.push(...extractWindows(tree).map((window) => ({ window, ...this.readFrame(window) })));
      } else if (!this.isSuspended(workspaceId, m)) {
        frames.push(...flattenToFrames(tree, this.workspaceManager.getWorkAreaForMonitor(workspaceId, m)));
      }
    }

    const target = findWindowInDirection(frames, focused, direction);
    if (!target) return;

    // Focus alone does not restack, so a floating or self-raising window
    // covering the target would leave the newly focused window buried.
    //
    // When this focus change is about to un-maximize a kept window, the raise
    // waits for that window's stretch animation to end; raised at once, the
    // target would sit on top while the stretch played underneath it. Focus
    // itself still moves now. Any other directional focus raises at once.
    const unmaximizing = [...this.tracker.getKeptMaximized()].find(
      (km) => this.isMaximizedNonFloating(km) && this.shouldUnmaximize(km, target),
    );
    if (unmaximizing) {
      this.deferredRaise.schedule(
        target,
        unmaximizing,
        (t) => this.tracker.isManaged(t) && global.display.focus_window === t,
        (w) => this.applier.isAnimating(w),
      );
    } else {
      this.deferredRaise.cancel();
      target.raise?.();
    }
    target.focus(global.get_current_time());
  }

  private swapInDirection(direction: Direction): void {
    const focused = this.tracker.getFocusedManaged();
    if (!focused) return;
    if (this.blockedByMode(focused, "swap")) return;
    const workspaceId = this.workspaceManager.getWorkspaceIdForWindow(focused);
    const monitorCount = this.workspaceManager.getMonitorCount();

    const frames: WindowFrame[] = [];
    for (let m = 0; m < monitorCount; m += 1) {
      const tree = this.model.treeFor(workspaceId, m);
      // A monitor in focus mode, or with tiling off, has no tiles to go to.
      if (!tree || this.isSuspended(workspaceId, m)) continue;
      const workArea = this.workspaceManager.getWorkAreaForMonitor(workspaceId, m);
      frames.push(...flattenToFrames(tree, workArea));
    }

    const target = findWindowInDirection(frames, focused, direction);
    if (!target) return;
    if (!this.trySwap(`swap ${direction}`, workspaceId, focused, target)) return;

    // If the swap crosses monitors, each window will emit an onMoved event
    // (via the monitor-transition path in WindowTracker) after LayoutApplier
    // moves it. The trees are already swapped, so onMoved finds each window in
    // the tree for its new monitor and leaves the swap alone; the mark only
    // labels that event as ours in the log.
    const focusedMon = this.workspaceManager.getMonitorIndexForWindow(focused);
    const targetMon = this.workspaceManager.getMonitorIndexForWindow(target);
    if (focusedMon !== targetMon) {
      this.pendingCrossMonitorSwap.add(focused);
      this.pendingCrossMonitorSwap.add(target);
    }

    this.requestRelayout();
  }

  // Makes `window` the one its stack shows, if it is hidden in one (PR-39):
  // focus reached it (Alt+Tab, the dock, a click on its thumbnail, the app
  // itself), so nobody types into a window they cannot see. On a key in
  // focus mode it is also the centred window. The caller requests the
  // relayout that shows it. Returns whether anything changed.
  private showInStack(window: MetaWindow, why: string): boolean {
    const leaf = this.model.leafOf(window);
    if (!leaf || !showMember(leaf, window)) return false;
    this.log.debug("stack: shows %s (%s)", window.get_title?.() ?? "unknown", why);
    const workspaceId = this.workspaceManager.getWorkspaceIdForWindow(window);
    const monitorIndex = this.workspaceManager.getMonitorIndexForWindow(window);
    if (this.focusMode.isActive(workspaceId, monitorIndex)) this.focusMode.setCentred(workspaceId, monitorIndex, window);
    return true;
  }

  // Puts the focused window in a stack with the tiled window in `direction`
  // (PR-39): it leaves its own tile (or stack) and joins that one's, shown
  // there. Nothing happens at a boundary.
  private stackInDirection(direction: Direction): void {
    const focused = this.tracker.getFocusedManaged();
    if (!focused) return;
    if (this.blockedByMode(focused, "stack")) return;
    if (this.floating.isFloating(focused)) return;
    const workspaceId = this.workspaceManager.getWorkspaceIdForWindow(focused);
    const monitorCount = this.workspaceManager.getMonitorCount();
    const frames: WindowFrame[] = [];
    for (let m = 0; m < monitorCount; m += 1) {
      const tree = this.model.treeFor(workspaceId, m);
      // A monitor in focus mode, or with tiling off, has no tiles to go to.
      if (!tree || this.isSuspended(workspaceId, m)) continue;
      frames.push(...flattenToFrames(tree, this.workspaceManager.getWorkAreaForMonitor(workspaceId, m)));
    }
    const target = findWindowInDirection(frames, focused, direction);
    if (!target) return;
    this.stackOnto(focused, target, `stack ${direction}`);
  }

  // Puts `window` in a stack with `target`, a tiled window: it leaves its
  // own tile and joins `target`'s, shown there. Returns whether it did.
  private stackOnto(window: MetaWindow, target: MetaWindow, what: string): boolean {
    const workspaceId = this.workspaceManager.getWorkspaceIdForWindow(target);
    const targetMon = this.workspaceManager.getMonitorIndexForWindow(target);
    const targetTree = this.model.treeFor(workspaceId, targetMon);
    // Resolved before the removal, which leaves the target's leaf in place.
    const targetLeaf = targetTree ? findLeaf(targetTree, target) : null;
    if (!targetLeaf || targetLeaf === (targetTree && findLeaf(targetTree, window))) return false;

    // Where the window comes from, to put it back if it does not fit: a
    // floating window is in no tree.
    let sourceMon: number | null = null;
    let sourceLeaf: LeafNode | null = null;
    for (let m = 0; m < this.workspaceManager.getMonitorCount() && !sourceLeaf; m += 1) {
      const tree = this.model.treeFor(workspaceId, m);
      sourceLeaf = tree ? findLeaf(tree, window) : null;
      if (sourceLeaf) sourceMon = m;
    }
    const oldParent = sourceLeaf?.parent ?? null;
    const oldStack = sourceLeaf?.stack ? { members: [...sourceLeaf.stack], shown: sourceLeaf.window } : null;
    const oldTarget = { stack: targetLeaf.stack ? [...targetLeaf.stack] : undefined, shown: targetLeaf.window };

    // Joining a stack shrinks the tile twice over: the window takes the
    // target's tile, and the bar takes its height off both. Measured and
    // refit as any move is (PR-55), and refused when nothing fits.
    const monitors = [...new Set(sourceMon === null ? [targetMon] : [sourceMon, targetMon])];
    const env = this.fitEnv();
    const trees = (): FitTree[] =>
      monitors.flatMap((m) => {
        const root = this.model.treeFor(workspaceId, m);
        return root ? [{ root, workArea: this.workspaceManager.getWorkAreaForMonitor(workspaceId, m) }] : [];
      });
    const before = measureOverflow(trees(), env);

    this.model.removeWindow(window);
    stackInto(targetLeaf, window);

    const after = trees();
    const splits = ancestorSplits(targetLeaf);
    const carried = splits.map((split) => split.ratio);
    if (!refit(after.map((t) => ({ ...t, splits })), env, before)) {
      const names = worsened(before, measureOverflow(after, env)).map((w) => w.get_title?.() ?? "?");
      targetLeaf.window = oldTarget.shown;
      if (oldTarget.stack) targetLeaf.stack = oldTarget.stack;
      else delete targetLeaf.stack;
      if (sourceMon !== null && sourceLeaf) {
        if (oldStack) {
          sourceLeaf.stack = oldStack.members;
          sourceLeaf.window = oldStack.shown;
        } else {
          this.model.setTree(workspaceId, sourceMon, oldParent ? reattach(sourceLeaf, oldParent) : sourceLeaf);
        }
      }
      this.log.debug(
        "refused %s: no room for %s in %s's stack (would overflow: %s)",
        what, window.get_title?.() ?? "unknown", target.get_title?.() ?? "unknown", names.join(", "),
      );
      return false;
    }
    splits.forEach((split, i) => {
      if (split.ratio !== carried[i]) {
        this.log.debug("%s: %s split ratio %s -> %s to fit minimum sizes",
          what, split.axis, carried[i].toFixed(3), split.ratio.toFixed(3));
      }
    });
    if (this.workspaceManager.getMonitorIndexForWindow(window) !== targetMon) this.pendingCrossMonitorSwap.add(window);
    this.log.info(
      "%s: %s joins %s's stack (%d windows)",
      what, window.get_title?.() ?? "unknown", target.get_title?.() ?? "unknown", membersOf(targetLeaf).length,
    );
    this.requestRelayout();
    return true;
  }

  // Shows the window `steps` places along the focused window's stack, and
  // focuses it (PR-39). Nothing happens outside a stack.
  private cycleFocusedStack(steps: number): void {
    const focused = this.tracker.getFocusedManaged();
    if (!focused || this.isOnNoTilingKey(focused)) return;
    const workspaceId = this.workspaceManager.getWorkspaceIdForWindow(focused);
    const monitorIndex = this.workspaceManager.getMonitorIndexForWindow(focused);
    const tree = this.model.treeFor(workspaceId, monitorIndex);
    const leaf = tree ? findLeaf(tree, focused) : null;
    if (!leaf?.stack) return;
    const next = cycleStack(leaf, steps);
    if (!next || next === focused) return;
    this.log.debug("stack: %s -> %s", focused.get_title?.() ?? "unknown", next.get_title?.() ?? "unknown");
    // In focus mode the stack's window is the centred one, so the new one
    // takes its place there before the relayout: left to the relayout, the
    // old one, no longer shown, would hand the centre to another window
    // until the focus below brought it back.
    if (this.focusMode.isActive(workspaceId, monitorIndex) && this.focusMode.centredFor(workspaceId, monitorIndex) === focused) {
      this.focusMode.setCentred(workspaceId, monitorIndex, next);
    }
    // Shown at once, before it takes focus, so focus never sits on a hidden
    // window.
    this.requestRelayout({ immediate: true });
    next.focus(global.get_current_time());
  }

  // Takes the focused window out of its stack, into a tile of its own beside
  // the stack's in `direction` (PR-39). Refused, as any move is, when the
  // windows would not fit (tryInsertNextTo).
  private moveOutOfStack(window: MetaWindow, workspaceId: number, monitorIndex: number, direction: Direction): void {
    const tree = this.model.treeFor(workspaceId, monitorIndex);
    const leaf = tree ? findLeaf(tree, window) : null;
    // Any other member names the stack's tile, which stays.
    const other = leaf ? membersOf(leaf).find((w) => w !== window) : undefined;
    if (!other) return;
    const place = direction === "left" || direction === "up" ? "before" : "after";
    if (!this.tryInsertNextTo(`unstack ${direction}`, workspaceId, window, monitorIndex, other, directionAxis(direction), place)) {
      return;
    }
    this.requestRelayout();
  }

  private moveInDirection(direction: Direction): void {
    const focused = this.tracker.getFocusedManaged();
    if (!focused) return;
    if (this.blockedByMode(focused, "move")) return;
    if (this.floating.isFloating(focused)) return;

    const workspaceId = this.workspaceManager.getWorkspaceIdForWindow(focused);
    const sourceMon = this.workspaceManager.getMonitorIndexForWindow(focused);
    const monitorCount = this.workspaceManager.getMonitorCount();

    const frames: WindowFrame[] = [];
    for (let m = 0; m < monitorCount; m += 1) {
      const tree = this.model.treeFor(workspaceId, m);
      // A monitor in focus mode, or with tiling off, has no tiles to go to.
      if (!tree || this.isSuspended(workspaceId, m)) continue;
      const workArea = this.workspaceManager.getWorkAreaForMonitor(workspaceId, m);
      frames.push(...flattenToFrames(tree, workArea));
    }

    const sourceTree = this.model.treeFor(workspaceId, sourceMon);
    const focusedLeaf = sourceTree ? findLeaf(sourceTree, focused) : null;
    // A window of a stack moves out of it, beside its tile (PR-39).
    if (focusedLeaf?.stack) {
      this.moveOutOfStack(focused, workspaceId, sourceMon, direction);
      return;
    }
    const target = findWindowInDirection(frames, focused, direction);

    // Boundary: no neighbor. First, try moving to an adjacent empty monitor
    // in the requested direction; otherwise rotate parent split (sibling case).
    if (!target) {
      const srcTile = frames.find((f) => f.window === focused);
      const emptyMon = srcTile
        ? this.findEmptyMonitorInDirection(workspaceId, sourceMon, srcTile, direction)
        : null;
      if (emptyMon !== null) {
        this.model.removeWindow(focused);
        this.model.setTree(workspaceId, emptyMon, makeLeaf(focused));
        if (emptyMon !== sourceMon) {
          this.pendingCrossMonitorSwap.add(focused);
        }
        this.requestRelayout();
        return;
      }
      if (!focusedLeaf || !focusedLeaf.parent) return;
      const parent = focusedLeaf.parent;
      const wantedAxis = directionAxis(direction);
      const wantsFirst = direction === "left" || direction === "up";
      const sibling = parent.first === focusedLeaf ? parent.second : parent.first;
      const alreadyOnTargetSide = wantsFirst ? parent.first === focusedLeaf : parent.second === focusedLeaf;
      if (parent.axis === wantedAxis && alreadyOnTargetSide) return;
      const was = { axis: parent.axis, ratio: parent.ratio, first: parent.first, second: parent.second };
      const rotated = this.tryLayoutChange(
        `move ${direction}`,
        workspaceId,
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
      if (rotated) this.requestRelayout();
      return;
    }

    // Focused and target are the two leaves of a split along the move's
    // axis: they trade places and each keeps its size (PR-56). The split's
    // children are exchanged and its ratio mirrored, so the 70% window of a
    // 70/30 pair becomes the other side's 70%. That is what tells move apart
    // from swap (Super+Shift), which trades the windows and keeps the tiles.
    // Removing focused and re-inserting it next to target would instead land
    // it where it was. A sibling that is a subtree is not this case: target
    // is then a leaf inside it, with another parent, and focused joins that
    // group through the insertion path below.
    //
    // Tiles keep their size to the pixel, but what the window is drawn at
    // need not: applyGaps insets an edge flush with the work area by
    // gap-outer and an interior edge by half of gap-inner. When exactly one
    // side of the split touches the work area's edge on this axis (a nested
    // pair, X | A | B), each window's drawn size changes by
    // gap-outer - ceil(gap-inner / 2), 4px with the default gaps; in a root
    // pair only an odd gap-inner's extra pixel remains. So the exchange still
    // goes through PR-55's check, which moves the split, or refuses the move,
    // for a window that the narrower inset would push past its minimum.
    const targetLeafSrc = sourceTree ? findLeaf(sourceTree, target) : null;
    if (
      sourceTree && focusedLeaf && targetLeafSrc &&
      focusedLeaf.parent && focusedLeaf.parent === targetLeafSrc.parent &&
      focusedLeaf.parent.axis === directionAxis(direction)
    ) {
      const parent = focusedLeaf.parent;
      const workArea = this.workspaceManager.getWorkAreaForMonitor(workspaceId, sourceMon);
      const rect = splitNodeRect(sourceTree, parent, workArea);
      const span = rect ? (parent.axis === "vertical" ? rect.width : rect.height) : undefined;
      const was = { ratio: parent.ratio, first: parent.first, second: parent.second };
      const moved = this.tryLayoutChange(
        `move ${direction}`,
        workspaceId,
        [sourceMon],
        () => {
          exchangeChildren(parent, span);
          return [parent, ...ancestorSplits(parent)];
        },
        () => Object.assign(parent, was),
      );
      if (moved) this.requestRelayout();
      return;
    }

    const srcFrame = frames.find((f) => f.window === focused);
    const tgtFrame = frames.find((f) => f.window === target);
    if (!srcFrame || !tgtFrame) return;

    const targetMon = this.workspaceManager.getMonitorIndexForWindow(target);
    // Across monitors, each frame's edges are judged against its own work
    // area (PR-61): the monitors' top bars, resolutions and offsets differ.
    const srcArea = this.workspaceManager.getWorkAreaForMonitor(workspaceId, sourceMon);
    const tgtArea = this.workspaceManager.getWorkAreaForMonitor(workspaceId, targetMon);
    const crossMonitor = sourceMon !== targetMon;
    const { axis, place } = crossMonitor
      ? chooseInsertion(direction, srcFrame, tgtFrame, srcArea, tgtArea)
      : chooseInsertion(direction, srcFrame, tgtFrame);
    this.log.debug(
      "move %s %s: insert next to %s, %s (monitor %d) -> %s (monitor %d)%s: %s split, %s",
      direction, focused.get_title?.() ?? "unknown", target.get_title?.() ?? "unknown",
      rectToString(srcFrame), sourceMon, rectToString(tgtFrame), targetMon,
      crossMonitor ? `, relative to work areas ${rectToString(srcArea)} / ${rectToString(tgtArea)}` : "",
      axis, place,
    );

    // Refused, with nothing changed, when the window would not fit beside
    // the target on the side the move chose (PR-35).
    if (!this.tryInsertNextTo(`move ${direction}`, workspaceId, focused, targetMon, target, axis, place)) return;

    if (sourceMon !== targetMon) {
      this.pendingCrossMonitorSwap.add(focused);
    }

    this.requestRelayout();
  }

  // Returns the nearest empty monitor that the source tile actually shares a
  // border with in the requested direction, or null. Two conditions must
  // hold: (1) the source tile's outward edge sits flush against the source
  // monitor's edge in `direction` (so the tile is on the edge of its
  // monitor); (2) the candidate monitor lies on that side and its
  // perpendicular range overlaps the source tile's. Without (1) we'd let an
  // interior tile (e.g. top-left of a 2×2 grid) escape to a side monitor by
  // moving up — there is no shared border between them.
  private findEmptyMonitorInDirection(
    workspaceId: number,
    srcMon: number,
    srcTile: { x: number; y: number; width: number; height: number },
    direction: Direction,
  ): number | null {
    const srcArea = this.workspaceManager.getWorkAreaForMonitor(workspaceId, srcMon);
    const TOL = 4;

    const flush = ((): boolean => {
      switch (direction) {
        case "right": return Math.abs((srcTile.x + srcTile.width) - (srcArea.x + srcArea.width)) <= TOL;
        case "left":  return Math.abs(srcTile.x - srcArea.x) <= TOL;
        case "down":  return Math.abs((srcTile.y + srcTile.height) - (srcArea.y + srcArea.height)) <= TOL;
        case "up":    return Math.abs(srcTile.y - srcArea.y) <= TOL;
      }
    })();
    if (!flush) return null;

    const monitorCount = this.workspaceManager.getMonitorCount();
    let best: { mon: number; dist: number } | null = null;
    for (let m = 0; m < monitorCount; m += 1) {
      if (this.isNoTiling(workspaceId, m)) continue;
      if (m === srcMon) continue;
      if (this.model.treeFor(workspaceId, m)) continue;
      const area = this.workspaceManager.getWorkAreaForMonitor(workspaceId, m);
      let inDir = false;
      let perpOverlap = false;
      let dist = 0;
      switch (direction) {
        case "right":
          inDir = area.x + TOL >= srcArea.x + srcArea.width;
          perpOverlap = srcTile.y < area.y + area.height && srcTile.y + srcTile.height > area.y;
          dist = area.x - (srcArea.x + srcArea.width);
          break;
        case "left":
          inDir = area.x + area.width <= srcArea.x + TOL;
          perpOverlap = srcTile.y < area.y + area.height && srcTile.y + srcTile.height > area.y;
          dist = srcArea.x - (area.x + area.width);
          break;
        case "down":
          inDir = area.y + TOL >= srcArea.y + srcArea.height;
          perpOverlap = srcTile.x < area.x + area.width && srcTile.x + srcTile.width > area.x;
          dist = area.y - (srcArea.y + srcArea.height);
          break;
        case "up":
          inDir = area.y + area.height <= srcArea.y + TOL;
          perpOverlap = srcTile.x < area.x + area.width && srcTile.x + srcTile.width > area.x;
          dist = srcArea.y - (area.y + area.height);
          break;
      }
      if (!inDir || !perpOverlap) continue;
      if (best === null || dist < best.dist) best = { mon: m, dist };
    }
    return best ? best.mon : null;
  }

  private resizeInDirection(direction: Direction): void {
    const focused = this.tracker.getFocusedManaged();
    if (!focused) return;
    if (this.blockedByMode(focused, "resize")) return;
    if (this.floating.isFloating(focused)) return;

    const workspaceId = this.workspaceManager.getWorkspaceIdForWindow(focused);
    const monitorIndex = this.workspaceManager.getMonitorIndexForWindow(focused);
    const tree = this.model.treeFor(workspaceId, monitorIndex);
    if (!tree) return;

    const focusedLeaf = findLeaf(tree, focused);
    if (!focusedLeaf) return;

    // i3-style grow/shrink-axis semantics: H/L act on the nearest vertical
    // ancestor split (horizontal axis), J/K on the nearest horizontal one.
    // Sign of the ratio delta depends on which side of that split focused
    // descends from: growing focused means ratio++ if focused is on `first`,
    // ratio-- if on `second` (and vice-versa for shrink).
    const wantedAxis = directionAxis(direction);
    const grows = direction === "right" || direction === "down";

    let node: TreeNode = focusedLeaf;
    let split: SplitNode | null = focusedLeaf.parent;
    while (split) {
      if (split.axis === wantedAxis) {
        const cameFromFirst = split.first === node;
        const step = this.settings?.resizeStep ?? 0.05;
        const delta = (grows ? step : -step) * (cameFromFirst ? 1 : -1);
        let next = Math.min(RATIO_MAX, Math.max(RATIO_MIN, split.ratio + delta));
        // Stop where the shrinking side reaches its windows' minimum size.
        // Past it the client refuses the smaller tile, so the growing side
        // only overlaps it and pushes it off the monitor (PR-36).
        const workArea = this.workspaceManager.getWorkAreaForMonitor(workspaceId, monitorIndex);
        const splitRect = splitNodeRect(tree, split, workArea);
        if (splitRect) {
          const span = split.axis === "vertical" ? splitRect.width : splitRect.height;
          const bounds = ratioBounds(
            split,
            span,
            (w) => this.tileMinSize(w),
            this.settings?.gapInner ?? 0,
            this.settings?.gapOuter ?? 0,
          );
          const bounded = constrainRatio(split.ratio, next, bounds);
          if (bounded !== next) {
            this.log.debug(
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
        this.requestRelayout();
        return;
      }
      node = split;
      split = split.parent;
    }
  }

  // Super+E: the focused window goes a quarter turn clockwise around its
  // sibling (PR-38).
  private rotateFocused(): void {
    const focused = this.tracker.getFocusedManaged();
    if (!focused) return;
    if (this.blockedByMode(focused, "orientation")) return;
    if (this.floating.isFloating(focused)) return;

    const workspaceId = this.workspaceManager.getWorkspaceIdForWindow(focused);
    const sourceMon = this.workspaceManager.getMonitorIndexForWindow(focused);
    const sourceTree = this.model.treeFor(workspaceId, sourceMon);
    if (!sourceTree) return;

    const focusedLeaf = findLeaf(sourceTree, focused);
    if (!focusedLeaf || !focusedLeaf.parent) return;

    const parent = focusedLeaf.parent;
    const workArea = this.workspaceManager.getWorkAreaForMonitor(workspaceId, sourceMon);
    const span = splitNodeRect(sourceTree, parent, workArea)?.width;
    const was = { axis: parent.axis, ratio: parent.ratio, first: parent.first, second: parent.second };
    const rotated = this.tryLayoutChange(
      "rotate",
      workspaceId,
      [sourceMon],
      () => {
        rotateClockwise(focusedLeaf, span);
        return splitsAround(parent);
      },
      () => Object.assign(parent, was),
    );
    if (!rotated) return;
    const isFirst = parent.first === focusedLeaf;
    this.log.debug(
      "rotate %s: now %s its neighbor",
      focused.get_title?.() ?? "unknown",
      parent.axis === "vertical" ? (isFirst ? "left of" : "right of") : (isFirst ? "above" : "below"),
    );
    this.requestRelayout();
  }

  // Swaps two windows' tiles through tryLayoutChange, so the splits above
  // both make room for the incoming windows' minimum sizes, or the swap is
  // refused. The windows may be in different monitors' trees on
  // `workspaceId` (a cross-monitor swap); each tree is re-fitted against its
  // own work area. Returns false, with nothing changed, when either window
  // is not in a tree or the swap is refused.
  private trySwap(what: string, workspaceId: number, a: MetaWindow, b: MetaWindow): boolean {
    const monitorCount = this.workspaceManager.getMonitorCount();
    const trees: Array<TreeNode | null> = [];
    const monitors: number[] = [];
    for (let m = 0; m < monitorCount; m += 1) {
      const tree = this.model.treeFor(workspaceId, m);
      trees.push(tree);
      if (tree && (findLeaf(tree, a) || findLeaf(tree, b))) monitors.push(m);
    }
    let leaves: TreeNode[] = [];
    return this.tryLayoutChange(
      what,
      workspaceId,
      monitors,
      () => {
        if (!swapWindowsInTrees(trees, a, b)) return [];
        leaves = trees.flatMap((t) => {
          if (!t) return [];
          return [findLeaf(t, a), findLeaf(t, b)].filter((l): l is NonNullable<typeof l> => l !== null);
        });
        return leaves.flatMap((leaf) => ancestorSplits(leaf));
      },
      () => {
        if (leaves.length > 0) swapWindowsInTrees(trees, a, b);
      },
    ) && leaves.length > 0;
  }

  private fitEnv(): FitEnv {
    return {
      minSize: (w) => this.tileMinSize(w),
      gapInner: this.settings?.gapInner ?? 0,
      gapOuter: this.settings?.gapOuter ?? 0,
    };
  }

  // Makes room for `window`, just inserted into the (workspace, monitor) tree,
  // and for the window whose tile it split (PR-35(a)): see fitInsertion. Call
  // after every automatic insert, before the relayout. A no-op when the
  // window is not in that tree or everything already fits.
  //
  // Automatic means the layout chose the tile: a new window, the seed at
  // enable(), a re-home, an un-float. The re-home and the un-float pick a
  // side from where the window is (insertAtFrame), and the flip may still
  // stack it: nothing showed the user that side, and a window that fits
  // stacked beats one drawn over its neighbour. A drop or a keyboard move,
  // whose side the user chose, goes through tryInsertNextTo instead, which
  // never flips and refuses what cannot fit.
  private fitInserted(what: string, workspaceId: number, monitorIndex: number, window: MetaWindow): void {
    const root = this.model.treeFor(workspaceId, monitorIndex);
    if (root) this.fitInsertedInto(what, root, workspaceId, monitorIndex, window);
  }

  // fitInserted on a given tree, which need not be the layout's (PR-81).
  private fitInsertedInto(
    what: string, root: TreeNode, workspaceId: number, monitorIndex: number, window: MetaWindow,
  ): void {
    const leaf = findLeaf(root, window);
    if (!leaf) return;
    const workArea = this.workspaceManager.getWorkAreaForMonitor(workspaceId, monitorIndex);
    const result = fitInsertion(root, leaf, workArea, this.fitEnv());
    if (result === "fits") return;
    const parent = leaf.parent;
    const outcome = {
      refit: "splits refit to fit minimum sizes",
      flipped: "split flipped to fit minimum sizes",
      overflows: "no split position or axis fits every minimum size",
    }[result];
    this.log.debug(
      "%s %s (monitor %d): %s%s",
      what, window.get_title?.() ?? "unknown", monitorIndex, outcome,
      parent ? `, its split now ${parent.axis} at ${parent.ratio.toFixed(3)}` : "",
    );
  }

  // The tile `window`, whose client has not drawn anything yet, will get at
  // its first frame, or null when it will get none (PR-81). Worked out on a
  // copy of its tree: the layout does not know about the window until then.
  //
  // `ahead` are the windows opening at the same time that will be in the
  // layout before it, so two opened together are not given the same tile.
  private predictTile(window: MetaWindow, ahead: MetaWindow[]): Place | null {
    if (!this.started || this.lockGuard.isLocked() || !this.willTile(window)) return null;
    const workspaceId = this.workspaceManager.getWorkspaceIdForWindow(window);
    const monitorIndex = this.openingMonitor(window);
    if (workspaceId !== this.workspaceManager.getActiveWorkspaceId()) return null;
    if (this.isSuspended(workspaceId, monitorIndex)) return null;
    const workArea = this.workspaceManager.getWorkAreaForMonitor(workspaceId, monitorIndex);
    const strategy = this.registry.getFor(workspaceId, monitorIndex);
    const current = this.model.treeFor(workspaceId, monitorIndex);
    let tree = current ? copyTree(current) : null;
    const before = ahead.filter((w) =>
      this.willTile(w) && this.openingMonitor(w) === monitorIndex &&
      this.workspaceManager.getWorkspaceIdForWindow(w) === workspaceId);
    for (const next of [...before, window]) {
      tree = strategy.insert(tree, next, this.tracker.focusAtCreationOf(next), workArea);
      this.fitInsertedInto("predict", tree, workspaceId, monitorIndex, next);
    }
    const frame = tree ? this.tileFrames(tree, workspaceId, monitorIndex).find((f) => f.window === window) : undefined;
    if (!frame) return null;
    const tile = {
      x: Math.trunc(frame.x), y: Math.trunc(frame.y),
      width: Math.max(1, Math.trunc(frame.width)), height: Math.max(1, Math.trunc(frame.height)),
    };
    return { tile, monitorIndex };
  }

  // Whether a window that is still opening will be tiled, as far as can be
  // told: its title, which a rule may look at, can still change.
  private willTile(window: MetaWindow): boolean {
    return this.filter.shouldTile(window) && !this.filter.shouldFloatByDefault(window) &&
      !this.filter.dependsOnTitle(window);
  }

  // The monitor a window will open on. Mutter reports monitor 0 for one it
  // has not placed, and places it on the pointer's, unless it is an X11 window
  // that asks for a position (Spotify, where it last was).
  private openingMonitor(window: MetaWindow): number {
    const frame = this.readFrame(window);
    if (frame.width > 0 && (frame.x !== 0 || frame.y !== 0)) {
      const x = frame.x + frame.width / 2;
      const y = frame.y + frame.height / 2;
      for (let m = 0; m < this.workspaceManager.getMonitorCount(); m += 1) {
        const g = global.display.get_monitor_geometry?.(m);
        if (g && x >= g.x && x < g.x + g.width && y >= g.y && y < g.y + g.height) return m;
      }
    }
    return global.display.get_current_monitor?.() ?? this.workspaceManager.getMonitorIndexForWindow(window);
  }

  // The monitor a window that has just opened is tiled on. One given a tile
  // at a monitor's edge, but wider than it, can be mostly over the next
  // monitor: it still belongs where its tile is. One that maximized meanwhile
  // is not at its tile, so it is wherever it is.
  private monitorToTileOn(window: MetaWindow, presized: Presized | null): number {
    const live = this.workspaceManager.getMonitorIndexForWindow(window);
    if (!presized || window.maximized_horizontally || window.maximized_vertically || window.is_fullscreen?.()) return live;
    return presized.monitorIndex < this.workspaceManager.getMonitorCount() ? presized.monitorIndex : live;
  }

  private hasSibling(window: MetaWindow): boolean {
    const app = identifiersOf(window)[0];
    return this.tracker.getManagedWindows().some((w) =>
      w !== window && this.tracker.isAdded(w) && identifiersOf(w)[0] === app);
  }

  // A pre-sized window that is not tiled after all (PR-81): nothing else
  // would ever move it off the tile. Back to its app's own size, or a float's
  // default one for a dialog, over its parent if it has one.
  private placeRejected(window: MetaWindow, own: Size | null): void {
    const workArea = this.workspaceManager.getWorkAreaForMonitor(
      this.workspaceManager.getWorkspaceIdForWindow(window),
      this.workspaceManager.getMonitorIndexForWindow(window),
    );
    const { rect } = computeFloatFrame({
      workArea,
      natural: own ? { x: 0, y: 0, ...own } : null,
      fraction: this.settings?.floatDefaultFraction ?? DEFAULT_FLOAT_FRACTION,
    });
    const parent = window.get_transient_for?.() ?? null;
    const at = parent ? centredOver(this.readFrame(parent), rect, workArea) : rect;
    window.move_resize_frame(false, at.x, at.y, at.width, at.height);
  }

  // Whether the window's frame is the tile the layout has for it.
  private isAtTile(window: MetaWindow, workspaceId: number, monitorIndex: number): boolean {
    if (this.isSuspended(workspaceId, monitorIndex)) return false;
    const tree = this.model.treeFor(workspaceId, monitorIndex);
    const tile = tree ? this.tileFrames(tree, workspaceId, monitorIndex).find((f) => f.window === window) : undefined;
    const frame = this.readFrame(window);
    return tile !== undefined &&
      Math.abs(frame.x - tile.x) <= 1 && Math.abs(frame.y - tile.y) <= 1 &&
      Math.abs(frame.width - tile.width) <= 1 && Math.abs(frame.height - tile.height) <= 1;
  }

  // Moves `window` (tiled anywhere on `workspaceId`, or floating) into a new
  // split beside `target`'s tile on `targetMon`, on the side the user chose:
  // a keyboard move or a drag drop. The splits above it are refit to make
  // room, as after a swap (PR-55). Unlike an automatic placement
  // (fitInserted), the split is never flipped: the user picked the side, and
  // the drop preview showed it, so stacking the window instead would be a
  // surprise. When no split position fits without some window overflowing
  // more than before, the move is undone exactly (the window's old parent
  // split is put back, ratios and all) and false is returned: the keyboard
  // move does nothing and the drop snaps back (PR-35).
  private tryInsertNextTo(
    what: string,
    workspaceId: number,
    window: MetaWindow,
    targetMon: number,
    target: MetaWindow,
    axis: SplitAxis,
    place: "before" | "after",
  ): boolean {
    // Validate the target BEFORE mutating the model, so a transient drift
    // can't drop the window from the layout. The target's LeafNode survives
    // removeWindow even in the same tree (only the removed leaf's parent and
    // its sibling's parent pointer are touched), so capturing it here is safe.
    const targetTreeBefore = this.model.treeFor(workspaceId, targetMon);
    const targetLeaf = targetTreeBefore ? findLeaf(targetTreeBefore, target) : null;
    if (!targetLeaf) return false;

    let sourceMon: number | null = null;
    let sourceLeaf: LeafNode | null = null;
    for (let m = 0; m < this.workspaceManager.getMonitorCount() && !sourceLeaf; m += 1) {
      const tree = this.model.treeFor(workspaceId, m);
      sourceLeaf = tree ? findLeaf(tree, window) : null;
      if (sourceLeaf) sourceMon = m;
    }
    const oldParent = sourceLeaf?.parent ?? null;
    // A window leaving a stack leaves the stack's leaf in place: undone by
    // putting it back in the stack as it was (PR-39).
    const oldStack = sourceLeaf?.stack ? { members: [...sourceLeaf.stack], shown: sourceLeaf.window } : null;
    const monitors = [...new Set(sourceMon === null ? [targetMon] : [sourceMon, targetMon])];
    const env = this.fitEnv();
    const trees = (): FitTree[] =>
      monitors.flatMap((m) => {
        const root = this.model.treeFor(workspaceId, m);
        return root ? [{ root, workArea: this.workspaceManager.getWorkAreaForMonitor(workspaceId, m) }] : [];
      });
    const before = measureOverflow(trees(), env);

    this.model.removeWindow(window);
    const targetTree = this.model.treeFor(workspaceId, targetMon);
    const undoRemove = (): void => {
      if (sourceMon === null || !sourceLeaf) return;
      if (oldStack) {
        sourceLeaf.stack = oldStack.members;
        sourceLeaf.window = oldStack.shown;
        return;
      }
      this.model.setTree(workspaceId, sourceMon, oldParent ? reattach(sourceLeaf, oldParent) : sourceLeaf);
    };
    if (!targetTree) {
      undoRemove();
      return false;
    }
    const newLeaf = makeLeaf(window);
    this.model.setTree(workspaceId, targetMon, insertNextTo(targetTree, targetLeaf, newLeaf, axis, 0.5, place));

    const after = trees();
    const splits = ancestorSplits(newLeaf);
    const carried = splits.map((split) => split.ratio);
    if (refit(after.map((t) => ({ ...t, splits })), env, before)) {
      splits.forEach((split, i) => {
        if (split.ratio !== carried[i]) {
          this.log.debug("%s: %s split ratio %s -> %s to fit minimum sizes",
            what, split.axis, carried[i].toFixed(3), split.ratio.toFixed(3));
        }
      });
      return true;
    }
    const names = worsened(before, measureOverflow(after, env)).map((w) => w.get_title?.() ?? "?");
    this.model.removeWindow(window);
    undoRemove();
    this.log.debug(
      "refused %s: no room for %s %s %s (would overflow: %s)",
      what, window.get_title?.() ?? "unknown", place, target.get_title?.() ?? "unknown", names.join(", "),
    );
    return false;
  }

  // Applies a change to the layout that can hand a window a tile smaller
  // than its minimum size without resizing anything (an orientation flip, a
  // swap), then moves the splits it returns just far enough for every
  // window to fit (PR-55). When no position fits without some window
  // overflowing its tile by more than it did before, the change is undone
  // with `revert` and false is returned: the command does nothing, rather
  // than leave a window drawn over its neighbour.
  //
  // `monitors` are the monitors whose trees the change touches, on
  // `workspaceId`. The change must not replace their roots.
  private tryLayoutChange(
    what: string,
    workspaceId: number,
    monitors: number[],
    change: () => SplitNode[],
    revert: () => void,
  ): boolean {
    const env = this.fitEnv();
    const trees = (): FitTree[] =>
      [...new Set(monitors)].flatMap((m) => {
        const root = this.model.treeFor(workspaceId, m);
        return root ? [{ root, workArea: this.workspaceManager.getWorkAreaForMonitor(workspaceId, m) }] : [];
      });
    const before = measureOverflow(trees(), env);
    const splits = [...new Set(change())];
    const after = trees();
    const carried = splits.map((split) => split.ratio);
    if (refit(after.map((t) => ({ ...t, splits })), env, before)) {
      splits.forEach((split, i) => {
        if (split.ratio !== carried[i]) {
          this.log.debug("%s: %s split ratio %s -> %s to fit minimum sizes",
            what, split.axis, carried[i].toFixed(3), split.ratio.toFixed(3));
        }
      });
      return true;
    }
    // refit() has put the ratios back but the change itself is still in
    // place: name the windows it would have pushed over before undoing it.
    const names = worsened(before, measureOverflow(after, env)).map((w) => w.get_title?.() ?? "?");
    revert();
    this.log.debug(
      "refused %s: no split position fits every window's minimum size (would overflow: %s)",
      what, names.join(", "),
    );
    return false;
  }

  private rehomeIfMoved(window: MetaWindow): void {
    const workspaceId = this.workspaceManager.getWorkspaceIdForWindow(window);
    const monitorIndex = this.workspaceManager.getMonitorIndexForWindow(window);
    if (!this.model.contains(window, workspaceId, monitorIndex)) this.rehome(window);
  }

  private dropFree(window: MetaWindow): void {
    const workspaceId = this.workspaceManager.getWorkspaceIdForWindow(window);
    const monitorIndex = this.workspaceManager.getMonitorIndexForWindow(window);
    if (this.isSuspended(workspaceId, monitorIndex)) {
      this.rehomeIfMoved(window);
      return;
    }
    // Left where it is, unlike a float toggled from the keyboard.
    this.cancelPendingUnmaximize(window);
    this.tracker.clearMaximized(window);
    this.floating.save(window, this.readFrame(window));
    this.model.removeWindow(window);
    this.log.info("floating: %s, dragged off a monitor with tiling off", window.get_title?.() ?? "unknown");
  }

  // Moves a window's leaf to the tree of where the window now is, after
  // something other than the layout moved it there.
  private rehome(window: MetaWindow): void {
    const title = window.get_title?.() ?? "unknown";
    this.model.removeWindow(window);
    if (!this.floating.isFloating(window)) {
      const workspaceId = this.workspaceManager.getWorkspaceIdForWindow(window);
      const monitorIndex = this.workspaceManager.getMonitorIndexForWindow(window);
      const workArea = this.workspaceManager.getWorkAreaForMonitor(workspaceId, monitorIndex);
      const strategy = this.registry.getFor(workspaceId, monitorIndex);
      const focused = this.tracker.getFocused();
      // Something other than our layout moved it (GNOME's move-to-monitor
      // keybinding, the app restoring its own position, a drop that
      // resolved to nothing): place it beside the tile nearest to where
      // it landed, on the side it landed on (PR-35(b)). The strategy's
      // focus anchor used to decide instead, and the focus is usually
      // the moved window itself, which is in no tree here: dwindle then
      // split the deepest-rightmost tile, wherever the window was.
      const landed = this.readFrame(window);
      this.log.debug(
        "onMoved %s: re-homing into workspace %d monitor %d at %s (added=%s)",
        title, workspaceId, monitorIndex, rectToString(landed), this.tracker.isAdded(window),
      );
      // A window that lands in the middle of a tile (Mutter centres one
      // it moves back to its preferred monitor after a configuration
      // change) gives no side: that tile is split the strategy's way.
      const tree = this.model.treeFor(workspaceId, monitorIndex);
      const nearest = tree && landed.width > 0 && landed.height > 0
        ? findNearestFrame(tree, landed, workArea)
        : null;
      if (nearest && !isCentredOn(landed, nearest)) {
        this.insertAtFrame(workspaceId, monitorIndex, window, landed, workArea, strategy);
      } else {
        const anchor = nearest?.window ?? focused;
        this.model.insertWindow(workspaceId, monitorIndex, window, anchor, strategy, workArea);
      }
      this.fitInserted("re-home", workspaceId, monitorIndex, window);
      // Joining a key in focus mode (PR-57b): centred if it has focus, a
      // thumbnail otherwise. The key it left drops its thumbnail, or
      // centres another window, at the relayout.
      this.joinFocusMode(window, workspaceId, monitorIndex, "moved in");
    }
  }

  getFloatingWindows(): Map<MetaWindow, { x: number; y: number; width: number; height: number }> {
    return this.floating.getFloatingWindows();
  }

  // `motion` is how the windows move (PR-80): deliberate unless said
  // otherwise; "either" for a pass that only re-applies the layout, which
  // takes the motion of the other requests it is gathered with.
  private requestRelayout(options?: { immediate?: boolean; motion?: MotionKind | "either" }): void {
    const motion = options?.motion ?? "deliberate";
    if (!this.started) {
      return;
    }

    // Suppressed while locked: recorded and drained once on unlock by
    // handleUnlocked(). This also blocks the {immediate: true} synchronous
    // branch below. performRelayout() carries the same gate, since an idle
    // armed just before the lock invokes it directly without going through
    // this function.
    if (this.lockGuard.isLocked()) {
      this.pendingRelayoutWhileLocked = true;
      return;
    }

    // Immediate path: apply right now instead of on the next idle. Used for new
    // window placement (from inside the first-frame handler) so the tile lands
    // before the redraw that would otherwise show the window's native size.
    // Cancel any pending idle relayout so we don't redundantly apply twice.
    if (options?.immediate) {
      const gathered = gatherMotion(this.pendingMotion, motion);
      this.pendingMotion = null;
      if (this.relayoutSourceId !== null) {
        GLib.source_remove(this.relayoutSourceId);
        this.relayoutSourceId = null;
      }
      this.performRelayout(gathered === "either" ? "deliberate" : gathered);
      return;
    }

    this.pendingMotion = gatherMotion(this.pendingMotion, motion);
    if (this.relayoutSourceId !== null) {
      return;
    }

    this.relayoutSourceId = GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
      this.relayoutSourceId = null;
      const gathered = this.pendingMotion === null || this.pendingMotion === "either" ? "deliberate" : this.pendingMotion;
      this.pendingMotion = null;
      this.performRelayout(gathered);
      return GLib.SOURCE_REMOVE;
    });
  }

  // The relayout for a window that opened at its tile (PR-81). Any other that
  // runs first does its work, and takes its motion in through pendingMotion.
  private relayoutBeforeNextPaint(): void {
    const laters = global.compositor?.get_laters?.();
    if (!laters) {
      this.requestRelayout({ immediate: true, motion: "quick" });
      return;
    }
    this.pendingMotion = gatherMotion(this.pendingMotion, "quick");
    if (this.openingLaterId !== 0) return;
    this.openingLaterId = laters.add(Meta.LaterType.BEFORE_REDRAW, () => {
      this.openingLaterId = 0;
      this.requestRelayout({ immediate: true, motion: "quick" });
      return false;
    });
  }

  private cancelOpeningRelayout(): void {
    if (this.openingLaterId === 0) return;
    global.compositor?.get_laters?.()?.remove(this.openingLaterId);
    this.openingLaterId = 0;
  }

  private performRelayout(motion: MotionKind = "deliberate"): void {
    if (!this.started) {
      return;
    }

    // Load-bearing: an idle armed just before the lock (or the relayoutMissed
    // retry) calls performRelayout() directly, never going through
    // requestRelayout()'s gate above. Without this check that idle would run
    // a full apply() pass against a screen the user cannot see.
    if (this.lockGuard.isLocked()) {
      this.pendingRelayoutWhileLocked = true;
      return;
    }

    if (this.applying) {
      // Retried below once the in-flight apply() finishes, rather than lost.
      this.log.debug("relayout re-entered while applying - deferred");
      this.relayoutMissed = true;
      this.missedMotion = gatherMotion(this.missedMotion, motion);
      return;
    }

    // Re-evaluate the maximize policy against the current focus before
    // computing frames: a kept window must also un-maximize when the *focused*
    // window moves onto its workspace+monitor (keyboard move, drag drop,
    // cross-monitor swap, hot-plug merge), none of which emit a focus change.
    // Every one of those paths ends in a relayout, so this is the single choke
    // point that catches them all. Skipped mid-drag — DragController unmarks
    // the dragged window before its final relayout, so the drop still
    // reconciles without churning the layout on every drag tick.
    if (this.draggingWindows.size === 0) {
      this.reconcileMaximizePolicy(this.tracker.getFocused());
    }
    this.cancelOpeningRelayout();
    this.opening.clear();

    const startedUs = GLib.get_monotonic_time();
    const workspaceId = this.workspaceManager.getActiveWorkspaceId();
    const monitorCount = this.workspaceManager.getMonitorCount();

    // Windows that left a key in focus mode leave its strip, on every
    // workspace (PR-57b); the active one's states are synced below too.
    this.focusMode.prune((ws, mon) => {
      const tree = this.model.treeFor(ws, mon);
      return tree ? extractVisibleWindows(tree).filter((w) => this.tracker.isManaged(w)) : [];
    });

    if (this.modes.hasFocusWanted()) this.enterWantedFocus(workspaceId);

    const allFrames: WindowFrame[] = [];
    const scattered: MetaWindow[] = [];
    for (let monitorIndex = 0; monitorIndex < monitorCount; monitorIndex += 1) {
      const tree = this.model.treeFor(workspaceId, monitorIndex);

      // Tiling off (PR-15): the windows are scattered once, then left alone.
      // Once also with nothing to scatter, or the next window to open there
      // would be moved.
      if (this.isNoTiling(workspaceId, monitorIndex)) {
        if (this.modes.takePendingScatter(this.workspaceAt(workspaceId), monitorIndex) && tree) {
          const frames = this.scatterFrames(tree, workspaceId, monitorIndex);
          allFrames.push(...frames);
          if (frames.length > 0) scattered.push(frames[0].window);
        }
        continue;
      }
      if (!tree) continue;

      // Focus mode: the tree is left alone and every window gets the
      // centred frame instead, all but the centred one hidden (PR-57).
      if (this.focusMode.isActive(workspaceId, monitorIndex)) {
        const focusFrames = this.focusFrames(tree, workspaceId, monitorIndex, true);
        if (focusFrames) {
          // A fullscreen window is left where it is: forced back to the
          // centred frame, it would leave fullscreen in all but name.
          allFrames.push(...focusFrames.filter(
            (f) => !this.isExcludedFromRelayout(f.window) && f.window.is_fullscreen?.() !== true,
          ));
          continue;
        }
      }

      // Skip windows currently being drag-resized (or drag-moved): Mutter
      // owns their geometry during the grab. Calling move_resize_frame on
      // them mid-drag would fight Mutter on the unlocked axis (e.g. height
      // when locked to a vertical-axis split) and produce visible flicker.
      // finalizeResize / drag finalize unmark before requesting the snap-back
      // relayout, so the dragged window is included in that final pass.
      // Exclude every kept-maximized window: each stays full-screen across
      // relayouts (incl. workspace round-trips) until focus moves to a
      // different window on its own workspace and monitor, it is moved, or
      // it is un-maximized.
      const frames = this.tileFrames(tree, workspaceId, monitorIndex, true).filter(
        (f) => this.tracker.isManaged(f.window) && !this.isExcludedFromRelayout(f.window),
      );
      allFrames.push(...frames);
    }

    this.log.debug(
      "relayout: %d windows on workspace %d across %d monitors",
      allFrames.length,
      workspaceId,
      monitorCount,
    );
    this.auditModel();
    // A drag-resize relayouts once per displayed frame for as long as the
    // pointer moves, which is no loop.
    if (!this.dragController.isResizing()) this.noteRelayoutRate();

    // Windows of focus-mode states that ended are shown now, in the same
    // turn as their placement, which starts from their thumbnails.
    this.focusMode.flushReleases();
    this.syncStacks();

    // Every other workspace, placed without animation (PR-68): GNOME does not
    // draw them, so an animation there would not advance, and would play when
    // the user came back. Skipped mid-drag, which only changes this one.
    const hiddenFrames = this.draggingWindows.size > 0 ? [] : this.hiddenWorkspaceFrames(workspaceId, monitorCount);

    this.applying = true;
    try {
      this.applier.apply(allFrames, { skipAnimation: this.draggingWindows.size > 0, motion });
      // The one in the middle of a scatter is drawn over the others.
      for (const window of scattered) window.raise?.();
      if (hiddenFrames.length > 0) this.applier.apply(hiddenFrames, { skipAnimation: true });
    } finally {
      this.applying = false;
      work.relayouts += 1;
      work.relayoutUs += GLib.get_monotonic_time() - startedUs;
    }

    this.panel?.refresh();

    if (this.relayoutMissed) {
      const motion = this.missedMotion ?? "deliberate";
      this.relayoutMissed = false;
      this.missedMotion = null;
      // Coalescing idle path only — never immediate, or a burst of missed
      // relayouts could recurse straight back into the re-entrancy guard.
      // Tradeoff: if the dropped request was itself {immediate: true} (new-
      // window placement landing mid-apply), the window can still show one
      // frame at its native size before this idle pass snaps it to its tile
      // — strictly better than staying untiled, but not a full fix for that
      // specific overlap.
      this.requestRelayout({ motion });
    }
  }

  // The tiles of every workspace but the active one, for windows that are on
  // that workspace alone (not on all of them, which the active layout
  // places). Focus-mode states are left as they are: the mode re-lays them
  // out when their workspace comes back.
  private hiddenWorkspaceFrames(activeWorkspaceId: number, monitorCount: number): WindowFrame[] {
    const frames: WindowFrame[] = [];
    for (const { workspaceId, monitorIndex } of this.model.keys()) {
      if (workspaceId === activeWorkspaceId || monitorIndex >= monitorCount) continue;
      if (this.isSuspended(workspaceId, monitorIndex)) continue;
      const tree = this.model.treeFor(workspaceId, monitorIndex);
      if (!tree) continue;
      frames.push(...this.tileFrames(tree, workspaceId, monitorIndex).filter((f) =>
        this.tracker.isManaged(f.window) && !this.isExcludedFromRelayout(f.window) &&
        f.window.is_on_all_workspaces?.() !== true &&
        this.workspaceManager.getWorkspaceIdForWindowStrict(f.window) === workspaceId));
    }
    return frames;
  }

  // Every leaf's target frame in one tree, gaps applied: what performRelayout
  // hands the applier, before it drops excluded and unmanaged windows.
  //
  // A window whose minimum is larger than its tile is drawn at that minimum
  // from the frame's top-left corner, so near the monitor's far edge it would
  // spill onto the next monitor. Its frame is shifted back to keep it inside
  // the work area (PR-35, see containFrame), within the outer gap.
  // `logContained` is for performRelayout only: debugSnapshot comes through
  // here on every scenario poll, and would repeat the line each time.
  private tileFrames(
    tree: TreeNode,
    workspaceId: number,
    monitorIndex: number,
    logContained = false,
  ): WindowFrame[] {
    const workArea = this.workspaceManager.getWorkAreaForMonitor(workspaceId, monitorIndex);
    const frames = this.stackFrames(tree, this.gappedFrames(tree, workspaceId, monitorIndex));
    const inner = this.innerArea(workArea);
    return frames.map((frame) => {
      const contained = containFrame(frame, this.applier.minFrameSize(frame.window), inner);
      if (logContained && contained !== frame) {
        this.log.debug(
          "contain %s (monitor %d): %s -> %s, its minimum does not fit the tile",
          frame.window.get_title?.() ?? "unknown", monitorIndex,
          rectToString(frame), rectToString(contained),
        );
      }
      return contained;
    });
  }

  // Every leaf's tile in one tree, gaps applied, before stacks and minimum
  // sizes have their say.
  private gappedFrames(tree: TreeNode, workspaceId: number, monitorIndex: number): WindowFrame[] {
    const workArea = this.workspaceManager.getWorkAreaForMonitor(workspaceId, monitorIndex);
    const frames = this.registry.getFor(workspaceId, monitorIndex).flatten(tree, workArea);
    return this.settings ? applyGaps(frames, workArea, this.settings.gapInner, this.settings.gapOuter) : frames;
  }

  // A stack's tile holds its strip along the top and its windows below it
  // (PR-39): the shown one placed there as usual, every hidden one at the
  // same rect without animation, so showing another is a show and a hide.
  // Added after applyGaps, which would drop the `instant` flag. Frames of
  // windows in no stack pass through.
  private stackFrames(tree: TreeNode, frames: WindowFrame[]): WindowFrame[] {
    const stacks = new Map(stackLeaves(tree).map((leaf) => [leaf.window, leaf]));
    if (stacks.size === 0) return frames;
    return frames.flatMap((frame): WindowFrame[] => {
      const leaf = stacks.get(frame.window);
      if (!leaf) return [frame];
      const { window: rect } = this.stackLayout(frame, membersOf(leaf).length);
      return [
        { ...frame, ...rect },
        ...hiddenMembersOf(leaf).map((window) => ({ window, ...rect, instant: true })),
      ];
    });
  }

  // `window`'s minimum size as the bounds on a tile count it (PR-36). A
  // stack's members share their tile with its tab bar, so their minimum
  // height includes the bar and the gap under it: an upper bound, since the
  // bar gets thinner on a short tile, and erring large only stops a resize
  // a few pixels early.
  private tileMinSize(window: MetaWindow): MinFrame {
    const min = this.applier.minFrameSize(window);
    if (!this.model.leafOf(window)?.stack) return min;
    const bar = (this.settings?.stackTabHeight ?? DEFAULT_STACK_TAB_HEIGHT) + Math.max(0, this.settings?.gapInner ?? 0);
    return { ...min, height: min.height + bar };
  }

  // How far `window`, shown by a stack, sits below the top of its tile: the
  // strip and the gap under it. 0 when it is in no stack.
  private stackInset(window: MetaWindow): number {
    const leaf = this.model.leafOf(window);
    if (!leaf?.stack || leaf.window !== window) return 0;
    const workspaceId = this.workspaceManager.getWorkspaceIdForWindow(window);
    const monitorIndex = this.workspaceManager.getMonitorIndexForWindow(window);
    const tree = this.model.treeFor(workspaceId, monitorIndex);
    if (!tree) return 0;
    const tile = this.gappedFrames(tree, workspaceId, monitorIndex).find((f) => f.window === window);
    if (!tile) return 0;
    return this.stackLayout(tile, membersOf(leaf).length).window.y - tile.y;
  }

  // A stack's geometry in its gapped tile, from the current settings.
  private stackLayout(tile: WorkAreaRect, count: number): StackLayout {
    return computeStackLayout({
      tile: { x: tile.x, y: tile.y, width: tile.width, height: tile.height },
      height: this.settings?.stackTabHeight ?? DEFAULT_STACK_TAB_HEIGHT,
      padding: BAR_PADDING_PX,
      gap: Math.max(0, this.settings?.gapInner ?? 0),
      minTabWidth: STACK_STRIP.minTabWidth,
      markPx: STACK_STRIP.markPx,
    }, count);
  }

  // Hides every stack's hidden members, on every workspace, and shows any
  // that left their stack's hidden side (shown, unstacked), before the
  // relayout places them; lays out every stack's strip, but on a key in
  // focus mode, whose tiles are not on screen (PR-39).
  private syncStacks(): void {
    const hidden = new Set<MetaWindow>();
    const strips: StackStripEntry[] = [];
    const monitorCount = this.workspaceManager.getMonitorCount();
    for (const { workspaceId, monitorIndex } of this.model.keys()) {
      const tree = this.model.treeFor(workspaceId, monitorIndex);
      const leaves = stackLeaves(tree);
      // With tiling off, a stack's members are all on screen.
      if (!tree || leaves.length === 0 || this.isNoTiling(workspaceId, monitorIndex)) continue;
      for (const leaf of leaves) {
        for (const window of hiddenMembersOf(leaf)) hidden.add(window);
      }
      if (monitorIndex >= monitorCount || this.focusMode.isActive(workspaceId, monitorIndex)) continue;
      const tiles = new Map(this.gappedFrames(tree, workspaceId, monitorIndex).map((f) => [f.window, f]));
      for (const leaf of leaves) {
        const tile = tiles.get(leaf.window);
        if (tile) strips.push({ leaf, workspaceId, monitorIndex, layout: this.stackLayout(tile, membersOf(leaf).length) });
      }
    }
    this.stacks.sync(hidden);
    this.stackStrips.sync(strips);
  }

  // The work area inset by the outer gap: where tiles, and focus mode's
  // centred window and thumbnails, may go.
  private innerArea(workArea: WorkAreaRect): WorkAreaRect {
    const gapOuter = Math.max(0, this.settings?.gapOuter ?? 0);
    return {
      x: workArea.x + gapOuter,
      y: workArea.y + gapOuter,
      width: Math.max(1, workArea.width - 2 * gapOuter),
      height: Math.max(1, workArea.height - 2 * gapOuter),
    };
  }

  // Focus mode's geometry on one key for `thumbnails` thumbnails, from the
  // current settings and work area.
  private focusLayout(workspaceId: number, monitorIndex: number, thumbnails: number): FocusLayout {
    const inner = this.innerArea(this.workspaceManager.getWorkAreaForMonitor(workspaceId, monitorIndex));
    const thumbnailSize = this.settings?.focusModeThumbnailSize ?? DEFAULT_FOCUS_MODE_THUMBNAIL_SIZE;
    return computeFocusLayout({
      area: inner,
      side: parseFocusSide(this.settings?.focusModeSide),
      thumbnailSize,
      fraction: this.settings?.focusModeFraction ?? DEFAULT_FOCUS_MODE_FRACTION,
      gap: Math.max(0, this.settings?.gapInner ?? 0),
      iconOverhang: iconOverhang(thumbnailSize),
    }, thumbnails);
  }

  // The frames of a key in focus mode: the centred frame for its centred
  // window, and a square one, placed without animation, for the hidden ones
  // in sight (one out of sight keeps its frame). With `sync` (the relayout,
  // not the debug snapshot), it also settles who is centred and
  // brings the thumbnails in line, and ends the mode when there is nothing
  // left to thumbnail. Null means "tile as usual".
  private focusFrames(
    tree: TreeNode,
    workspaceId: number,
    monitorIndex: number,
    sync: boolean,
  ): WindowFrame[] | null {
    // A stack takes part through the window it shows; its hidden members
    // stay hidden, and keep their frames (PR-39).
    const members = extractVisibleWindows(tree).filter((w) => this.tracker.isManaged(w));
    if (members.length < 2) {
      if (sync) this.focusMode.exit(workspaceId, monitorIndex, "fewer than two windows");
      return null;
    }
    let centred = this.focusMode.centredFor(workspaceId, monitorIndex);
    if (!centred || !members.includes(centred)) {
      // The centred window closed or left: the focused window takes its
      // place if it is one of these, otherwise the most recently used.
      const focused = this.tracker.getFocused();
      centred = focused && members.includes(focused)
        ? focused
        : this.focusMode.mostRecentFirst(members)[0];
      if (sync) this.focusMode.setCentred(workspaceId, monitorIndex, centred);
    }
    const inner = this.innerArea(this.workspaceManager.getWorkAreaForMonitor(workspaceId, monitorIndex));
    const layout = this.focusLayout(workspaceId, monitorIndex, members.length - 1);
    const centredFrame = containFrame(layout.centred, this.applier.minFrameSize(centred), inner);
    if (sync) this.focusMode.sync(workspaceId, monitorIndex, members, layout);
    // Every other window gets a square frame, hidden behind the centred one,
    // so it draws itself square for its square thumbnail. One scrolled out
    // of sight gets none: it keeps its frame until it is scrolled into view
    // (PR-57c), which is what the debug snapshot reports for it.
    const current = (window: MetaWindow): WindowFrame[] => {
      const frame = sync ? null : window.get_frame_rect?.();
      return frame ? [{ window, x: frame.x, y: frame.y, width: frame.width, height: frame.height }] : [];
    };
    return [
      ...members.flatMap((window): WindowFrame[] => {
        if (window === centred) return [{ window, ...centredFrame }];
        if (!this.focusMode.isParked(window)) return [{ window, ...layout.hidden, instant: true }];
        return current(window);
      }),
      // Not placed, but reported where they are, as parked ones are.
      ...stackLeaves(tree).flatMap(hiddenMembersOf).filter((w) => this.tracker.isManaged(w)).flatMap(current),
    ];
  }

  private endFocusModeForDisable(): void {
    const keys = this.focusMode.describe();
    this.focusMode.endAllNow("disabled");
    if (keys.length === 0 || this.lockGuard.isLocked()) return;
    const monitorCount = this.workspaceManager.getMonitorCount();
    const frames = keys.flatMap(({ workspaceId, monitorIndex }) => {
      const tree = this.model.treeFor(workspaceId, monitorIndex);
      if (!tree || monitorIndex >= monitorCount) return [];
      return this.tileFrames(tree, workspaceId, monitorIndex).filter(
        (f) => this.tracker.isManaged(f.window) && !this.isExcludedFromRelayout(f.window),
      );
    });
    this.applier.apply(frames, { skipAnimation: true });
  }

  private workspaceAt(workspaceId: number): unknown {
    return global.workspace_manager.get_workspace_by_index(workspaceId);
  }

  private isNoTiling(workspaceId: number, monitorIndex: number): boolean {
    return this.modes.isNoTiling(this.workspaceAt(workspaceId), monitorIndex);
  }

  private isOnNoTilingKey(window: MetaWindow): boolean {
    return this.isNoTiling(
      this.workspaceManager.getWorkspaceIdForWindow(window),
      this.workspaceManager.getMonitorIndexForWindow(window),
    );
  }

  // Whether a key's tiles are not on screen.
  private isSuspended(workspaceId: number, monitorIndex: number): boolean {
    return this.focusMode.isActive(workspaceId, monitorIndex) || this.isNoTiling(workspaceId, monitorIndex);
  }

  private modeOf(workspaceId: number, monitorIndex: number): LayoutMode {
    if (this.focusMode.isActive(workspaceId, monitorIndex)) return "focus";
    return this.isNoTiling(workspaceId, monitorIndex) ? "none" : "tiling";
  }

  // Turns tiling off, or back on, on the focused window's workspace and
  // monitor (PR-15). The tree is left as it is, so the layout comes back.
  private toggleNoTiling(): void {
    const focused = this.tracker.getFocusedManaged();
    if (!focused) return;
    const workspaceId = this.workspaceManager.getWorkspaceIdForWindow(focused);
    const monitorIndex = this.workspaceManager.getMonitorIndexForWindow(focused);
    this.setScreenMode(workspaceId, monitorIndex, nextMode(this.modeOf(workspaceId, monitorIndex), "none"), "toggled");
  }

  // Puts a screen in a mode, as its shortcut does (PR-15), the top bar's
  // button (PR-70) or the configuration (PR-23). A screen put in focus mode
  // wants it until another mode is chosen: it enters at once if it can, and
  // otherwise tiles until it holds two tiled windows and one is focused, each
  // time it does.
  private setScreenMode(workspaceId: number, monitorIndex: number, mode: LayoutMode, reason: string): void {
    const workspace = this.workspaceAt(workspaceId);
    this.modes.setFocusWanted(workspace, monitorIndex, mode === "focus");
    const current = this.modeOf(workspaceId, monitorIndex);
    if (mode === current) return;
    this.log.debug("mode %s -> %s: workspace %d monitor %d (%s)", current, mode, workspaceId, monitorIndex, reason);
    if (current === "focus") this.focusMode.exit(workspaceId, monitorIndex, mode === "none" ? "tiling off" : reason);
    if (mode === "none") {
      this.turnTilingOff(workspaceId, monitorIndex);
    } else {
      this.modes.turnTilingOn(workspace, monitorIndex);
    }
    if (mode === "focus") {
      const focused = this.tracker.getFocusedManaged();
      if (focused && this.focusRefusal(workspaceId, monitorIndex, focused) === null) {
        this.enterFocus(workspaceId, monitorIndex, focused);
      } else {
        this.log.debug("focus mode wanted: workspace %d monitor %d", workspaceId, monitorIndex);
      }
    }
    this.requestRelayout();
  }

  private turnTilingOff(workspaceId: number, monitorIndex: number): void {
    this.modes.turnTilingOff(this.workspaceAt(workspaceId), monitorIndex);
    // A kept-maximized window is scattered with the rest, un-maximized.
    for (const window of extractWindows(this.model.treeFor(workspaceId, monitorIndex))) {
      this.cancelPendingUnmaximize(window);
      this.tracker.clearMaximized(window);
    }
  }

  // Whether the window's screen wants focus mode and is not in it.
  private awaitsFocus(window: MetaWindow | null): boolean {
    if (!window || !this.modes.hasFocusWanted() || !this.tracker.isManaged(window)) return false;
    const workspaceId = this.workspaceManager.getWorkspaceIdForWindow(window);
    const monitorIndex = this.workspaceManager.getMonitorIndexForWindow(window);
    return this.modes.wantsFocus(this.workspaceAt(workspaceId), monitorIndex) &&
      this.modeOf(workspaceId, monitorIndex) === "tiling";
  }

  // A screen that wants focus mode enters it as soon as it can, again after
  // it ended for want of windows (PR-23): checked at each relayout of the
  // active workspace, which follows
  // every window opening, moving or taking focus there.
  private enterWantedFocus(workspaceId: number): void {
    const focused = this.tracker.getFocusedManaged();
    if (!focused || this.workspaceManager.getWorkspaceIdForWindow(focused) !== workspaceId) return;
    const monitorIndex = this.workspaceManager.getMonitorIndexForWindow(focused);
    const workspace = this.workspaceAt(workspaceId);
    if (!this.modes.wantsFocus(workspace, monitorIndex)) return;
    // Already in it, or turned off: nothing to do.
    if (this.modeOf(workspaceId, monitorIndex) !== "tiling") return;
    if (this.focusRefusal(workspaceId, monitorIndex, focused) !== null) return;
    this.log.debug("focus mode: entering the wanted mode on workspace %d monitor %d", workspaceId, monitorIndex);
    this.enterFocus(workspaceId, monitorIndex, focused);
  }

  // Shows the top bar's button (PR-70) when its setting asks for it and the
  // screen is not locked, and takes it away otherwise.
  private syncPanel(): void {
    const want = this.started && (this.settings?.showPanelIndicator ?? false) && !this.lockGuard.isLocked();
    if (!want) {
      this.panel?.destroy();
      this.panel = null;
      return;
    }
    if (this.panel || !this.settings) return;
    const settings = this.settings;
    const host: PanelHost = {
      currentScreen: () => this.panelScreen(),
      modeOf: (workspaceId, monitorIndex) => this.modeOf(workspaceId, monitorIndex),
      wantsFocus: (workspaceId, monitorIndex) => this.modes.wantsFocus(this.workspaceAt(workspaceId), monitorIndex),
      setMode: (workspaceId, monitorIndex, mode) => this.setScreenMode(workspaceId, monitorIndex, mode, "top bar"),
      thumbnails: () => this.focusMode.shownThumbnails(),
      blacklist: () => settings.blacklist,
      setBlacklist: (entries) => { settings.blacklist = entries; },
    };
    this.panel = new PanelIndicator(host, settings.panelPlacement);
  }

  // The focused window's workspace and monitor, or the active workspace on
  // the pointer's monitor.
  private panelScreen(): { workspaceId: number; monitorIndex: number } {
    // Any window, tiled or not: the button is clicked on the panel, so the
    // pointer's monitor says nothing about a focused dialog or blacklisted
    // window.
    const focused = global.display.focus_window as MetaWindow | null | undefined;
    if (focused) {
      return {
        workspaceId: this.workspaceManager.getWorkspaceIdForWindow(focused),
        monitorIndex: this.workspaceManager.getMonitorIndexForWindow(focused),
      };
    }
    const monitorIndex = global.display.get_current_monitor?.() ?? 0;
    return {
      workspaceId: this.workspaceManager.getActiveWorkspaceId(),
      monitorIndex: Math.min(Math.max(0, monitorIndex), this.workspaceManager.getMonitorCount() - 1),
    };
  }

  // Applies the configured modes (PR-23) to the screens that are new or whose
  // configuration changed. A screen keeps a mode set by shortcut otherwise.
  // A screen is also new when its monitor moved to another index, taking its
  // focus mode along: plain tiling, which nobody chose for it, leaves that on.
  private applyConfiguredModes(reason: string, configChanged = false): void {
    if (!this.started || !this.settings) return;
    if (this.lockGuard.isLocked()) {
      this.pendingConfiguredModes = true;
      this.pendingConfigChanged ||= configChanged;
      return;
    }
    // What changed while locked is applied by the first pass that runs: a
    // pass without it would record the new modes and never apply them.
    configChanged ||= this.pendingConfigChanged;
    this.pendingConfiguredModes = false;
    this.pendingConfigChanged = false;
    const connectors = this.monitorConnectors();
    const screens = this.workspaceManager.getWorkspaces().flatMap((workspace, workspaceIndex) =>
      connectors.map((c, monitorIndex) => ({ workspace, workspaceIndex, monitorIndex, connectors: c })));
    const changes = this.configuredModes.sync(screens, this.settings.modeConfig, configChanged);
    for (const { screen, mode, isNew } of changes) {
      if (isNew && mode === "tiling" && this.modeOf(screen.workspaceIndex, screen.monitorIndex) === "focus") {
        // The flag under this index is of whichever monitor had it before.
        this.modes.setFocusWanted(screen.workspace, screen.monitorIndex, false);
        continue;
      }
      this.setScreenMode(screen.workspaceIndex, screen.monitorIndex, mode, `configured, ${reason}`);
    }
  }

  // Each monitor's connectors, by index: one, or several when mirrored.
  private monitorConnectors(): string[][] {
    const connectors: string[][] = Array.from({ length: this.workspaceManager.getMonitorCount() }, () => []);
    for (const logical of global.backend?.get_monitor_manager().get_logical_monitors() ?? []) {
      const index = logical.get_number();
      if (index >= 0 && index < connectors.length) {
        connectors[index] = logical.get_monitors().flatMap((m) => m.get_connector() ?? []);
      }
    }
    return connectors;
  }

  // Where each window of a key goes as tiling is turned off: the app's own
  // size, as a float takes it (PR-44), the focused one first and in the
  // middle, the rest around it, most recently used first.
  private scatterFrames(tree: TreeNode, workspaceId: number, monitorIndex: number): WindowFrame[] {
    const windows = this.focusMode.mostRecentFirst(extractWindows(tree).filter((w) =>
      this.tracker.isManaged(w) && !this.draggingWindows.has(w) && w.is_fullscreen?.() !== true));
    const focused = this.tracker.getFocused();
    if (focused && windows.includes(focused)) {
      windows.splice(windows.indexOf(focused), 1);
      windows.unshift(focused);
    }
    const inner = this.innerArea(this.workspaceManager.getWorkAreaForMonitor(workspaceId, monitorIndex));
    const rects = scatterRects(inner, windows.map((window) => {
      const { rect } = computeFloatFrame({
        workArea: inner,
        natural: this.naturalSizes.get(window) ?? null,
        fraction: this.settings?.floatDefaultFraction ?? DEFAULT_FLOAT_FRACTION,
      });
      const min = this.applier.minFrameSize(window);
      return { width: Math.max(rect.width, min.width), height: Math.max(rect.height, min.height) };
    }));
    return windows.map((window, i) => ({ window, ...rects[i] }));
  }

  // Toggles focus mode on the focused window's workspace and monitor.
  private toggleFocusMode(): void {
    const focused = this.tracker.getFocusedManaged();
    if (!focused) return;
    const workspaceId = this.workspaceManager.getWorkspaceIdForWindow(focused);
    const monitorIndex = this.workspaceManager.getMonitorIndexForWindow(focused);
    if (nextMode(this.modeOf(workspaceId, monitorIndex), "focus") === "tiling") {
      // Turned off by hand, the screen no longer wants it.
      this.modes.setFocusWanted(this.workspaceAt(workspaceId), monitorIndex, false);
      this.focusMode.exit(workspaceId, monitorIndex, "toggled");
      this.requestRelayout();
      return;
    }
    const refusal = this.focusRefusal(workspaceId, monitorIndex, focused);
    if (refusal !== null) {
      this.log.debug("focus mode: %s", refusal);
      return;
    }
    // On a screen configured for focus mode, turning it back on by hand makes
    // it want it again.
    if (this.isConfiguredForFocus(workspaceId, monitorIndex)) {
      this.modes.setFocusWanted(this.workspaceAt(workspaceId), monitorIndex, true);
    }
    this.enterFocus(workspaceId, monitorIndex, focused);
  }

  private isConfiguredForFocus(workspaceId: number, monitorIndex: number): boolean {
    const config = this.settings?.modeConfig;
    const connectors = this.monitorConnectors()[monitorIndex] ?? [];
    return config !== undefined && configuredMode(config, workspaceId, connectors) === "focus";
  }

  // Why focus mode cannot be entered on a screen around `window`, or null.
  private focusRefusal(workspaceId: number, monitorIndex: number, window: MetaWindow): string | null {
    const tree = this.model.treeFor(workspaceId, monitorIndex);
    if (!tree || !findLeaf(tree, window)) {
      return `${window.get_title?.() ?? "unknown"} is not tiled`;
    }
    // A fullscreen window stays over the whole monitor, out of the
    // relayout's reach, and would cover the thumbnails: the mode would be on,
    // with nothing of it on screen and the tiling shortcuts blocked.
    if (window.is_fullscreen?.() === true) {
      return `${window.get_title?.() ?? "unknown"} is fullscreen`;
    }
    // Counted as focusFrames counts them, so the mode is not entered only to
    // end again in its first relayout.
    if (extractVisibleWindows(tree).filter((w) => this.tracker.isManaged(w)).length < 2) {
      return `nothing to show as a thumbnail on monitor ${monitorIndex}`;
    }
    return null;
  }

  private enterFocus(workspaceId: number, monitorIndex: number, focused: MetaWindow): void {
    this.modes.turnTilingOn(this.workspaceAt(workspaceId), monitorIndex);
    this.focusMode.enter(workspaceId, monitorIndex, focused);
    // A maximized window is un-maximized into the centred frame (PR-57b):
    // the retile transition opened here takes the frame the relayout gives
    // it as its target. Never from inside apply().
    if (focused.maximized_horizontally || focused.maximized_vertically) {
      this.log.debug("focus mode: un-maximizing %s into the centred frame", focused.get_title?.() ?? "unknown");
      this.cancelPendingUnmaximize(focused);
      this.applier.unmaximizeForRetile(focused, "focus mode");
    }
    this.requestRelayout();
  }

  // A window became maximized or fullscreen. A thumbnail that does is
  // promoted, and keeps its maximize (PR-57b): it is focused, and focus is
  // focus mode's one path to promotion. Deferred to an idle, out of Mutter's
  // notify.
  private onWindowMaximized(window: MetaWindow): void {
    // A thumbnail, or a window hidden in a stack (PR-39): activating it
    // brings it forward through the focus path.
    const hidden = (): boolean => this.focusMode.isThumbnail(window) || this.stacks.isHidden(window);
    if (!hidden() || this.pendingThumbnailActivations.has(window)) return;
    const sourceId = GLib.idle_add(GLib.PRIORITY_DEFAULT, () => {
      this.pendingThumbnailActivations.delete(window);
      if (!this.started || !this.tracker.isManaged(window) || !hidden()) {
        return GLib.SOURCE_REMOVE;
      }
      this.log.debug("%s maximized while hidden, activating it", window.get_title?.() ?? "unknown");
      window.activate?.(global.get_current_time());
      return GLib.SOURCE_REMOVE;
    });
    this.pendingThumbnailActivations.set(window, sourceId);
  }

  private cancelThumbnailActivation(window: MetaWindow): void {
    const sourceId = this.pendingThumbnailActivations.get(window);
    if (sourceId === undefined) return;
    GLib.source_remove(sourceId);
    this.pendingThumbnailActivations.delete(window);
  }

  // A window has just joined the tree of a key (it opened there, or moved
  // there). In focus mode it is centred if it has focus, so focus never sits
  // on a window hidden behind a thumbnail; otherwise the next sync makes it a
  // thumbnail, at the end of the strip.
  private joinFocusMode(window: MetaWindow, workspaceId: number, monitorIndex: number, how: string): void {
    if (!this.focusMode.isActive(workspaceId, monitorIndex)) return;
    const focused = global.display.focus_window === window;
    if (focused) this.focusMode.setCentred(workspaceId, monitorIndex, window);
    this.log.debug(
      "focus mode: %s %s on monitor %d, %s",
      window.get_title?.() ?? "unknown", how, monitorIndex, focused ? "centred" : "a thumbnail",
    );
  }

  // The focus key pointing at the strip selects the thumbnail nearest the
  // centred window, and holds the keyboard until the selection ends
  // (PR-57c). Returns whether it did.
  private startSelection(focused: MetaWindow, direction: Direction): boolean {
    const workspaceId = this.workspaceManager.getWorkspaceIdForWindow(focused);
    const monitorIndex = this.workspaceManager.getMonitorIndexForWindow(focused);
    if (!this.focusMode.isActive(workspaceId, monitorIndex)) return false;
    const side = parseFocusSide(this.settings?.focusModeSide);
    if (direction !== towardStrip(side)) return false;
    const windows = this.focusMode.strip(workspaceId, monitorIndex);
    if (windows.length === 0) return false;
    // Computed now, not kept from the last sync: a thumbnail that just
    // closed leaves its slot until the next relayout.
    const layout = this.focusLayout(workspaceId, monitorIndex, windows.length);
    // Among the thumbnails shown: the strip may be scrolled (PR-57c).
    const shown = nearestSlot(side, layout.slots, layout.centred);
    if (shown < 0) return false;
    const index = Math.min(windows.length - 1, this.focusMode.scrollOffset(workspaceId, monitorIndex) + shown);
    if (!this.selectionGrab.begin()) return false;
    if (!this.focusMode.select(workspaceId, monitorIndex, windows[index])) {
      this.selectionGrab.end();
      return false;
    }
    return true;
  }

  // One of our shortcuts, pressed while a thumbnail is selected.
  private onSelectionKeybinding(name: string): void {
    const sel = this.focusMode.selected();
    if (!sel) {
      this.selectionGrab.end();
      return;
    }
    const side = parseFocusSide(this.settings?.focusModeSide);
    const [command, direction] = name.split("-") as [string, Direction | undefined];
    if (name === "toggle-focus-mode") {
      this.focusMode.clearSelection("toggle");
      this.toggleFocusMode();
      return;
    }
    if (command === "focus" && direction) {
      const windows = this.focusMode.strip(sel.workspaceId, sel.monitorIndex);
      const index = windows.indexOf(sel.window);
      if (index < 0) {
        this.focusMode.clearSelection("strip gone");
        return;
      }
      const next = step(side, index, windows.length, direction);
      if (next.kind === "end") this.focusMode.clearSelection("back to the centred window");
      else if (next.kind === "select") this.focusMode.select(sel.workspaceId, sel.monitorIndex, windows[next.index]);
      return;
    }
    // The swap shortcut aimed at the centred window swaps the selected
    // thumbnail with it, as Return does.
    if (command === "swap" && direction === awayFromStrip(side)) {
      this.promoteSelection();
      return;
    }
    this.log.debug("focus mode selection: %s does nothing here", name);
  }

  // Promotes the selected thumbnail, as a click does: the keyboard is
  // released first, so the activated window gets it.
  private promoteSelection(): void {
    const sel = this.focusMode.selected();
    this.focusMode.clearSelection("promoted");
    this.selectionGrab.end();
    sel?.window.activate?.(global.get_current_time());
  }

  // A click while a thumbnail is selected ends the selection; on a
  // thumbnail, it also promotes that one, as it would without a selection.
  private onSelectionClick(x: number, y: number): void {
    // Read before the selection ends, while the close button still shows.
    const closing = this.focusMode.closeButtonAt(x, y);
    this.focusMode.clearSelection("click");
    this.selectionGrab.end();
    if (closing) {
      closing.delete?.(global.get_current_time());
      return;
    }
    const window = this.focusMode.thumbnailAt(x, y);
    window?.activate?.(global.get_current_time());
  }

  // Layout commands do nothing on a key in focus mode: its tree is
  // suspended, and changing it would show on exit as a layout the user never
  // saw being made.
  private blockedByFocusMode(window: MetaWindow, command: string): boolean {
    const workspaceId = this.workspaceManager.getWorkspaceIdForWindow(window);
    const monitorIndex = this.workspaceManager.getMonitorIndexForWindow(window);
    if (!this.focusMode.isActive(workspaceId, monitorIndex)) return false;
    this.log.debug("%s: ignored, monitor %d is in focus mode", command, monitorIndex);
    return true;
  }

  // The commands that change the layout, or a window's place in it, do
  // nothing with tiling off either: the tiles they would change are not on
  // screen.
  private blockedByMode(window: MetaWindow, command: string): boolean {
    if (this.blockedByFocusMode(window, command)) return true;
    if (!this.isOnNoTilingKey(window)) return false;
    this.log.debug("%s: ignored, tiling is off", command);
    return true;
  }

  private isExcludedFromRelayout(window: MetaWindow): boolean {
    return (
      this.draggingWindows.has(window) ||
      (this.tracker.isKeptMaximized(window) && this.isMaximizedNonFloating(window))
    );
  }

  // The work counters and what is armed right now, for the scenario tests
  // (PR-67). Reads nothing from Mutter, so it costs next to nothing.
  debugWork(): WorkReport {
    const armed = (this.relayoutSourceId !== null ? 1 : 0)
      + this.pendingUnmaximize.size
      + this.pendingThumbnailActivations.size
      + (this.openingLaterId !== 0 ? 1 : 0)
      + this.applier.pendingSources()
      + this.deferredRaise.pendingSources()
      + this.dragController.pendingSources()
      + this.focusMode.pendingSources();
    return { work: { ...work }, pending: armed, traces: this.applier.pendingTraces() };
  }

  // Times every animation from now on, and returns those finished after
  // `since` (PR-68).
  debugAnimations(since: number): AnimationRecord[] {
    animationLog.metering = true;
    return animationsSince(since);
  }

  // The model as plain JSON, for the scenario tests (PR-59), which read it
  // through Shell Eval. Read-only, and cheap enough to poll.
  debugSnapshot(): Snapshot {
    const identify = (w: MetaWindow): WindowRef => ({
      id: Number(w.get_id?.() ?? -1),
      title: w.get_title?.() ?? "",
    });
    const trees: SnapshotTree[] = [];
    const tiles: SnapshotTile[] = [];
    for (const { workspaceId, monitorIndex } of this.model.keys()) {
      const tree = this.model.treeFor(workspaceId, monitorIndex);
      trees.push({ workspace: workspaceId, monitor: monitorIndex, tree: describeTree(tree, identify) });
      // With tiling off there are no target tiles.
      if (!tree || monitorIndex >= this.workspaceManager.getMonitorCount()) continue;
      if (this.isNoTiling(workspaceId, monitorIndex)) continue;
      const frames = (this.focusMode.isActive(workspaceId, monitorIndex)
        ? this.focusFrames(tree, workspaceId, monitorIndex, false)
        : null) ?? this.tileFrames(tree, workspaceId, monitorIndex);
      tiles.push(
        ...describeTiles(frames, workspaceId, monitorIndex, identify, (w) => this.isExcludedFromRelayout(w)),
      );
    }
    return {
      activeWorkspace: this.workspaceManager.getActiveWorkspaceId(),
      trees,
      tiles,
      floating: [...this.floating.getFloatingWindows().keys()].map(identify),
      focusMode: describeFocusMode(this.focusMode.describe(), identify),
      noTiling: this.modes.entries().map(({ workspace, monitor }) => ({
        workspace: this.workspaces.indexOf(workspace), monitor,
      })),
    };
  }

  // Warns when the model breaks its one-leaf-per-managed-window invariant. A
  // duplicate leaf hands one window two tiles (and, across monitors, a tug of
  // war between them); an orphan leaf holds a tile no window will ever fill.
  private auditModel(): void {
    const { duplicates, orphans } = this.model.audit((w) => this.tracker.isManaged(w));
    for (const { window, keys } of duplicates) {
      this.log.warn(
        "model invariant: %s has %d leaves (trees %s)",
        window.get_title?.() ?? "unknown", keys.length, keys.join(", "),
      );
    }
    for (const { window, key } of orphans) {
      this.log.warn(
        "model invariant: orphan leaf for unmanaged %s in tree %s",
        window.get_title?.() ?? "unknown", key,
      );
    }
  }

  // Warns once per burst when relayouts run faster than anything but a drag
  // could cause them: the signature of a feedback loop between placement and
  // onMoved.
  private noteRelayoutRate(): void {
    const now = GLib.get_monotonic_time();
    const windowStart = now - RELAYOUT_RATE_WINDOW_US;
    this.relayoutTimes = this.relayoutTimes.filter((t) => t > windowStart);
    this.relayoutTimes.push(now);
    if (this.relayoutTimes.length > RELAYOUT_RATE_LIMIT) {
      if (!this.relayoutRateWarned) {
        this.relayoutRateWarned = true;
        this.log.warn(
          "relayout storm: %d relayouts in the last second (feedback loop?)",
          this.relayoutTimes.length,
        );
      }
    } else {
      this.relayoutRateWarned = false;
    }
  }

  // Trees and focus mode are keyed by workspace index, which changes when an
  // earlier workspace goes or workspaces are reordered. Mutter has moved a
  // removed workspace's windows elsewhere by then (onMoved). Bookkeeping
  // only, so it runs on the lock screen too.
  private handleWorkspacesRenumbered(): void {
    const workspaces = this.workspaceManager.getWorkspaces();
    const indexOf = renumbering(this.workspaces, workspaces);
    this.workspaces = workspaces;
    this.model.renumberWorkspaces(indexOf);
    this.focusMode.renumberWorkspaces(indexOf);
    this.focusModeBeforeLock = this.focusModeBeforeLock.flatMap((info) => {
      const workspaceId = indexOf(info.workspaceId);
      return workspaceId === null ? [] : [{ ...info, workspaceId }];
    });
    this.modes.retain(workspaces);
    this.focusMode.onActiveWorkspaceChanged();
    // A new workspace takes its configured mode (PR-23).
    this.applyConfiguredModes("workspaces changed");
    this.requestRelayout();
  }

  private handleMonitorsChanged(): void {
    if (!this.started) return;

    // Defer rather than drop: a long lock can let DPMS blank outputs, firing
    // a genuine monitors-changed whose orphan collection below would collapse
    // every tree onto monitor 0 while the user cannot see it happen.
    // handleUnlocked() re-runs this once on the locked -> unlocked edge.
    if (this.lockGuard.isLocked()) {
      this.pendingMonitorsChanged = true;
      return;
    }

    const monitorCount = this.workspaceManager.getMonitorCount();
    this.log.info("monitors-changed: %d monitors", monitorCount);
    this.focusMode.clearSelection("monitors changed");
    this.modes.prune(monitorCount);
    // Phase 1: collect orphan windows from trees keyed to removed monitors,
    // preserving the depth-first order they appeared in within each dying tree
    // so the merge can place them in a stable, predictable sequence.
    const orphans: MetaWindow[] = [];
    const orphanSet = new Set<MetaWindow>();
    // A stack moves whole with the window it shows, its hidden members
    // following it rather than placed one by one (PR-39).
    const stackOf = new Map<MetaWindow, MetaWindow[]>();
    const followers = new Set<MetaWindow>();
    for (const k of this.model.keys()) {
      if (k.monitorIndex < monitorCount) continue;
      const tree = this.model.treeFor(k.workspaceId, k.monitorIndex);
      for (const leaf of stackLeaves(tree)) {
        stackOf.set(leaf.window, membersOf(leaf));
        for (const w of hiddenMembersOf(leaf)) followers.add(w);
      }
      if (tree) {
        for (const w of extractWindows(tree)) {
          orphans.push(w);
          orphanSet.add(w);
        }
      }
      this.model.deleteTree(k.workspaceId, k.monitorIndex);
    }

    // Phase 2: catch any other drift — windows whose current (ws, mon) no
    // longer matches the model entry they're stored in (e.g. signal ordering
    // around hot-plug). Treat them as orphans too. Skip floating windows —
    // they are intentionally absent from the model and must not be re-inserted.
    for (const window of this.tracker.getManagedWindows()) {
      // Not past first-frame: not in the model by design, not drift. onAdded
      // inserts it, and merging it here as well would give it two leaves.
      if (!this.tracker.isAdded(window)) continue;
      if (this.floating.isFloating(window)) continue;
      const ws = this.workspaceManager.getWorkspaceIdForWindow(window);
      const mon = this.workspaceManager.getMonitorIndexForWindow(window);
      if (this.model.contains(window, ws, mon)) continue;
      if (orphanSet.has(window)) continue;
      this.model.removeWindow(window);
      orphans.push(window);
      orphanSet.add(window);
    }

    // Phase 3: group orphans by their new (workspace, monitor), as assigned
    // by Mutter's reparenting, then merge each group into the target tree.
    const groups = new Map<string, { ws: number; mon: number; windows: MetaWindow[] }>();
    for (const window of orphans) {
      if (followers.has(window)) continue;
      const ws = this.workspaceManager.getWorkspaceIdForWindow(window);
      const mon = this.workspaceManager.getMonitorIndexForWindow(window);
      const key = `${ws}:${mon}`;
      let group = groups.get(key);
      if (!group) {
        group = { ws, mon, windows: [] };
        groups.set(key, group);
      }
      group.windows.push(window);
    }

    for (const { ws, mon, windows } of groups.values()) {
      const target = this.model.treeFor(ws, mon);
      const workArea = this.workspaceManager.getWorkAreaForMonitor(ws, mon);
      const merged = mergeOrphansIntoTree(target, windows, workArea, stackOf);
      this.model.setTree(ws, mon, merged);
      this.log.debug(
        "merged %d orphans into workspace %d monitor %d",
        windows.length, ws, mon,
      );
    }

    // Focus mode follows its windows (PR-57b): a state whose monitor is gone
    // moves to where its centred window was merged. Windows that left a
    // state's tree leave its strip at the relayout (prune, sync), and a
    // state left with fewer than two windows ends there; the slots re-fit to
    // the new work areas on their own.
    this.focusMode.rehome(monitorCount, (window) => ({
      workspaceId: this.workspaceManager.getWorkspaceIdForWindow(window),
      monitorIndex: this.workspaceManager.getMonitorIndexForWindow(window),
    }));

    // A monitor plugged in takes its configured mode (PR-23).
    this.applyConfiguredModes("monitors changed");
    this.requestRelayout();
  }

  // Runs once on the locked -> unlocked edge (LockGuard.onUnlocked), draining
  // whatever was suppressed while locked. Always routes through
  // handleMonitorsChanged() rather than a bare requestRelayout(): the
  // suppressed onMoved handler above can leave the model disagreeing with a
  // window's actual (workspace, monitor), and handleMonitorsChanged()'s
  // Phase 2 drift catch-all is what repairs that. Phase 1 is a no-op when no
  // monitor was actually removed, and the function already ends in a
  // requestRelayout().
  //
  // No re-check of the monitor count against what triggered
  // pendingMonitorsChanged: the read here is live, taken *after* the unlock
  // edge fires, so it already reflects reality at drain time -- there's
  // nothing stale to re-check. The remaining risk is a race between this
  // drain and DPMS restoring the outputs: if the drain ran first, Phase 1
  // would collapse trees onto monitor 0 with the later "outputs restored"
  // monitors-changed having nothing left to un-merge. In practice DPMS wakes
  // on first input, well before the password is typed, so the restore lands
  // while sessionMode is still locked -- suppressed and merged into this
  // same drain -- not after it.
  private handleUnlocked(): void {
    if (this.pendingRelayoutWhileLocked || this.pendingMonitorsChanged) {
      this.pendingRelayoutWhileLocked = false;
      this.pendingMonitorsChanged = false;
      this.log.debug("unlocked - draining deferred layout work");
      this.restoreFocusModeAfterUnlock();
      this.handleMonitorsChanged();
    }
    // After the restore, so a mode changed while locked has the last word.
    if (this.pendingConfiguredModes) this.applyConfiguredModes("unlocked");
  }

  // A window closed while the screen is locked leaves the focus mode saved
  // for unlock; a centred one is replaced by the first thumbnail.
  private forgetFromSavedFocusMode(window: MetaWindow): void {
    this.focusModeBeforeLock = this.focusModeBeforeLock.flatMap((info) => {
      const thumbnails = info.thumbnails.filter((w) => w !== window);
      if (info.centred !== window) return [{ ...info, thumbnails }];
      const [centred, ...rest] = thumbnails;
      return centred ? [{ ...info, centred, thumbnails: rest }] : [];
    });
  }

  // Re-enters focus mode where it was on before the lock, with the same
  // centred window and thumbnail order, minus windows that closed or moved
  // away meanwhile. Before handleMonitorsChanged, whose re-home moves a
  // state along with its windows if their monitor went away during the lock.
  private restoreFocusModeAfterUnlock(): void {
    const saved = this.focusModeBeforeLock;
    this.focusModeBeforeLock = [];
    for (const { workspaceId, monitorIndex, centred, thumbnails } of saved) {
      const tree = this.model.treeFor(workspaceId, monitorIndex);
      const members = tree ? extractVisibleWindows(tree).filter((w) => this.tracker.isManaged(w)) : [];
      if (!members.includes(centred) || members.length < 2) {
        this.log.debug("focus mode not restored on workspace %d monitor %d", workspaceId, monitorIndex);
        continue;
      }
      this.focusMode.enter(workspaceId, monitorIndex, centred, thumbnails.filter((w) => members.includes(w)));
    }
  }
}

// `size` centred over `over`, kept inside `area`.
function centredOver(over: WorkAreaRect, size: Size, area: WorkAreaRect): WorkAreaRect {
  const within = (at: number, start: number, room: number): number => Math.max(start, Math.min(at, start + room));
  return {
    x: within(Math.trunc(over.x + (over.width - size.width) / 2), area.x, area.width - size.width),
    y: within(Math.trunc(over.y + (over.height - size.height) / 2), area.y, area.height - size.height),
    width: size.width,
    height: size.height,
  };
}

// The motion of a relayout pass that gathers `pending` and `next` (PR-80):
// deliberate wins over quick, and "either" over nothing.
function gatherMotion(
  pending: MotionKind | "either" | null,
  next: MotionKind | "either",
): MotionKind | "either" {
  if (pending === "deliberate" || next === "deliberate") return "deliberate";
  if (pending === "quick" || next === "quick") return "quick";
  return "either";
}
