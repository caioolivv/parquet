// SPDX-License-Identifier: GPL-3.0-or-later

import GLib from "gi://GLib";

import { gettext as _ } from "resource:///org/gnome/shell/extensions/extension.js";

import { DragController, type RestInTile } from "../input/DragController.js";
import { KeyHold } from "../input/KeyHold.js";
import { ResizeHold } from "../input/ResizeHold.js";
import type { Size } from "../model/AppSizes.js";
import {
  describeFocusMode,
  describeTiles,
  describeTree,
  type Snapshot,
  type SnapshotTile,
  type SnapshotTree,
  type WindowRef,
} from "../model/DebugSnapshot.js";
import {
  computeFloatFrame,
  coversMostOfWorkArea,
  isStillAtPlacement,
  type SizeLimits,
} from "../model/FloatGeometry.js";
import { FloatingState, type FloatOrigin, type SavedFloating } from "../model/FloatingState.js";
import { type FocusLayout, parseFocusSide } from "../model/FocusLayout.js";
import * as Frames from "../model/Frames.js";
import { isCenteredOn } from "../model/Insertion.js";
import type { EditScope } from "../model/LayoutEdits.js";
import { LayoutModel, type SavedScreenTree } from "../model/LayoutModel.js";
import {
  copyTree,
  type Direction,
  extractWindows,
  findLeaf,
  findNearestFrame,
  flattenToFrames,
  hiddenMembersOf,
  insertBesideFocused,
  type LeafNode,
  membersOf,
  stackLeaves,
  type TreeNode,
} from "../model/LayoutTree.js";
import { Logger } from "../model/Logger.js";
import { rectToString } from "../model/Rect.js";
import { type FitEnv, fitInsertion, type InsertionFit } from "../model/Refit.js";
import { freeSlot } from "../model/Scatter.js";
import {
  animationLog,
  type AnimationRecord,
  animationsSince,
  work,
  type WorkReport,
} from "../model/Stats.js";
import { transientAncestor } from "../model/Transients.js";
import type {
  MetaWindow,
  SplitAxis,
  WindowFrame,
  WindowGrab,
  WindowId,
  WorkAreaRect,
} from "../model/types.js";
import { identifiersOf } from "../model/WindowRules.js";
import { animationsEnabled, type MotionKind } from "../placement/Animations.js";
import { centerInTile, isMaximized, maxFrameSize, minFrameSize } from "../placement/FrameFit.js";
import { LayoutApplier } from "../placement/LayoutApplier.js";
import { type Place, type Presized, SpawnPresize } from "../placement/SpawnPresize.js";
import { KeybindingRegistry, type Shortcut } from "../shell/Keybindings.js";
import { LockGuard } from "../shell/LockGuard.js";
import { PickService } from "../shell/PickService.js";
import type { Settings } from "../shell/Settings.js";
import { addWindowMenuItem, type WindowMenuItem } from "../shell/ShellPrivate.js";
import { dependsOnTitle, floatRule, isFramedChild, shouldTile } from "../shell/WindowFilter.js";
import { WindowHider } from "../shell/WindowHider.js";
import { WindowTracker } from "../shell/WindowTracker.js";
import { WorkspaceManager } from "../shell/WorkspaceManager.js";
import { FocusBorder } from "../ui/FocusBorder.js";
import { FocusMode, iconOverhang } from "../ui/FocusMode.js";
import { RulePicker } from "../ui/RulePicker.js";
import { Stacks } from "../ui/Stacks.js";
import { type StackStripEntry, StackStrips } from "../ui/StackStrip.js";
import * as Commands from "./Commands.js";
import { MaximizePolicy } from "./MaximizePolicy.js";
import { RelayoutSchedule } from "./RelayoutSchedule.js";
import { type SavedScreenModes, ScreenModes } from "./ScreenModes.js";

// Builds the extension's components and routes events between their owners.
// Sequences changes across screens and the relayout that takes the model's
// geometry to placement and the views.

const DEFAULT_FLOAT_FRACTION = 0.4;
// Mirrors the gschema default for focus-mode-thumbnail-size.
const DEFAULT_FOCUS_MODE_THUMBNAIL_SIZE = 120;

type MinFrame = { width: number; height: number };

// The Coordinator's owners' state as plain data: see snapshot().
export type SavedState = {
  trees: SavedScreenTree[];
  floating: SavedFloating;
  screenModes: SavedScreenModes;
  keptMaximized: WindowId[];
};

const DIRECTIONS: readonly Direction[] = ["left", "right", "up", "down"];

export class Coordinator {
  private readonly log = new Logger("Coordinator");
  private readonly floating = new FloatingState();
  // The float rules as last applied, to tell which were added.
  private floatRules: readonly string[] = [];
  private readonly tracker: WindowTracker;
  private readonly model = new LayoutModel();
  private readonly applier: LayoutApplier;
  private readonly workspaceManager = new WorkspaceManager();
  // Gives new windows their tile before they are first drawn.
  private readonly presize = new SpawnPresize({
    predict: (window, ahead): Place | null => this.predictTile(window, ahead),
    hasSibling: (window): boolean => this.hasSibling(window),
    rejected: (window, own): void => this.placeRejected(window, own),
  });
  private readonly keybindings = new KeybindingRegistry();
  private readonly unsubscribers: Array<() => void> = [];
  private readonly settings: Settings | undefined;

  private readonly relayouts = new RelayoutSchedule({
    relayout: (motion: MotionKind): void => this.performRelayout(motion),
    isLocked: (): boolean => this.lockGuard.isLocked(),
    isResizing: (): boolean => this.dragController.isResizing() || this.resizeHold.isMoving(),
  });
  private started = false;
  private readonly maximizePolicy: MaximizePolicy;
  private readonly dragController: DragController;
  // The shortcut held down, and what it does when it resizes.
  private readonly keyHold = new KeyHold();
  private readonly resizeHold: ResizeHold;
  private readonly commands: Commands.CommandHooks;
  private readonly lockGuard = new LockGuard();
  private readonly rulePicker: RulePicker;
  private readonly pickService: PickService;
  // Per-(workspace, monitor) focus mode. Owns hidden actors and their
  // clones, so it is torn down first on disable and on lock.
  private readonly focusMode: FocusMode;
  // Each screen's mode: tiling, tiling off or focus mode.
  private readonly screenModes: ScreenModes;
  // Every window actor the extension hides (focus mode, stacks).
  private readonly hider = new WindowHider();
  // Keeps the hidden members of every stack hidden.
  private readonly stacks = new Stacks(this.hider);
  // Takes our item out of the window menu.
  private removeMenuItem: (() => void) | null = null;
  // The windows with a tile of their own at the last relayout.
  private aloneInTile = new Set<MetaWindow>();
  // The strips of tabs along the top of stacks' tiles.
  private readonly stackStrips = new StackStrips({
    animationsEnabled,
    isAnimating: (window): boolean => this.applier.isAnimating(window),
    grabOn: (window): WindowGrab | null => this.dragController.grabOn(window),
    afterCommit: (window, ready): (() => void) | null => this.applier.afterCommit(window, ready),
    activeWorkspaceId: (): number => this.workspaceManager.getActiveWorkspaceId(),
    pressStack: (actor, leaf, clicked, event): void =>
      this.dragController.pressStack(actor, leaf, clicked, event),
    relayout: (): void => this.relayouts.request(),
  });
  // The ring around the focused window.
  private readonly focusBorder: FocusBorder;

  constructor(settings?: Settings) {
    this.settings = settings;
    this.tracker = new WindowTracker();
    this.focusBorder = new FocusBorder(
      {
        wantsBorder: (window): boolean => this.wantsFocusBorder(window),
        isTiledStackMember: (window): boolean => this.isTiledStackMember(window),
        isAnimating: (window): boolean => this.applier.isAnimating(window),
      },
      settings,
    );
    this.applier = new LayoutApplier({
      floating: this.floating,
      isManaged: (window): boolean => this.tracker.isManaged(window),
      requestRelayout: (): void => this.relayouts.request(),
      isDragging: (window): boolean => this.dragController.isDragging(window),
      isLaidOut: (window): boolean => !this.screenModes.isOnNoTilingKey(window),
    });
    this.focusMode = new FocusMode(
      {
        animationsEnabled,
        activeWorkspaceId: (): number => this.workspaceManager.getActiveWorkspaceId(),
        animateFrom: (window, rect): void => this.applier.animateFrom(window, rect),
        revealOnNextPlacement: (window): void => this.applier.revealOnNextPlacement(window),
        selectionEnded: (): void => this.screenModes.selectionEnded(),
        relayout: (): void => this.relayouts.request(),
      },
      this.hider,
    );
    this.maximizePolicy = new MaximizePolicy({
      tracker: this.tracker,
      workspaceManager: this.workspaceManager,
      floating: this.floating,
      relayouts: this.relayouts,
      isLocked: (): boolean => this.lockGuard.isLocked(),
      isNoTiling: (workspaceId, monitorIndex): boolean =>
        this.screenModes.isNoTiling(workspaceId, monitorIndex),
      isFocusMode: (workspaceId, monitorIndex): boolean => this.focusMode.isActive(workspaceId, monitorIndex),
      unmaximize: (window, motion): void => this.applier.unmaximizeForRetile(window, motion),
      isAnimating: (window): boolean => this.applier.isAnimating(window),
    });
    this.rulePicker = new RulePicker({
      thumbnails: (): ReturnType<FocusMode["shownThumbnails"]> => this.focusMode.shownThumbnails(),
      rules: (): string[] => settings?.floatList ?? [],
      setRules: (rules): void => {
        if (settings) settings.floatList = [...rules];
      },
      float: (window): void => {
        if (window.is_fullscreen()) return;
        // The new rule may have floated it already.
        if (!this.floating.isFloating(window)) {
          const thumbnail = this.focusMode.shownThumbnails().find((t) => t.window === window);
          if (thumbnail) this.applier.animateFrom(window, thumbnail.rect);
          this.toggleFloat(window);
          const rule = floatRule(window, settings?.floatList ?? []);
          if (rule && this.floating.isFloating(window)) this.floating.setRule(window, rule);
        }
        // The rule window had the focus, so another may be above it.
        if (this.floating.isFloating(window)) window.raise();
      },
      ended: (): void => this.pickService.ended(),
    });
    this.pickService = new PickService((): boolean => {
      if (this.lockGuard.isLocked() || this.rulePicker.busy) return false;
      this.rulePicker.start();
      return true;
    });
    this.screenModes = new ScreenModes({
      tracker: this.tracker,
      workspaceManager: this.workspaceManager,
      model: this.model,
      focusMode: this.focusMode,
      relayouts: this.relayouts,
      maximizePolicy: this.maximizePolicy,
      settings: this.settings,
      isLocked: (): boolean => this.lockGuard.isLocked(),
      pickWindow: (): void => this.rulePicker.start(),
      unmaximize: (window): void => this.applier.unmaximizeForRetile(window),
      nameOfAction: (action): string | null => this.keybindings.nameOfAction(action),
      focusLayout: (workspaceId, monitorIndex, thumbnails): FocusLayout =>
        this.focusLayout(workspaceId, monitorIndex, thumbnails),
      isHiddenInStack: (window): boolean => this.stacks.isHidden(window),
    });
    this.commands = {
      model: this.model,
      workspaceManager: this.workspaceManager,
      tracker: this.tracker,
      floating: this.floating,
      focusMode: this.focusMode,
      relayouts: this.relayouts,
      settings: this.settings,
      editScope: (workspaceId, window, afterDrop): EditScope =>
        this.editScope(workspaceId, window, afterDrop),
      shake: (window): void => this.applier.shake(window),
      tileMinSize: (window): MinFrame => this.tileMinSize(window),
      readFrame: (window): WorkAreaRect => this.readFrame(window),
      isNoTiling: (workspaceId, monitorIndex): boolean =>
        this.screenModes.isNoTiling(workspaceId, monitorIndex),
      isSuspended: (workspaceId, monitorIndex): boolean =>
        this.screenModes.isSuspended(workspaceId, monitorIndex),
      isOnNoTilingKey: (window): boolean => this.screenModes.isOnNoTilingKey(window),
      blockedByMode: (window, command): boolean => this.screenModes.blockedByMode(window, command),
      blockedByFocusMode: (window, command): boolean => this.screenModes.blockedByFocusMode(window, command),
      blockedByNoTiling: (window, command): boolean => this.screenModes.blockedByNoTiling(window, command),
      startSelection: (focused, direction): boolean => this.screenModes.startSelection(focused, direction),
      raise: (window): void => this.maximizePolicy.raise(window),
      moveFloating: (window, rect): void => {
        this.floating.setMoved(window, this.readFrame(window), rect);
        this.applier.placeFloating({ window, ...rect });
      },
      resizeFloating: (window, { frame, center }, held): void => {
        this.floating.setMoved(window, this.readFrame(window), frame, center);
        this.applier.placeFloating({ window, ...frame }, !held);
      },
      sizeLimits: (window): SizeLimits => ({ min: minFrameSize(window), max: maxFrameSize(window) }),
    };
    this.resizeHold = new ResizeHold(
      {
        canResize: (window, split): boolean =>
          !this.dragController.anyDragging() && Commands.canResize(this.commands, window, split),
        bound: (window, split, ratio): number => Commands.boundRatio(this.commands, window, split, ratio),
        move: (split, ratio): void => {
          this.model.moveSplit(split, ratio);
          // Not from idle: a release could land before it, and the windows
          // would then take the last step animated.
          this.relayouts.request({ immediate: true });
        },
        refused: (window): void => this.applier.shake(window),
      },
      this.keyHold,
    );
    this.dragController = new DragController({
      model: this.model,
      tracker: this.tracker,
      workspaceManager: this.workspaceManager,
      floating: this.floating,
      settings: this.settings,
      requestRelayout: (): void => this.relayouts.request(),
      animationsEnabled,
      endFollowingAnimation: (w: MetaWindow): void => this.applier.endFollowingAnimation(w),
      minFrameSize: (w: MetaWindow): MinFrame => this.tileMinSize(w),
      trySwap: (workspaceId: number, a: MetaWindow, b: MetaWindow): boolean =>
        this.model.trySwap(this.editScope(workspaceId, a, true), "drag swap", a, b),
      tryInsertNextTo: (
        workspaceId: number,
        window: MetaWindow,
        targetMon: number,
        target: MetaWindow,
        axis: SplitAxis,
        place: "before" | "after",
      ): boolean =>
        this.model.tryInsertNextTo(
          this.editScope(workspaceId, window, true),
          "drop",
          window,
          targetMon,
          target,
          axis,
          place,
        ),
      moveLeaf: (ws, window, mon, insertion): boolean =>
        this.model.tryMoveLeaf(this.editScope(ws, window, true), "drop stack", window, mon, insertion),
      stackLeafOnto: (ws, window, mon, target): boolean =>
        this.model.tryStackLeafOnto(this.editScope(ws, window, true), "drop stack", window, mon, target),
      stackOnto: (window: MetaWindow, target: MetaWindow): boolean =>
        Commands.stackOnto(this.commands, window, target, "drop", true),
      restInTile: (window, grabbedAt): RestInTile | null => this.restInTile(window, grabbedAt),
      isFocusMode: (workspaceId: number, monitorIndex: number): boolean =>
        this.focusMode.isActive(workspaceId, monitorIndex),
      isNoTiling: (workspaceId: number, monitorIndex: number): boolean =>
        this.screenModes.isNoTiling(workspaceId, monitorIndex),
      rehome: (w: MetaWindow): void => this.rehomeIfMoved(w),
      dropFree: (w: MetaWindow): void => this.dropFree(w),
      dropFloat: (w: MetaWindow): void => this.dropFloat(w),
    });
  }

  // `saved` is what snapshot() kept when the extension was last turned off,
  // to pick up from; without it, every window is tiled afresh.
  start(saved: SavedState | null): void {
    if (this.started) {
      return;
    }

    this.started = true;
    this.relayouts.start();

    if (this.settings) {
      this.keybindings.start(this.settings, this.bindings());
    }

    this.removeMenuItem = addWindowMenuItem((window) => this.floatMenuItem(window));

    this.floatRules = this.settings?.floatList ?? [];
    const initialWindows = this.workspaceManager.listAllWindows();
    this.log.info("starting, %d initial windows", initialWindows.length);
    this.tracker.start(initialWindows);
    this.presize.start();
    // Asked while the extension was off.
    this.resetAppSizes();
    if (saved) this.restore(saved);

    // Each window is inserted after the previous one on its monitor, so the
    // dwindle algorithm gives a sensible initial layout. Those restored
    // already have their place.
    const prevByKey = new Map<string, MetaWindow>();
    for (const window of this.tracker.getManagedWindows()) {
      if (this.model.leafOf(window) || this.floating.isFloating(window)) continue;
      const rule = floatRule(window, this.floatRules);
      if (rule) {
        // Open before the extension started, it floats where it is.
        if (!isMaximized(window) && !window.is_fullscreen()) {
          this.floating.setNaturalSize(window, this.readFrame(window));
        }
        this.floating.save(window, this.readFrame(window));
        this.floating.setRule(window, rule);
        continue;
      }
      const workspaceId = this.workspaceManager.getWorkspaceIdForWindow(window);
      const monitorIndex = this.workspaceManager.getMonitorIndexForWindow(window);
      const key = `${workspaceId}:${monitorIndex}`;
      const prev = prevByKey.get(key) ?? null;
      const workArea = this.workspaceManager.getWorkAreaForMonitor(workspaceId, monitorIndex);
      this.model.insertWindow(workspaceId, monitorIndex, window, prev, workArea);
      this.fitInserted("seed", workspaceId, monitorIndex, window);
      prevByKey.set(key, window);
    }

    this.unsubscribers.push(
      this.tracker.onAdded((window, ctx) => {
        this.dragController.interruptStackDrag();
        // Before the relayout, as for a window removed.
        this.keyHold.stop();
        const presized = this.presize.settle(window);
        this.captureNaturalSize(window, presized?.own ?? null);
        this.applier.noteArriving(window);
        this.relayouts.noteOpening(window);
        const rule = floatRule(window, this.floatRules);
        if (rule) {
          // Managed, but never entered the layout: it is floating from birth,
          // so there is no tile to come back to and nothing to re-tile around.
          // The float shortcut still works on it and inserts it into the layout.
          this.floating.save(window, this.readFrame(window));
          this.floating.setRule(window, rule);
          this.placeOnFloat(window, { byRule: true, rememberPlacement: false });
          this.log.info("floating by rule: %s", window.get_title() ?? "unknown");
          // One that has the focus got it before it was added, so the relayout
          // gives it its border. Syncing the border here instead could draw it
          // out of place for a frame when the window is leaving a maximize.
          this.relayouts.beforeNextPaint();
          return;
        }
        const workspaceId = this.workspaceManager.getWorkspaceIdForWindow(window);
        const monitorIndex = this.monitorToTileOn(window, presized);
        const workArea = this.workspaceManager.getWorkAreaForMonitor(workspaceId, monitorIndex);
        this.model.insertWindow(workspaceId, monitorIndex, window, ctx.focusAtCreation, workArea);
        this.fitInserted("open", workspaceId, monitorIndex, window);
        // With tiling off it stays where Mutter put it, on screen already as
        // far as the layout is concerned: tiling it later is an ordinary move.
        if (this.screenModes.isNoTiling(workspaceId, monitorIndex)) this.applier.noteShown(window);
        // In focus mode, the new window becomes the centered one, so its first
        // frame is the centered frame.
        this.screenModes.joinFocusMode(window, workspaceId, monitorIndex, "opened");
        // Applied synchronously, not from idle, so the window never paints at
        // its native size. A pre-sized window is at its tile already, so only
        // its neighbors' relayout waits, until just before the next paint.
        // See docs/mutter.md, "First frame and spawn".
        if (presized && this.isAtTile(window, workspaceId, monitorIndex)) this.relayouts.beforeNextPaint();
        else this.relayouts.request({ immediate: true, motion: "quick" });
      }),
    );

    this.unsubscribers.push(
      this.tracker.onRemoved((window) => {
        this.dragController.forget(window);
        // Before the relayout: the neighbours animate into the room.
        this.keyHold.stop();
        this.relayouts.forget(window);
        this.maximizePolicy.forget(window);
        this.screenModes.forget(window);
        this.floating.forget(window);
        // Its thumbnail goes; a closed centered window is replaced, or the
        // mode ends, at the relayout below (see focusFrames).
        this.focusMode.forget(window);
        this.stacks.forget(window);
        this.focusBorder.forget(window);
        this.hider.forget(window);
        this.applier.forget(window);
        this.model.removeWindow(window);
        // The border already follows the newly focused window, which may
        // still be hidden by a stack or focus mode until the relayout.
        // See docs/mutter.md, "Focus and keyboard grabs".
        const focused = this.tracker.getFocusedManaged();
        if (focused && this.hider.isHidden(focused)) this.relayouts.beforeNextPaint();
        else this.relayouts.request({ motion: "quick" });
      }),
    );

    this.unsubscribers.push(
      this.tracker.onMoved((window) => {
        const title = window.get_title() ?? "unknown";
        // DragController owns the model mutation during a drag and requests a
        // relayout on grab-op-end.
        if (this.dragController.isDragging(window)) {
          this.log.debug("onMoved %s: ignored, dragging", title);
          return;
        }
        // This handler re-inserts into another tree, not safe against a state
        // the user cannot see (docs/mutter.md, "Lock screen");
        // handleUnlocked() repairs real drift. A window moved while locked
        // keeps its kept-maximized membership until the policy releases it.
        if (this.lockGuard.isLocked()) {
          this.log.debug("onMoved %s: deferred, locked", title);
          this.relayouts.deferUntilUnlock();
          return;
        }
        // A moved maximized window re-tiles where it landed, whatever has focus,
        // so this is an exception to the focus-driven MaximizePolicy:
        // LayoutApplier.apply un-maximizes and places it once it is released.
        // Before the already-home check, which a hot-plug merge can reach
        // first by re-homing the model entry ahead of notify::main-monitor.
        this.maximizePolicy.release(window);
        // Already in the tree for where it now is: the normal case when our
        // own layout moves it across monitors, since the model is updated
        // first. Re-inserting would restructure that tree around the focused
        // window for nothing.
        if (!this.floating.isFloating(window)) {
          const ws = this.workspaceManager.getWorkspaceIdForWindow(window);
          const mon = this.workspaceManager.getMonitorIndexForWindow(window);
          if (this.model.contains(window, ws, mon)) {
            this.log.debug("onMoved %s: already in workspace %d monitor %d", title, ws, mon);
            // Re-apply once it has landed: the move was constrained against the
            // monitor it left. See docs/mutter.md, "Size and position changes".
            // The layout is unchanged, so the motion is left to whatever else
            // the pass gathers: a closing window passes here, then asks for a
            // quick one.
            this.relayouts.request({ motion: "either" });
            return;
          }
        }
        this.rehome(window);
        this.relayouts.request();
      }),
    );

    this.unsubscribers.push(
      this.tracker.onFocusChanged((newFocus) => {
        this.dragController.stackFocusChanged(newFocus);
        this.keyHold.focusChanged(newFocus);
        // A thumbnail's window got focus (click, Alt+Tab, dock, the app
        // itself): it becomes the centered window, so nobody types into one
        // they cannot see. Deferred to the relayout, not run inside the notify.
        if (this.focusMode.promote(newFocus)) this.relayouts.request();
        // Likewise a hidden window of a stack: it is the one shown.
        if (this.showInStack(newFocus, "focused")) this.relayouts.request();
        // A screen waiting for focus mode may now have what it needs.
        if (this.screenModes.awaitsFocus(newFocus)) this.relayouts.request();
        this.maximizePolicy.reconcile(newFocus);
        this.screenModes.refreshPanel();
      }),
    );

    this.unsubscribers.push(
      this.tracker.onMaximized((window) => {
        this.applier.cancelShake(window);
        this.screenModes.activateIfHidden(window);
      }),
    );

    this.unsubscribers.push(
      this.tracker.onUntrackedFocus((window) => {
        this.dragController.stackFocusChanged(window);
        // A dialog over a thumbnail's window sits over something nobody can
        // see: center that window so the user sees what the dialog belongs to.
        const ancestor = this.thumbnailAncestorOf(window);
        if (ancestor && this.focusMode.promote(ancestor)) {
          this.log.debug(
            "focus mode: %s's dialog %s took focus, promoting it",
            ancestor.get_title() ?? "unknown",
            window.get_title() ?? "unknown",
          );
          this.relayouts.request();
        }
        // Likewise a dialog of a window hidden in a stack shows that window.
        const hiddenAncestor = transientAncestor(window, (w) => this.stacks.isHidden(w));
        if (
          hiddenAncestor &&
          this.showInStack(hiddenAncestor, `its dialog ${window.get_title() ?? "unknown"} took focus`)
        ) {
          this.relayouts.request();
        }
        this.screenModes.refreshPanel();
      }),
    );

    this.unsubscribers.push(
      this.tracker.onMaximizeCleared((window) => {
        // Un-maximized by the window itself or by the maximize policy: re-tile
        // so it lands in the current layout, not Mutter's stale restored
        // frame, after the client's commit. See docs/mutter.md,
        // "Maximize and fullscreen".
        const workArea = this.workspaceManager.getWorkAreaForMonitor(
          this.workspaceManager.getWorkspaceIdForWindow(window),
          this.workspaceManager.getMonitorIndexForWindow(window),
        );
        this.applier.awaitUnmaximizeCommit(window, workArea);
        this.relayouts.request({ motion: this.maximizePolicy.motion() ?? "deliberate" });
      }),
    );

    this.unsubscribers.push(
      this.tracker.onFullscreenCleared((window) => {
        // Mutter restores the frame from before full screen, which may not be
        // the window's place in the layout now, and a thumbnail promoted by
        // going full screen would stay visible at its old frame. Re-placed
        // like an un-maximize, after the client's commit.
        const monitorIndex = this.workspaceManager.getMonitorIndexForWindow(window);
        const g = global.display.get_monitor_geometry(monitorIndex);
        this.applier.awaitUnmaximizeCommit(window, { x: g.x, y: g.y, width: g.width, height: g.height });
        // With tiling off it stays where Mutter restores it.
        const deferred = this.floating.takeDeferredPlacement(window);
        if (deferred && !this.screenModes.isOnNoTilingKey(window)) {
          this.placeOnFloat(window, { byRule: true });
        }
        this.relayouts.request();
      }),
    );

    this.unsubscribers.push(
      this.workspaceManager.onActiveWorkspaceChanged(() => {
        this.dragController.cancelStackDrag();
        this.applier.cancelShake();
        this.keyHold.stop();
        this.focusMode.clearSelection("workspace changed");
        this.focusMode.onActiveWorkspaceChanged();
        this.relayouts.request();
      }),
    );

    this.unsubscribers.push(
      this.workspaceManager.onWorkspacesRenumbered((indexOf, workspaces) =>
        this.handleWorkspacesRenumbered(indexOf, workspaces),
      ),
    );

    this.unsubscribers.push(
      this.workspaceManager.onMonitorsChanged(() => {
        this.dragController.cancelStackDrag();
        this.handleMonitorsChanged();
      }),
    );

    if (this.settings) {
      this.unsubscribers.push(this.settings.onChanged("float-list-wm-classes", () => this.applyFloatRules()));
      this.unsubscribers.push(this.settings.onChanged("reset-app-sizes", () => this.resetAppSizes()));
      this.unsubscribers.push(this.settings.onChanged("gap-inner", () => this.relayouts.request()));
      this.unsubscribers.push(this.settings.onChanged("gap-outer", () => this.relayouts.request()));
      for (const k of ["focus-mode-side", "focus-mode-thumbnail-size"]) {
        this.unsubscribers.push(this.settings.onChanged(k, () => this.relayouts.request()));
      }
      for (const k of ["default-layout-mode", "layout-mode-overrides"]) {
        this.unsubscribers.push(
          this.settings.onChanged(k, () => this.screenModes.applyConfigured("settings changed", true)),
        );
      }
      this.unsubscribers.push(
        this.settings.onChanged("show-panel-indicator", () => this.screenModes.syncPanel()),
      );
    }

    this.lockGuard.start();
    this.unsubscribers.push(this.lockGuard.onUnlocked(() => this.handleUnlocked()));
    // The top bar's button is gone while locked, and so is any pick.
    this.unsubscribers.push(this.lockGuard.onLocked(() => this.dragController.cancelStackDrag()));
    this.unsubscribers.push(this.lockGuard.onLocked(() => this.rulePicker.cancel()));
    this.unsubscribers.push(this.lockGuard.onLocked(() => this.screenModes.syncPanel()));
    this.unsubscribers.push(this.lockGuard.onUnlocked(() => this.screenModes.syncPanel()));
    // Nothing is left hidden behind the lock screen.
    this.unsubscribers.push(this.lockGuard.onLocked(() => this.screenModes.endFocusModeForLock()));
    this.unsubscribers.push(this.lockGuard.onLocked(() => this.focusBorder.sync()));
    this.unsubscribers.push(this.lockGuard.onLocked(() => this.applier.cancelShake()));
    this.unsubscribers.push(this.lockGuard.onLocked(() => this.keyHold.stop()));
    this.unsubscribers.push(this.lockGuard.onUnlocked(() => this.focusBorder.sync()));

    this.dragController.start();
    this.keyHold.start();
    this.applier.start();

    this.screenModes.start();
    this.focusBorder.start();
    this.pickService.start();
    // Restored, at once: disable() showed every hidden window (stacks, focus
    // mode), which would otherwise be drawn for a frame before an idle one.
    this.relayouts.request({ immediate: saved !== null });
  }

  // The state a user would notice losing, as plain data, for start() to pick
  // up when the shell turns the extension off and straight back on (see
  // docs/mutter.md, "Shell internals"). Taken before destroy(), which ends
  // focus mode.
  snapshot(): SavedState {
    const idOf = (window: MetaWindow): WindowId => window.get_stable_sequence();
    return {
      trees: this.model.snapshot(idOf),
      floating: this.floating.snapshot(idOf, (node) => this.model.holdsNode(node)),
      screenModes: this.screenModes.snapshot(idOf),
      keptMaximized: [...this.tracker.getKeptMaximized()].map(idOf),
    };
  }

  // Each owner takes back its part of `saved`, for the windows still
  // managed. A tree of a workspace or monitor that is gone is dropped, its
  // windows tiled afresh by start().
  private restore(saved: SavedState): void {
    const byId = new Map<WindowId, MetaWindow>();
    for (const window of this.tracker.getManagedWindows()) {
      if (this.tracker.isAdded(window)) byId.set(window.get_stable_sequence(), window);
    }
    const windowOf = (id: WindowId): MetaWindow | null => byId.get(id) ?? null;
    const monitorCount = this.workspaceManager.getMonitorCount();
    const workspaceCount = this.workspaceManager.getWorkspaces().length;
    this.model.restore(
      saved.trees.filter((t) => t.workspaceId < workspaceCount && t.monitorIndex < monitorCount),
      windowOf,
    );
    this.floating.restore(saved.floating, windowOf, (windows) => this.model.nodeHolding(windows));
    this.tracker.restoreKeptMaximized(saved.keptMaximized.flatMap((id) => windowOf(id) ?? []));
    // A window no longer where its tree is joins the tree of where it is.
    this.model.rehome(
      monitorCount,
      [...byId.values()].filter((w) => this.model.leafOf(w) !== null),
      (window) => ({
        workspaceId: this.workspaceManager.getWorkspaceIdForWindow(window),
        monitorIndex: this.workspaceManager.getMonitorIndexForWindow(window),
      }),
      (ws, mon) => this.workspaceManager.getWorkAreaForMonitor(ws, mon),
    );
    this.screenModes.restore(saved.screenModes, windowOf);
    this.log.info(
      "restored %d trees and %d floating windows",
      this.model.keys().length,
      this.floating.getFloatingWindows().size,
    );
  }

  // `resuming`: the extension is enabled again in the same turn, with a
  // snapshot() taken just before.
  destroy(resuming: boolean): void {
    if (!this.started) {
      return;
    }

    // First, while every actor and tree is still valid: focus mode shows its
    // hidden windows, destroys its clones, and its windows go back to their
    // tiles at once. Left at the centered frame they share, they would all
    // overlap once the extension is off. Not while locked: no geometry is
    // written behind the lock screen, and locking already ended the mode. Not
    // when resuming either: the windows would be drawn at their tiles before
    // focus mode, restored, brought them back.
    this.screenModes.endSelection("disabled");
    this.endFocusModeForDisable(resuming);
    this.screenModes.destroy();
    this.rulePicker.destroy();
    // After the pick, whose end it reports.
    this.pickService.destroy();
    // Nothing may stay hidden once the extension is gone: a stack's members
    // are shown at its tile, on top of each other.
    this.dragController.cancelStackDrag();
    this.stackStrips.destroy();
    this.focusBorder.destroy();
    this.stacks.destroy();
    this.hider.destroy();

    this.started = false;
    this.relayouts.destroy();
    this.log.info("stopping");

    this.dragController.destroy();
    this.keybindings.destroy();
    this.removeMenuItem?.();
    this.removeMenuItem = null;
    this.keyHold.destroy();
    this.lockGuard.destroy();

    while (this.unsubscribers.length > 0) {
      const unsubscribe = this.unsubscribers.pop();
      if (unsubscribe) {
        unsubscribe();
      }
    }

    this.presize.destroy();
    this.tracker.destroy();
    this.workspaceManager.destroy();
    this.model.clear();
    this.floating.clear();
    this.maximizePolicy.destroy();
    this.applier.destroy();
  }

  // Records the frame the app asked for, before the first relayout overwrites
  // it with a tile: the closest thing to a preferred size. Ones that spawn
  // maximized or full screen are skipped, falling through to the fraction
  // default at float time. For a
  // pre-sized window `own` is the size its app would have picked.
  private captureNaturalSize(window: MetaWindow, own: Size | null): void {
    if (window.maximized_horizontally || window.maximized_vertically || window.is_fullscreen()) return;

    const frame = window.get_frame_rect();
    if (frame.width <= 0 || frame.height <= 0) return;

    const { width, height } = own ?? frame;
    this.floating.setNaturalSize(window, { x: frame.x, y: frame.y, width, height });
    if (!own) this.presize.learn(window, { width, height });
    this.log.debug(
      "float-geometry: captured natural size for %s: %dx%d%s",
      window.get_title() ?? "unknown",
      width,
      height,
      own ? " (its app's)" : "",
    );
  }

  // Only for a window the layout has added: a new window is focused before
  // its first frame, and one floated then would be tiled at the add while
  // marked floating, or kept floating after it was dropped.
  toggleFloat(window: MetaWindow): void {
    if (!this.tracker.isAdded(window)) return;
    if (this.screenModes.blockedByNoTiling(window, "float")) return;
    if (this.floating.isFloating(window)) this.unfloat(window);
    else this.float(window);
    this.relayouts.request();
  }

  // "Float" in a title bar's menu, the shortcut's action on that window.
  private floatMenuItem(window: MetaWindow): WindowMenuItem | null {
    if (!this.tracker.isManaged(window) || !this.tracker.isAdded(window)) return null;
    return {
      label: _("Float"),
      checked: this.floating.isFloating(window),
      // toggleFloat() would do nothing with tiling off, and a full-screen
      // window has no place to float to.
      sensitive: !window.is_fullscreen() && !this.screenModes.isOnNoTilingKey(window),
      activate: (): void => this.toggleFloat(window),
    };
  }

  // A rule added floats the open windows it matches, as if by hand; one removed
  // tiles again those it floated, unless another rule still does.
  private applyFloatRules(): void {
    const rules = this.settings?.floatList ?? [];
    const added = rules.filter((rule) => !this.floatRules.includes(rule));
    this.floatRules = rules;
    // The last floated goes back first, undoing the float it can; an earlier
    // one whose sibling was rebuilt goes by geometry.
    for (const [window, rule] of this.floating.ruled().reverse()) {
      if (rules.includes(rule)) continue;
      const other = floatRule(window, rules);
      if (other) this.floating.setRule(window, other);
      else this.unfloat(window);
    }
    this.floatByRules(
      this.tracker.getManagedWindows().filter((w) => this.tracker.isAdded(w) && !this.floating.isFloating(w)),
      added,
    );
    this.relayouts.request();
  }

  // Unlike the shortcut this reaches windows that must not be moved now: on a
  // screen with tiling off, full screen or being dragged, they only leave the
  // layout.
  private floatByRules(windows: MetaWindow[], added: readonly string[]): void {
    const thumbnails = new Map(this.focusMode.shownThumbnails().map((t) => [t.window, t.rect]));
    const moved: MetaWindow[] = [];
    for (const window of global.display.sort_windows_by_stacking(windows)) {
      const rule = floatRule(window, added);
      if (!rule) continue;
      const fullscreen = window.is_fullscreen();
      const stays =
        fullscreen || this.dragController.isDragging(window) || this.screenModes.isOnNoTilingKey(window);
      this.leaveLayout(window);
      this.floating.setRule(window, rule);
      if (fullscreen) this.floating.deferPlacement(window);
      // Not moved: removing the rule finds it untouched and puts it back.
      if (stays) this.floating.setPlacement(window, this.readFrame(window));
      else moved.push(window);
    }
    // The topmost takes the middle, as when tiling is turned off.
    for (const window of [...moved].reverse()) {
      const from = thumbnails.get(window);
      if (from) this.applier.animateFrom(window, from);
      this.placeOnFloat(window, { byRule: true });
    }
    for (const window of moved) window.raise();
  }

  // Takes `window` out of the layout and centers it. The frame saved to come
  // back to is its tile, not its frame: a maximized window's frame is the
  // whole work area, which says nothing about where it belongs, so maximize,
  // float and un-float is a round trip like any other.
  private float(window: MetaWindow): void {
    this.leaveLayout(window);
    this.placeOnFloat(window);
  }

  private leaveLayout(window: MetaWindow): void {
    this.floating.save(window, this.tileFrameOf(window) ?? this.readFrame(window));
    this.floating.rememberOrigin(
      window,
      this.model.treeFor(
        this.workspaceManager.getWorkspaceIdForWindow(window),
        this.workspaceManager.getMonitorIndexForWindow(window),
      ),
    );
    this.model.removeWindow(window);
    this.log.info("floating: %s", window.get_title() ?? "unknown");
  }

  // Puts `window` back in the layout. A float still where it was centered
  // carries no intent, so it returns to the tree position it left (its saved
  // tile may no longer name that sibling). A float the user moved, or one
  // maximized when floated, re-tiles where it is.
  private unfloat(window: MetaWindow): void {
    // Where it was sent, if the client has yet to follow. Read first:
    // unfloat() forgets it.
    const liveFrame = this.floating.standsAt(window, this.readFrame(window));
    const record = this.floating.unfloat(window);
    const saved = record?.frame ?? null;
    const workspaceId = this.workspaceManager.getWorkspaceIdForWindow(window);
    const monitorIndex = this.workspaceManager.getMonitorIndexForWindow(window);
    const workArea = this.workspaceManager.getWorkAreaForMonitor(workspaceId, monitorIndex);
    const placed = record?.placement ?? null;
    const untouched = placed !== null && isStillAtPlacement(placed, liveFrame);
    const savedIsUsable = saved !== null && !coversMostOfWorkArea(saved, workArea);
    const usePreFloat = untouched && savedIsUsable;
    const floatFrame = usePreFloat && saved ? saved : liveFrame;
    this.log.debug(
      "float-geometry: un-float %s — placed=%s live=%s saved=%s untouched=%s savedUsable=%s -> %s",
      window.get_title() ?? "unknown",
      placed ? rectToString(placed) : "none",
      rectToString(liveFrame),
      saved ? rectToString(saved) : "none",
      String(untouched),
      String(savedIsUsable),
      usePreFloat ? "pre-float" : "live",
    );
    const origin = record?.origin ?? null;
    const restored =
      usePreFloat && origin !== null && this.restoreToFloatOrigin(workspaceId, monitorIndex, window, origin);
    if (!restored) {
      this.model.insertAt(workspaceId, monitorIndex, window, floatFrame, workArea);
      this.fitInserted("un-float", workspaceId, monitorIndex, window);
    }
    // In focus mode it is centered if it has the focus, a thumbnail otherwise.
    this.screenModes.joinFocusMode(window, workspaceId, monitorIndex, "un-floated");
    this.log.info(
      "re-tiled: %s (%s)",
      window.get_title() ?? "unknown",
      restored
        ? "restored to its original tree position"
        : `anchored on ${usePreFloat ? "pre-float" : "live"} frame`,
    );
  }

  // Puts `window` back where it sat before it floated. Returns false when
  // what it went back beside has left the tree (it closed, or the window is
  // un-floating onto another monitor): the caller then places it by geometry.
  private restoreToFloatOrigin(
    workspaceId: number,
    monitorIndex: number,
    window: MetaWindow,
    origin: FloatOrigin,
  ): boolean {
    if (!this.model.restoreOrigin(workspaceId, monitorIndex, window, origin)) return false;
    if (origin.kind === "stack") {
      this.log.debug(
        "float-geometry: restore %s into its stack at %d (%s)",
        window.get_title() ?? "unknown",
        origin.index,
        origin.shown ? "shown" : "hidden",
      );
    } else {
      this.log.debug(
        "float-geometry: restore %s beside its original sibling -> split %s/%s at %s",
        window.get_title() ?? "unknown",
        origin.axis,
        origin.place,
        origin.ratio.toFixed(2),
      );
    }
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

  // Copies field by field: a spread of Mutter's rectangle is an empty object.
  // See docs/mutter.md, "Window properties".
  private readFrame(window: MetaWindow): WorkAreaRect {
    const rect = window.get_frame_rect();
    return { x: rect.x, y: rect.y, width: rect.width, height: rect.height };
  }

  // Centers a just-floated window on its own monitor, at the size its app
  // opened it at if known, otherwise a fraction of the work area: its tile's
  // geometry would almost always need a move and a resize. No gaps: a
  // centered window has no neighbors to be spaced from. One a rule floats
  // takes the next place around the center when another float is there.
  private placeOnFloat(
    window: MetaWindow,
    options?: { byRule?: boolean; rememberPlacement?: boolean },
  ): void {
    this.maximizePolicy.release(window);
    const rect = this.floatFrame(window, options?.byRule === true);
    // Lets un-float tell a window still where it was put from one the user
    // moved. One floating from birth has no tile to go back to, so it keeps
    // none and always re-tiles where it is.
    if (options?.rememberPlacement !== false) {
      this.floating.setPlacement(window, rect);
    }
    this.floating.setHeading(window, this.readFrame(window), rect);
    this.applier.placeFloating({ window, ...rect });
  }

  // Where floating `window` puts it: centered on its monitor, at the size its
  // app opened it at when that is known.
  private floatFrame(window: MetaWindow, avoidOthers: boolean): WorkAreaRect {
    const workspaceId = this.workspaceManager.getWorkspaceIdForWindow(window);
    const monitorIndex = this.workspaceManager.getMonitorIndexForWindow(window);
    const workArea = this.workspaceManager.getWorkAreaForMonitor(workspaceId, monitorIndex);
    const { rect: centered, source } = computeFloatFrame({
      workArea,
      natural: this.floating.naturalSize(window),
      fraction: DEFAULT_FLOAT_FRACTION,
      min: minFrameSize(window),
    });
    const rect = avoidOthers
      ? freeSlot(workArea, centered, this.floatsBeside(window, workspaceId, monitorIndex))
      : centered;

    this.log.debug(
      "float-geometry: %s -> %dx%d+%d+%d (%s)",
      window.get_title() ?? "unknown",
      rect.width,
      rect.height,
      rect.x,
      rect.y,
      source,
    );
    return rect;
  }

  // The frames of the other floating windows seen on a screen.
  private floatsBeside(window: MetaWindow, workspaceId: number, monitorIndex: number): WorkAreaRect[] {
    return [...this.floating.getFloatingWindows().keys()]
      .filter(
        (other) =>
          other !== window &&
          !other.minimized &&
          !isMaximized(other) &&
          this.workspaceManager.getWorkspaceIdForWindow(other) === workspaceId &&
          this.workspaceManager.getMonitorIndexForWindow(other) === monitorIndex,
      )
      .map((other) => this.floating.standsAt(other, this.readFrame(other)));
  }

  // The nearest window up `window`'s transient chain that is a focus-mode
  // thumbnail.
  private thumbnailAncestorOf(window: MetaWindow): MetaWindow | null {
    return transientAncestor(window, (w) => this.focusMode.isThumbnail(w));
  }

  // What each of the shortcuts does, by its name in the schema, less the
  // "keybinding-" prefix. The directional ones are `<command>-<direction>`,
  // which a thumbnail selection reads back (ScreenModes.onSelectionKeybinding).
  private bindings(): Record<string, Shortcut> {
    const c = this.commands;
    const bindings: Record<string, Shortcut> = {
      "toggle-focus-mode": () => this.screenModes.toggleFocusMode(),
      "toggle-no-tiling": () => this.screenModes.toggleNoTiling(),
      "toggle-float": () => {
        const focused = this.tracker.getFocusedManaged();
        if (focused) this.toggleFloat(focused);
      },
      "stack-next": () => Commands.cycleFocusedStack(c, 1),
      "stack-prev": () => Commands.cycleFocusedStack(c, -1),
      // Still named for the axis toggle it replaced, so custom bindings keep working.
      "toggle-orientation": () => Commands.rotateFocused(c),
    };
    const directional = {
      focus: Commands.focusInDirection,
      swap: Commands.swapInDirection,
      stack: Commands.stackInDirection,
    };
    for (const [command, run] of Object.entries(directional)) {
      for (const direction of DIRECTIONS) bindings[`${command}-${direction}`] = (): void => run(c, direction);
    }
    // Any other command ends a held shortcut: it may move what that was moving.
    for (const [name, run] of Object.entries(bindings)) {
      if (typeof run !== "function") continue;
      bindings[name] = (): void => {
        this.keyHold.stop();
        run();
      };
    }
    for (const direction of DIRECTIONS) {
      const name = `move-${direction}`;
      bindings[name] = {
        // Autorepeat moves a tile again, as it does with the other commands.
        autorepeat: true,
        press: (modifiers, repeated): void => {
          if (!repeated) this.keyHold.stop();
          const float = Commands.moveInDirection(c, direction, repeated);
          if (!float) return;
          const repeat = Commands.floatRepeat(c, float, direction);
          this.keyHold.begin(name, float, modifiers, {
            tick: (heldMs) => !this.dragController.anyDragging() && repeat(heldMs),
          });
        },
        release: (): void => this.keyHold.release(name),
      };
    }
    for (const direction of DIRECTIONS) {
      const name = `resize-${direction}`;
      bindings[name] = {
        press: (modifiers): void => {
          this.keyHold.stop();
          const resize = Commands.resizeInDirection(c, direction);
          if (!resize) return;
          if ("split" in resize) {
            this.resizeHold.begin(name, resize, modifiers);
            return;
          }
          const carryOn = Commands.floatResizeHold(c, resize);
          this.keyHold.begin(name, resize.window, modifiers, {
            tick: (heldMs) => !this.dragController.anyDragging() && carryOn(heldMs),
          });
        },
        release: (): void => this.keyHold.release(name),
      };
    }
    return bindings;
  }

  // Makes `window` the one its stack shows, if it is hidden in one:
  // focus reached it (Alt+Tab, the dock, a click on its thumbnail, the app
  // itself), so nobody types into a window they cannot see. On a key in
  // focus mode it is also the centered window. The caller requests the
  // relayout that shows it. Returns whether anything changed.
  private showInStack(window: MetaWindow, why: string): boolean {
    if (!this.model.showInStack(window)) return false;
    this.log.debug("stack: shows %s (%s)", window.get_title() ?? "unknown", why);
    const workspaceId = this.workspaceManager.getWorkspaceIdForWindow(window);
    const monitorIndex = this.workspaceManager.getMonitorIndexForWindow(window);
    if (this.focusMode.isActive(workspaceId, monitorIndex))
      this.focusMode.setCentered(workspaceId, monitorIndex, window);
    return true;
  }

  // The trees of `workspaceId`, for an edit the user asked for.
  private editScope(workspaceId: number, window: MetaWindow, afterDrop = false): EditScope {
    return {
      workspaceId,
      monitorCount: this.workspaceManager.getMonitorCount(),
      workAreaFor: (m) => this.workspaceManager.getWorkAreaForMonitor(workspaceId, m),
      fit: this.fitEnv(),
      onRefused: () => this.applier.shake(window, afterDrop),
    };
  }

  private fitEnv(): FitEnv {
    return {
      minSize: (w) => this.tileMinSize(w),
      gapInner: this.settings?.gapInner ?? 0,
      gapOuter: this.settings?.gapOuter ?? 0,
    };
  }

  // Makes room for `window`, just inserted into the (workspace, monitor) tree,
  // and for the window whose tile it split: see fitInsertion. Call
  // after every automatic insert, before the relayout. A no-op when the
  // window is not in that tree or everything already fits.
  //
  // Automatic means the layout chose the tile: a new window, the seed at
  // enable(), a re-home, an un-float. The re-home and the un-float pick a
  // side from where the window is (LayoutModel.insertAt), and the flip may still
  // stack it: nothing showed the user that side, and a window that fits
  // stacked beats one drawn over its neighbor. A drop or a keyboard move,
  // whose side the user chose, goes through tryInsertNextTo instead, which
  // never flips and refuses what cannot fit.
  private fitInserted(what: string, workspaceId: number, monitorIndex: number, window: MetaWindow): void {
    const root = this.model.treeFor(workspaceId, monitorIndex);
    const leaf = root ? findLeaf(root, window) : null;
    if (!leaf) return;
    const workArea = this.workspaceManager.getWorkAreaForMonitor(workspaceId, monitorIndex);
    const result = this.model.fitInserted(workspaceId, monitorIndex, leaf, workArea, this.fitEnv());
    this.logFit(what, window, monitorIndex, leaf, result);
  }

  // fitInserted on a copy of a tree, which the layout does not hold.
  private fitInsertedInto(
    what: string,
    root: TreeNode,
    workspaceId: number,
    monitorIndex: number,
    window: MetaWindow,
  ): void {
    const leaf = findLeaf(root, window);
    if (!leaf) return;
    const workArea = this.workspaceManager.getWorkAreaForMonitor(workspaceId, monitorIndex);
    this.logFit(what, window, monitorIndex, leaf, fitInsertion(root, leaf, workArea, this.fitEnv()));
  }

  private logFit(
    what: string,
    window: MetaWindow,
    monitorIndex: number,
    leaf: LeafNode,
    result: InsertionFit,
  ): void {
    if (result === "fits") return;
    const parent = leaf.parent;
    const outcome = {
      refit: "splits refit to fit minimum sizes",
      flipped: "split flipped to fit minimum sizes",
      overflows: "no split position or axis fits every minimum size",
    }[result];
    this.log.debug(
      "%s %s (monitor %d): %s%s",
      what,
      window.get_title() ?? "unknown",
      monitorIndex,
      outcome,
      parent ? `, its split now ${parent.axis} at ${parent.ratio.toFixed(3)}` : "",
    );
  }

  // The tile `window`, which has not drawn yet, will get at its first frame,
  // or null. Worked out on a copy of its tree; `ahead` are windows opening at
  // the same time that will be in the layout before it, so two opened
  // together get different tiles.
  private predictTile(window: MetaWindow, ahead: MetaWindow[]): Place | null {
    if (!this.started || this.lockGuard.isLocked() || !this.willTile(window)) return null;
    const workspaceId = this.workspaceManager.getWorkspaceIdForWindow(window);
    const monitorIndex = this.openingMonitor(window);
    if (workspaceId !== this.workspaceManager.getActiveWorkspaceId()) return null;
    if (this.screenModes.isSuspended(workspaceId, monitorIndex)) return null;
    const workArea = this.workspaceManager.getWorkAreaForMonitor(workspaceId, monitorIndex);
    const current = this.model.treeFor(workspaceId, monitorIndex);
    let tree = current ? copyTree(current) : null;
    const before = ahead.filter(
      (w) =>
        this.willTile(w) &&
        this.openingMonitor(w) === monitorIndex &&
        this.workspaceManager.getWorkspaceIdForWindow(w) === workspaceId,
    );
    for (const next of [...before, window]) {
      tree = insertBesideFocused(tree, next, this.tracker.focusAtCreationOf(next), workArea);
      this.fitInsertedInto("predict", tree, workspaceId, monitorIndex, next);
    }
    const frame = tree
      ? this.tileFrames(tree, workspaceId, monitorIndex).find((f) => f.window === window)
      : undefined;
    if (!frame) return null;
    const tile = {
      x: Math.trunc(frame.x),
      y: Math.trunc(frame.y),
      width: Math.max(1, Math.trunc(frame.width)),
      height: Math.max(1, Math.trunc(frame.height)),
    };
    return { tile, monitorIndex };
  }

  // Whether a window that is still opening will be tiled, as far as can be
  // told: its title, which a rule may look at, can still change.
  private willTile(window: MetaWindow): boolean {
    return (
      shouldTile(window) && !floatRule(window, this.floatRules) && !dependsOnTitle(window, this.floatRules)
    );
  }

  // The monitor a window will open on, which Mutter has not decided yet. See
  // docs/mutter.md, "First frame and spawn".
  private openingMonitor(window: MetaWindow): number {
    const frame = this.readFrame(window);
    if (frame.width > 0 && (frame.x !== 0 || frame.y !== 0)) {
      const x = frame.x + frame.width / 2;
      const y = frame.y + frame.height / 2;
      for (let m = 0; m < this.workspaceManager.getMonitorCount(); m += 1) {
        const g = global.display.get_monitor_geometry(m);
        if (x >= g.x && x < g.x + g.width && y >= g.y && y < g.y + g.height) return m;
      }
    }
    return global.display.get_current_monitor();
  }

  private resetAppSizes(): void {
    const settings = this.settings;
    if (!settings?.resetAppSizes) return;
    this.presize.forget(() => {
      settings.resetAppSizes = false;
    });
  }

  // The monitor a window that has just opened is tiled on. One given a tile
  // at a monitor's edge, but wider than it, can be mostly over the next
  // monitor: it still belongs where its tile is. One that maximized meanwhile
  // is not at its tile, so it is wherever it is.
  private monitorToTileOn(window: MetaWindow, presized: Presized | null): number {
    const live = this.workspaceManager.getMonitorIndexForWindow(window);
    if (!presized || window.maximized_horizontally || window.maximized_vertically || window.is_fullscreen())
      return live;
    return presized.monitorIndex < this.workspaceManager.getMonitorCount() ? presized.monitorIndex : live;
  }

  private hasSibling(window: MetaWindow): boolean {
    const app = identifiersOf(window)[0];
    return this.tracker
      .getManagedWindows()
      .some((w) => w !== window && this.tracker.isAdded(w) && identifiersOf(w)[0] === app);
  }

  // A pre-sized window that is not tiled after all: nothing else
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
      fraction: DEFAULT_FLOAT_FRACTION,
      min: minFrameSize(window),
    });
    const parent = window.get_transient_for();
    const at = parent ? centeredOver(this.readFrame(parent), rect, workArea) : rect;
    window.move_resize_frame(false, at.x, at.y, at.width, at.height);
  }

  // Whether the window's frame is the tile the layout has for it.
  private isAtTile(window: MetaWindow, workspaceId: number, monitorIndex: number): boolean {
    if (this.screenModes.isSuspended(workspaceId, monitorIndex)) return false;
    const tree = this.model.treeFor(workspaceId, monitorIndex);
    const tile = tree
      ? this.tileFrames(tree, workspaceId, monitorIndex).find((f) => f.window === window)
      : undefined;
    const frame = this.readFrame(window);
    return (
      tile !== undefined &&
      Math.abs(frame.x - tile.x) <= 1 &&
      Math.abs(frame.y - tile.y) <= 1 &&
      Math.abs(frame.width - tile.width) <= 1 &&
      Math.abs(frame.height - tile.height) <= 1
    );
  }

  private rehomeIfMoved(window: MetaWindow): void {
    const workspaceId = this.workspaceManager.getWorkspaceIdForWindow(window);
    const monitorIndex = this.workspaceManager.getMonitorIndexForWindow(window);
    if (!this.model.contains(window, workspaceId, monitorIndex)) this.rehome(window);
  }

  private dropFree(window: MetaWindow): void {
    const workspaceId = this.workspaceManager.getWorkspaceIdForWindow(window);
    const monitorIndex = this.workspaceManager.getMonitorIndexForWindow(window);
    if (this.screenModes.isSuspended(workspaceId, monitorIndex)) {
      this.rehomeIfMoved(window);
      return;
    }
    this.floatWhereItIs(window);
  }

  // Unlike a drag off a monitor with tiling off, an Alt-drop floats in focus
  // mode too.
  private dropFloat(window: MetaWindow): void {
    if (this.screenModes.isOnNoTilingKey(window)) this.rehomeIfMoved(window);
    else this.floatWhereItIs(window);
  }

  // Floats a dropped window where it is, at the size it has: unlike a float
  // toggled from the keyboard, nothing moves it.
  private floatWhereItIs(window: MetaWindow): void {
    this.maximizePolicy.release(window);
    this.floating.save(window, this.readFrame(window));
    this.model.removeWindow(window);
    this.log.info("floating: %s, where it was dropped", window.get_title() ?? "unknown");
  }

  // Moves a window's leaf to the tree of where the window now is, after
  // something other than the layout moved it there.
  private rehome(window: MetaWindow): void {
    const title = window.get_title() ?? "unknown";
    this.model.removeWindow(window);
    if (!this.floating.isFloating(window)) {
      const workspaceId = this.workspaceManager.getWorkspaceIdForWindow(window);
      const monitorIndex = this.workspaceManager.getMonitorIndexForWindow(window);
      const workArea = this.workspaceManager.getWorkAreaForMonitor(workspaceId, monitorIndex);
      const focused = this.tracker.getFocused();
      // Something other than our layout moved it (GNOME's move-to-monitor
      // keybinding, the app restoring its own position, a drop that
      // resolved to nothing): place it beside the tile nearest to where
      // it landed, on the side it landed on.
      const landed = this.readFrame(window);
      this.log.debug(
        "onMoved %s: re-homing into workspace %d monitor %d at %s (added=%s)",
        title,
        workspaceId,
        monitorIndex,
        rectToString(landed),
        this.tracker.isAdded(window),
      );
      // A window that lands in the middle of a tile gives no side: that tile
      // is split along its longer side. See docs/mutter.md,
      // "Workspaces and monitors".
      const tree = this.model.treeFor(workspaceId, monitorIndex);
      const nearest =
        tree && landed.width > 0 && landed.height > 0 ? findNearestFrame(tree, landed, workArea) : null;
      if (nearest && !isCenteredOn(landed, nearest)) {
        this.model.insertAt(workspaceId, monitorIndex, window, landed, workArea);
      } else {
        const anchor = nearest?.window ?? focused;
        this.model.insertWindow(workspaceId, monitorIndex, window, anchor, workArea);
      }
      this.fitInserted("re-home", workspaceId, monitorIndex, window);
      // Joining a key in focus mode: centered if it has focus, a
      // thumbnail otherwise. The key it left drops its thumbnail, or
      // centers another window, at the relayout.
      this.screenModes.joinFocusMode(window, workspaceId, monitorIndex, "moved in");
    }
  }

  getFloatingWindows(): Map<MetaWindow, { x: number; y: number; width: number; height: number }> {
    return this.floating.getFloatingWindows();
  }

  // The relayout itself, which only RelayoutSchedule calls: it holds every
  // relayout back while locked, and never runs one inside another.
  private performRelayout(motion: MotionKind): void {
    this.dragController.validateStackDrag();
    // Windows under the pointer's drag or a held resize shortcut are placed
    // without animation, once per frame.
    const live = this.dragController.anyDragging() || this.resizeHold.isMoving();
    // A kept-maximized window must also un-maximize when the focused window
    // moves onto its workspace and monitor (keyboard move, drop, swap, merge),
    // none of which emits a focus change. Each ends in a relayout, so this is
    // the one place that catches them. Skipped mid-drag: DragController
    // unmarks the dragged window before its final relayout, which reconciles.
    if (!this.dragController.anyDragging()) {
      this.maximizePolicy.reconcile(this.tracker.getFocused());
    }
    this.relayouts.openingPlaced();

    const startedUs = GLib.get_monotonic_time();
    const workspaceId = this.workspaceManager.getActiveWorkspaceId();
    const monitorCount = this.workspaceManager.getMonitorCount();

    // Windows that left a key in focus mode leave its strip, on every
    // workspace; the active one's states are synced below too.
    this.focusMode.prune((ws, mon) => {
      const tree = this.model.treeFor(ws, mon);
      return tree ? extractWindows(tree).filter((w) => this.tracker.isManaged(w)) : [];
    });

    this.screenModes.enterWantedFocus(workspaceId);

    const allFrames: WindowFrame[] = [];
    const scattered: MetaWindow[] = [];
    for (let monitorIndex = 0; monitorIndex < monitorCount; monitorIndex += 1) {
      const screen = this.screenFrames(workspaceId, monitorIndex);
      allFrames.push(...screen.frames);
      if (screen.raised) scattered.push(screen.raised);
    }

    this.log.debug(
      "relayout: %d windows on workspace %d across %d monitors",
      allFrames.length,
      workspaceId,
      monitorCount,
    );
    this.auditModel();

    // Windows of focus-mode states that ended are shown now, in the same
    // turn as their placement, which starts from their thumbnails.
    this.focusMode.flushReleases();
    this.syncStacks();

    // Every other workspace, placed without animation: an animation there
    // would not advance and would play when the user came back (see
    // docs/mutter.md, "Workspaces and monitors"). Skipped mid-drag, which only
    // changes this one.
    const hiddenFrames = this.dragController.anyDragging()
      ? []
      : this.hiddenWorkspaceFrames(workspaceId, monitorCount);

    try {
      this.relayouts.whileApplying(() => {
        this.applier.apply(allFrames, { skipAnimation: live, motion });
        // The one in the middle of a scatter is drawn over the others.
        for (const window of scattered) window.raise();
        if (hiddenFrames.length > 0) this.applier.apply(hiddenFrames, { skipAnimation: true });
      });
    } finally {
      work.relayouts += 1;
      work.relayoutUs += GLib.get_monotonic_time() - startedUs;
    }

    this.stackStrips.windowsPlaced();
    this.screenModes.refreshPanel();
    // A window that just opened, floated, or moved to a screen in another
    // mode: none of it changes the focus, which the border follows itself.
    this.focusBorder.sync();
  }

  // The focused window has a border if it is one Parquet manages, or a child
  // with a frame of its own, on a screen it lays out: tiled, floating, alone or
  // centered in focus mode, as the border is also what shows which screen has
  // the focus. A child can be tracked until its first frame finds its parent,
  // so it is not asked whether it is managed.
  private wantsFocusBorder(window: MetaWindow): boolean {
    if (this.lockGuard.isLocked()) return false;
    const managed = this.tracker.isAdded(window) && this.tracker.isManaged(window);
    if (!managed && !isFramedChild(window)) return false;
    return !this.screenModes.isOnNoTilingKey(window);
  }

  // Before a close's relayout, the stack may already be gone from the model.
  // In focus mode its members are drawn from their thumbnails instead.
  private isTiledStackMember(window: MetaWindow): boolean {
    if (this.hider.isHidden(window, "focus")) return false;
    if (!this.stacks.isHidden(window) && !this.model.leafOf(window)?.stack) return false;
    return !this.focusMode.isActive(
      this.workspaceManager.getWorkspaceIdForWindow(window),
      this.workspaceManager.getMonitorIndexForWindow(window),
    );
  }

  // The frames a relayout gives one screen of the active workspace, and the
  // window to draw over the others, if any.
  private screenFrames(
    workspaceId: number,
    monitorIndex: number,
  ): { frames: WindowFrame[]; raised: MetaWindow | null } {
    const tree = this.model.treeFor(workspaceId, monitorIndex);

    // Tiling off: the windows are scattered once, then left alone.
    // Once also with nothing to scatter, or the next window to open there
    // would be moved.
    if (this.screenModes.isNoTiling(workspaceId, monitorIndex)) {
      if (this.screenModes.takePendingScatter(workspaceId, monitorIndex) && tree) {
        const frames = this.scatterFrames(tree, workspaceId, monitorIndex);
        return { frames, raised: frames.length > 0 ? frames[0].window : null };
      }
      return { frames: [], raised: null };
    }
    if (!tree) return { frames: [], raised: null };

    // Focus mode: the tree is left alone, with only the centered window
    // resized and shown.
    if (this.focusMode.isActive(workspaceId, monitorIndex)) {
      const focusFrames = this.focusFrames(tree, workspaceId, monitorIndex, true);
      if (focusFrames) {
        // A fullscreen window is left where it is: forced back to the
        // centered frame, it would leave fullscreen in all but name.
        const frames = focusFrames.filter(
          (f) => !this.isExcludedFromRelayout(f.window) && !f.window.is_fullscreen(),
        );
        return { frames, raised: null };
      }
    }

    // Windows being dragged are skipped: Mutter owns their geometry during
    // the grab. The drag unmarks them before the snap-back relayout.
    // Kept-maximized windows are excluded too, until the policy releases them.
    const frames = this.tileFrames(tree, workspaceId, monitorIndex, true).filter(
      (f) => this.tracker.isManaged(f.window) && !this.isExcludedFromRelayout(f.window),
    );
    return { frames, raised: null };
  }

  // The tiles of every workspace but the active one, for windows that are on
  // that workspace alone (not on all of them, which the active layout
  // places). Focus-mode states are left as they are: the mode re-lays them
  // out when their workspace comes back.
  private hiddenWorkspaceFrames(activeWorkspaceId: number, monitorCount: number): WindowFrame[] {
    const frames: WindowFrame[] = [];
    for (const { workspaceId, monitorIndex } of this.model.keys()) {
      if (workspaceId === activeWorkspaceId || monitorIndex >= monitorCount) continue;
      if (this.screenModes.isSuspended(workspaceId, monitorIndex)) continue;
      const tree = this.model.treeFor(workspaceId, monitorIndex);
      if (!tree) continue;
      frames.push(
        ...this.tileFrames(tree, workspaceId, monitorIndex).filter(
          (f) =>
            this.tracker.isManaged(f.window) &&
            !this.isExcludedFromRelayout(f.window) &&
            !f.window.is_on_all_workspaces() &&
            this.workspaceManager.getWorkspaceIdForWindowStrict(f.window) === workspaceId,
        ),
      );
    }
    return frames;
  }

  // The gaps as set, for the frames.
  private frameSettings(): Frames.FrameSettings {
    return {
      gapInner: this.settings?.gapInner ?? 0,
      gapOuter: this.settings?.gapOuter ?? 0,
    };
  }

  // Every leaf's target frame in one tree: what performRelayout hands the
  // applier, before it drops excluded and unmanaged windows. `logContained`
  // is for performRelayout only: debugSnapshot comes through here on every
  // scenario poll, and would repeat the line each time.
  private tileFrames(
    tree: TreeNode,
    workspaceId: number,
    monitorIndex: number,
    logContained = false,
  ): WindowFrame[] {
    const workArea = this.workspaceManager.getWorkAreaForMonitor(workspaceId, monitorIndex);
    const onContained = logContained
      ? (frame: WindowFrame, contained: WindowFrame): void =>
          this.log.debug(
            "contain %s (monitor %d): %s -> %s, its minimum does not fit the tile",
            frame.window.get_title() ?? "unknown",
            monitorIndex,
            rectToString(frame),
            rectToString(contained),
          )
      : undefined;
    return Frames.tileFrames(tree, workArea, this.frameSettings(), (w) => minFrameSize(w), onContained);
  }

  // `window`'s minimum size as the bounds on a tile count it.
  private tileMinSize(window: MetaWindow): MinFrame {
    const min = minFrameSize(window);
    return this.model.leafOf(window)?.stack ? Frames.stackedMinSize(min, this.frameSettings()) : min;
  }

  // `window`'s tile, gaps taken off, and its frame at rest there (see RestInTile).
  private restInTile(window: MetaWindow, grabbedAt: WorkAreaRect): RestInTile | null {
    const leaf = this.model.leafOf(window);
    if (!leaf || leaf.window !== window) return null;
    const workspaceId = this.workspaceManager.getWorkspaceIdForWindow(window);
    const monitorIndex = this.workspaceManager.getMonitorIndexForWindow(window);
    const tree = this.model.treeFor(workspaceId, monitorIndex);
    if (!tree) return null;
    const settings = this.frameSettings();
    const workArea = this.workspaceManager.getWorkAreaForMonitor(workspaceId, monitorIndex);
    const tile = Frames.gappedFrames(tree, workArea, settings).find((f) => f.window === window);
    if (!tile) return null;
    const room = leaf.stack ? Frames.stackLayout(tile, membersOf(leaf).length, settings).window : tile;
    const { width, height } = centerInTile(window, room);
    const across = width < room.width ? grabbedAt : room;
    const down = height < room.height ? grabbedAt : room;
    return { tile, frame: { x: across.x, y: down.y, width: across.width, height: down.height } };
  }

  // Hides every stack's hidden members, on every workspace, and shows any
  // that left their stack's hidden side (shown, unstacked), before the
  // relayout places them; lays out every stack's strip, but on a key in
  // focus mode, whose tiles are not on screen.
  private syncStacks(): void {
    const hidden = new Set<MetaWindow>();
    const alone = new Set<MetaWindow>();
    const strips: StackStripEntry[] = [];
    const monitorCount = this.workspaceManager.getMonitorCount();
    const settings = this.frameSettings();
    for (const { workspaceId, monitorIndex } of this.model.keys()) {
      const tree = this.model.treeFor(workspaceId, monitorIndex);
      const leaves = stackLeaves(tree);
      const stacked = new Set(leaves.flatMap(membersOf));
      for (const window of extractWindows(tree)) if (!stacked.has(window)) alone.add(window);
      // With tiling off, a stack's members are all on screen.
      if (!tree || leaves.length === 0 || this.screenModes.isNoTiling(workspaceId, monitorIndex)) continue;
      for (const leaf of leaves) {
        for (const window of hiddenMembersOf(leaf)) hidden.add(window);
      }
      if (monitorIndex >= monitorCount || this.focusMode.isActive(workspaceId, monitorIndex)) continue;
      const workArea = this.workspaceManager.getWorkAreaForMonitor(workspaceId, monitorIndex);
      const tiles = new Map(Frames.gappedFrames(tree, workArea, settings).map((f) => [f.window, f]));
      for (const leaf of leaves) {
        const tile = tiles.get(leaf.window);
        if (!tile) continue;
        const layout = Frames.stackLayout(tile, membersOf(leaf).length, settings);
        strips.push({
          leaf,
          workspaceId,
          monitorIndex,
          layout,
          frame: centerInTile(leaf.window, layout.window),
          fromTile: membersOf(leaf).some((w) => this.aloneInTile.has(w)),
        });
      }
    }
    this.aloneInTile = alone;
    this.stacks.sync(hidden);
    this.stackStrips.sync(strips);
  }

  // Where tiles, and focus mode's centered window and thumbnails, may go on
  // one screen.
  private innerAreaOf(workspaceId: number, monitorIndex: number): WorkAreaRect {
    return Frames.innerArea(
      this.workspaceManager.getWorkAreaForMonitor(workspaceId, monitorIndex),
      this.frameSettings(),
    );
  }

  // Focus mode's geometry on one key for `thumbnails` thumbnails, from the
  // current settings and work area.
  private focusLayout(workspaceId: number, monitorIndex: number, thumbnails: number): FocusLayout {
    const thumbnailSize = this.settings?.focusModeThumbnailSize ?? DEFAULT_FOCUS_MODE_THUMBNAIL_SIZE;
    return Frames.focusLayout(
      this.workspaceManager.getWorkAreaForMonitor(workspaceId, monitorIndex),
      this.frameSettings(),
      {
        side: parseFocusSide(this.settings?.focusModeSide),
        thumbnailSize,
        iconOverhang: iconOverhang(thumbnailSize),
      },
      thumbnails,
    );
  }

  // The frames of a key in focus mode: the centered frame for its centered
  // window, and the current frames of the others in sight.
  // With `sync` (the relayout, not the debug snapshot) it also
  // settles who is centered, updates the thumbnails and ends the mode when
  // none are left. Null means "tile as usual".
  private focusFrames(
    tree: TreeNode,
    workspaceId: number,
    monitorIndex: number,
    sync: boolean,
  ): WindowFrame[] | null {
    // Every window of a stack takes part: its tile is not on screen, so the
    // hidden members are as good as thumbnails as the one it shows.
    const members = extractWindows(tree).filter((w) => this.tracker.isManaged(w));
    if (members.length < 2) {
      if (sync) this.focusMode.exit(workspaceId, monitorIndex, "fewer than two windows");
      return null;
    }
    let centered = this.focusMode.centeredFor(workspaceId, monitorIndex);
    if (!centered || !members.includes(centered)) {
      // The centered window closed or left: the focused window takes its
      // place if it is one of these, otherwise the most recently used.
      const focused = this.tracker.getFocused();
      centered = focused && members.includes(focused) ? focused : this.focusMode.mostRecentFirst(members)[0];
      if (sync) this.focusMode.setCentered(workspaceId, monitorIndex, centered);
    }
    // Centered, a stack's member is the one its tile shows, so leaving the
    // mode keeps it on screen.
    if (sync) this.model.showInStack(centered);
    const layout = this.focusLayout(workspaceId, monitorIndex, members.length - 1);
    if (sync) this.focusMode.sync(workspaceId, monitorIndex, members, layout);
    // Keep the current frame as the target so a resize still in flight can
    // be superseded and a newly hidden window counts as placed. Parked
    // windows need no placement; the snapshot still reports their frames.
    const current = (window: MetaWindow): WindowFrame[] => {
      if (sync && this.focusMode.isParked(window)) return [];
      return [{ window, ...this.readFrame(window), instant: true }];
    };
    return Frames.focusFrames(
      members,
      centered,
      layout,
      this.innerAreaOf(workspaceId, monitorIndex),
      (window) => minFrameSize(window),
      current,
    );
  }

  private endFocusModeForDisable(resuming: boolean): void {
    const keys = this.focusMode.describe();
    this.focusMode.endAllNow("disabled");
    if (keys.length === 0 || this.lockGuard.isLocked() || resuming) return;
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

  // Where each window of a key goes as tiling is turned off: the app's own
  // size, as a float takes it, the focused one first and in the
  // middle, the rest around it, most recently used first.
  private scatterFrames(tree: TreeNode, workspaceId: number, monitorIndex: number): WindowFrame[] {
    const windows = this.focusMode.mostRecentFirst(
      extractWindows(tree).filter(
        (w) => this.tracker.isManaged(w) && !this.dragController.isDragging(w) && !w.is_fullscreen(),
      ),
    );
    const focused = this.tracker.getFocused();
    if (focused && windows.includes(focused)) {
      windows.splice(windows.indexOf(focused), 1);
      windows.unshift(focused);
    }
    const inner = this.innerAreaOf(workspaceId, monitorIndex);
    return Frames.scatterFrames(
      windows,
      inner,
      (window) => this.floating.naturalSize(window),
      DEFAULT_FLOAT_FRACTION,
      (window) => minFrameSize(window),
    );
  }

  private isExcludedFromRelayout(window: MetaWindow): boolean {
    return this.dragController.isDragging(window) || this.maximizePolicy.holdsMaximized(window);
  }

  // The work counters and what is armed right now, for the scenario tests.
  // Reads nothing from Mutter, so it costs next to nothing.
  debugWork(): WorkReport {
    const armed =
      this.relayouts.pendingSources() +
      this.maximizePolicy.pendingSources() +
      this.screenModes.pendingSources() +
      this.applier.pendingSources() +
      this.dragController.pendingSources() +
      this.keyHold.pendingSources() +
      this.focusMode.pendingSources();
    return { work: { ...work }, pending: armed };
  }

  // Times every animation from now on, and returns those finished after
  // `since`.
  debugAnimations(since: number): AnimationRecord[] {
    animationLog.metering = true;
    return animationsSince(since);
  }

  // The model as plain JSON, for the scenario tests, which read it
  // through Shell Eval. Read-only, and cheap enough to poll.
  debugSnapshot(): Snapshot {
    const identify = (w: MetaWindow): WindowRef => ({
      id: Number(w.get_id()),
      title: w.get_title() ?? "",
    });
    const trees: SnapshotTree[] = [];
    const tiles: SnapshotTile[] = [];
    for (const { workspaceId, monitorIndex } of this.model.keys()) {
      const tree = this.model.treeFor(workspaceId, monitorIndex);
      trees.push({ workspace: workspaceId, monitor: monitorIndex, tree: describeTree(tree, identify) });
      // With tiling off there are no target tiles.
      if (!tree || monitorIndex >= this.workspaceManager.getMonitorCount()) continue;
      if (this.screenModes.isNoTiling(workspaceId, monitorIndex)) continue;
      const frames =
        (this.focusMode.isActive(workspaceId, monitorIndex)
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
      noTiling: this.screenModes.noTilingScreens().map(({ workspace, monitor }) => ({
        workspace: this.workspaceManager.indexOfWorkspace(workspace),
        monitor,
      })),
      focusBorder: this.focusBorder.describe(),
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
        window.get_title() ?? "unknown",
        keys.length,
        keys.join(", "),
      );
    }
    for (const { window, key } of orphans) {
      this.log.warn(
        "model invariant: orphan leaf for unmanaged %s in tree %s",
        window.get_title() ?? "unknown",
        key,
      );
    }
  }

  // Trees and focus mode are keyed by workspace index, which changes when an
  // earlier workspace goes or workspaces are reordered. Mutter has moved a
  // removed workspace's windows elsewhere by then (onMoved). Bookkeeping
  // only, so it runs on the lock screen too.
  private handleWorkspacesRenumbered(indexOf: (index: number) => number | null, workspaces: unknown[]): void {
    this.model.renumberWorkspaces(indexOf);
    this.focusMode.renumberWorkspaces(indexOf);
    this.screenModes.renumberWorkspaces(indexOf, workspaces);
    this.focusMode.onActiveWorkspaceChanged();
    // A new workspace takes its configured mode.
    this.screenModes.applyConfigured("workspaces changed");
    this.relayouts.request();
  }

  private handleMonitorsChanged(): void {
    if (!this.started) return;

    // Deferred, not dropped: a monitors-changed from a long lock (see
    // docs/mutter.md, "Lock screen") would collapse every tree onto monitor 0
    // while the user cannot see it. handleUnlocked() re-runs this on unlock.
    if (this.lockGuard.isLocked()) {
      this.relayouts.deferUntilUnlock();
      return;
    }

    const monitorCount = this.workspaceManager.getMonitorCount();
    this.log.info("monitors-changed: %d monitors", monitorCount);
    this.focusMode.clearSelection("monitors changed");
    this.screenModes.prune(monitorCount);
    // Windows of a monitor that is gone, or that are not in the tree of
    // where they now are, join the tree of where Mutter put them.
    const locate = (window: MetaWindow): { workspaceId: number; monitorIndex: number } => ({
      workspaceId: this.workspaceManager.getWorkspaceIdForWindow(window),
      monitorIndex: this.workspaceManager.getMonitorIndexForWindow(window),
    });
    // Not past first-frame: not in the model by design, not drift. onAdded
    // inserts it, and merging it here as well would give it two leaves.
    // Floating windows are not in the model either.
    const laidOut = this.tracker
      .getManagedWindows()
      .filter((w) => this.tracker.isAdded(w) && !this.floating.isFloating(w));
    this.model.rehome(monitorCount, laidOut, locate, (ws, mon) =>
      this.workspaceManager.getWorkAreaForMonitor(ws, mon),
    );

    // Focus mode follows its windows: a state whose monitor is gone
    // moves to where its centered window was merged. Windows that left a
    // state's tree leave its strip at the relayout (prune, sync), and a
    // state left with fewer than two windows ends there; the slots re-fit to
    // the new work areas on their own.
    this.focusMode.rehome(monitorCount, locate);

    // A monitor plugged in takes its configured mode.
    this.screenModes.applyConfigured("monitors changed");
    this.relayouts.request();
  }

  // Runs once on unlock, draining what was suppressed while locked. It goes
  // through handleMonitorsChanged(), not a bare relayout: the suppressed
  // onMoved can leave the model disagreeing with a window's (workspace,
  // monitor), which LayoutModel.rehome repairs. See docs/mutter.md, "Lock
  // screen".
  private handleUnlocked(): void {
    if (this.relayouts.takeDeferred()) {
      this.log.debug("unlocked - draining deferred layout work");
      this.screenModes.restoreSavedFocusMode();
      this.handleMonitorsChanged();
    }
    // After the restore, so a mode changed while locked has the last word.
    this.screenModes.applyHeldBack();
  }
}

// `size` centered over `over`, kept inside `area`.
function centeredOver(over: WorkAreaRect, size: Size, area: WorkAreaRect): WorkAreaRect {
  const within = (at: number, start: number, room: number): number =>
    Math.max(start, Math.min(at, start + room));
  return {
    x: within(Math.trunc(over.x + (over.width - size.width) / 2), area.x, area.width - size.width),
    y: within(Math.trunc(over.y + (over.height - size.height) / 2), area.y, area.height - size.height),
    width: size.width,
    height: size.height,
  };
}
