// SPDX-License-Identifier: GPL-3.0-or-later

import GLib from "gi://GLib";

import { FocusSelectionGrab } from "../input/FocusSelectionGrab.js";
import { type FocusLayout, parseFocusSide } from "../model/FocusLayout.js";
import { awayFromStrip, nearestSlot, step, towardStrip } from "../model/FocusSelection.js";
import type { LayoutModel } from "../model/LayoutModel.js";
import { type LayoutMode, LayoutModes, nextMode, type SavedModes } from "../model/LayoutModes.js";
import { type Direction, extractVisibleWindows, extractWindows, findLeaf } from "../model/LayoutTree.js";
import { Logger } from "../model/Logger.js";
import { configuredMode, ConfiguredModes, type SavedConfiguredMode } from "../model/ModeOverrides.js";
import type { MetaWindow, WindowId } from "../model/types.js";
import type { Settings } from "../shell/Settings.js";
import type { WindowTracker } from "../shell/WindowTracker.js";
import type { WorkspaceManager } from "../shell/WorkspaceManager.js";
import type { FocusMode, FocusModeInfo } from "../ui/FocusMode.js";
import { type PanelHost, PanelIndicator } from "../ui/PanelIndicator.js";
import type { MaximizePolicy } from "./MaximizePolicy.js";
import type { RelayoutSchedule } from "./RelayoutSchedule.js";

// ScreenModes as plain data, windows by id and workspaces by index.
export type SavedScreenModes = {
  modes: SavedModes;
  configured: SavedConfiguredMode[];
  configChangedWhileLocked: boolean;
  focusMode: Array<{ workspaceId: number; monitorIndex: number; centered: WindowId; thumbnails: WindowId[] }>;
};

export interface ScreenModesHooks {
  tracker: WindowTracker;
  workspaceManager: WorkspaceManager;
  model: LayoutModel;
  focusMode: FocusMode;
  relayouts: RelayoutSchedule;
  maximizePolicy: MaximizePolicy;
  settings: Settings | undefined;
  isLocked: () => boolean;
  // Un-maximizes a window as one transition from full screen to its frame.
  unmaximize: (window: MetaWindow) => void;
  // The shortcut bound to a Mutter keybinding action, read under the grab.
  nameOfAction: (action: number) => string | null;
  // Focus mode's geometry on one screen for a number of thumbnails.
  focusLayout: (workspaceId: number, monitorIndex: number, thumbnails: number) => FocusLayout;
  isHiddenInStack: (window: MetaWindow) => boolean;
}

// Each screen's mode (a workspace on one monitor): tiling, tiling off or
// focus mode, and whether it wants focus mode. The configuration sets it when
// the screen appears or its configuration changes, a shortcut or the top bar
// otherwise. Also owns the top bar's button, the thumbnail selection's grab
// and focus mode saved across a lock.
export class ScreenModes {
  private readonly log = new Logger("ScreenModes");
  // The screens with tiling off, or wanting focus mode, by Meta workspace.
  private readonly modes = new LayoutModes<unknown>();
  // The mode last applied to each screen from the configuration.
  private readonly configuredModes = new ConfiguredModes<unknown>();
  // The configured modes changed, or a screen appeared, while locked.
  private pendingConfiguredModes = false;
  private pendingConfigChanged = false;
  // Focus mode as it was when the screen locked, restored on unlock. The
  // windows are shown for the lock, so nothing hidden sits under it. Also
  // what restore() was handed while locked, until the unlock.
  private savedFocusMode: FocusModeInfo[] = [];
  // Idle activations of hidden windows that maximized or went fullscreen,
  // by window, canceled on removal and destroy.
  private readonly pendingActivations = new Map<MetaWindow, number>();
  // The top bar's button, while shown.
  private panel: PanelIndicator | null = null;
  // Holds the keyboard while a thumbnail is selected.
  private readonly selectionGrab: FocusSelectionGrab;
  private started = false;

  constructor(private readonly hooks: ScreenModesHooks) {
    const { focusMode } = hooks;
    this.selectionGrab = new FocusSelectionGrab(hooks.nameOfAction, {
      keybinding: (name): void => this.onSelectionKeybinding(name),
      activate: (): void => this.promoteSelection(),
      cancel: (reason): void => focusMode.clearSelection(reason),
      click: (x, y): void => this.onSelectionClick(x, y),
      motion: (x, y): void => focusMode.pointerMoved(x, y),
      scroll: (event, x, y): void => focusMode.scrollDuringSelection(event, x, y),
    });
  }

  // Every screen takes its configured mode, unless restore() gave it the one
  // it had.
  start(): void {
    this.started = true;
    this.applyConfigured("enabled");
    this.syncPanel();
  }

  // Every screen's mode as plain data, with focus mode's centered window and
  // thumbnails, live or saved across a lock.
  snapshot(idOf: (window: MetaWindow) => WindowId): SavedScreenModes {
    const { workspaceManager } = this.hooks;
    const indexOf = (workspace: unknown): number | null => {
      const index = workspaceManager.indexOfWorkspace(workspace);
      return index < 0 ? null : index;
    };
    const focusMode = [...this.hooks.focusMode.describe(), ...this.savedFocusMode].map(
      ({ workspaceId, monitorIndex, centered, thumbnails }) => ({
        workspaceId,
        monitorIndex,
        centered: idOf(centered),
        thumbnails: thumbnails.map(idOf),
      }),
    );
    return {
      modes: this.modes.snapshot(indexOf),
      configured: this.configuredModes.snapshot(indexOf),
      configChangedWhileLocked: this.pendingConfigChanged,
      focusMode,
    };
  }

  // Puts back the modes of snapshot(), before start(), whose configuration
  // then applies only to screens new since. Focus mode is entered again at
  // once, or on unlock while locked, as if the extension had stayed on.
  restore(saved: SavedScreenModes, windowOf: (id: WindowId) => MetaWindow | null): void {
    const { workspaceManager } = this.hooks;
    const workspaceAt = (index: number): unknown =>
      index < workspaceManager.getWorkspaces().length ? workspaceManager.workspaceAt(index) : null;
    this.modes.restore(saved.modes, workspaceAt);
    this.modes.prune(workspaceManager.getMonitorCount());
    this.configuredModes.restore(saved.configured, workspaceAt);
    this.pendingConfigChanged = saved.configChangedWhileLocked;
    this.savedFocusMode = saved.focusMode.flatMap(({ workspaceId, monitorIndex, centered, thumbnails }) => {
      const window = windowOf(centered);
      if (!window) return [];
      const order = thumbnails.flatMap((id) => windowOf(id) ?? []);
      return [{ workspaceId, monitorIndex, centered: window, thumbnails: order }];
    });
    if (!this.hooks.isLocked()) this.restoreSavedFocusMode();
  }

  destroy(): void {
    this.selectionGrab.end();
    this.panel?.destroy();
    this.panel = null;
    for (const sourceId of this.pendingActivations.values()) GLib.source_remove(sourceId);
    this.pendingActivations.clear();
    this.started = false;
    this.savedFocusMode = [];
    this.modes.clear();
    this.configuredModes.clear();
    this.pendingConfiguredModes = false;
    this.pendingConfigChanged = false;
  }

  forget(window: MetaWindow): void {
    this.cancelActivation(window);
    this.forgetFromSavedFocusMode(window);
  }

  pendingSources(): number {
    return this.pendingActivations.size;
  }

  isNoTiling(workspaceId: number, monitorIndex: number): boolean {
    return this.modes.isNoTiling(this.hooks.workspaceManager.workspaceAt(workspaceId), monitorIndex);
  }

  isOnNoTilingKey(window: MetaWindow): boolean {
    const { workspaceManager } = this.hooks;
    return this.isNoTiling(
      workspaceManager.getWorkspaceIdForWindow(window),
      workspaceManager.getMonitorIndexForWindow(window),
    );
  }

  // Whether a key's tiles are not on screen.
  isSuspended(workspaceId: number, monitorIndex: number): boolean {
    return (
      this.hooks.focusMode.isActive(workspaceId, monitorIndex) || this.isNoTiling(workspaceId, monitorIndex)
    );
  }

  private modeOf(workspaceId: number, monitorIndex: number): LayoutMode {
    if (this.hooks.focusMode.isActive(workspaceId, monitorIndex)) return "focus";
    return this.isNoTiling(workspaceId, monitorIndex) ? "none" : "tiling";
  }

  private wantsFocus(workspaceId: number, monitorIndex: number): boolean {
    return this.modes.wantsFocus(this.hooks.workspaceManager.workspaceAt(workspaceId), monitorIndex);
  }

  // Whether a screen with tiling off still has its windows to scatter, once.
  takePendingScatter(workspaceId: number, monitorIndex: number): boolean {
    return this.modes.takePendingScatter(this.hooks.workspaceManager.workspaceAt(workspaceId), monitorIndex);
  }

  // The screens with tiling off.
  noTilingScreens(): Array<{ workspace: unknown; monitor: number }> {
    return this.modes.entries();
  }

  // Drops the modes of monitors that are gone.
  prune(monitorCount: number): void {
    this.modes.prune(monitorCount);
  }

  // Follows the workspaces' new indices in the focus mode saved for unlock,
  // and drops the modes of workspaces that are gone.
  renumberWorkspaces(indexOf: (index: number) => number | null, workspaces: readonly unknown[]): void {
    this.savedFocusMode = this.savedFocusMode.flatMap((info) => {
      const workspaceId = indexOf(info.workspaceId);
      return workspaceId === null ? [] : [{ ...info, workspaceId }];
    });
    this.modes.retain(workspaces);
  }

  // Turns tiling off, or back on, on the focused window's workspace and
  // monitor. The tree is left as it is, so the layout comes back.
  toggleNoTiling(): void {
    const { tracker, workspaceManager } = this.hooks;
    const focused = tracker.getFocusedManaged();
    if (!focused) return;
    const workspaceId = workspaceManager.getWorkspaceIdForWindow(focused);
    const monitorIndex = workspaceManager.getMonitorIndexForWindow(focused);
    this.setScreenMode(
      workspaceId,
      monitorIndex,
      nextMode(this.modeOf(workspaceId, monitorIndex), "none"),
      "toggled",
    );
  }

  // Puts a screen in a mode, as its shortcut does, the top bar's button or the
  // configuration. A screen put in focus mode wants it until another mode is
  // chosen: it enters at once if it can, and otherwise tiles until it holds
  // two tiled windows and one is focused, each time it does.
  private setScreenMode(workspaceId: number, monitorIndex: number, mode: LayoutMode, reason: string): void {
    const { focusMode, tracker } = this.hooks;
    const workspace = this.hooks.workspaceManager.workspaceAt(workspaceId);
    this.modes.setFocusWanted(workspace, monitorIndex, mode === "focus");
    const current = this.modeOf(workspaceId, monitorIndex);
    if (mode === current) return;
    this.log.debug(
      "mode %s -> %s: workspace %d monitor %d (%s)",
      current,
      mode,
      workspaceId,
      monitorIndex,
      reason,
    );
    if (current === "focus")
      focusMode.exit(workspaceId, monitorIndex, mode === "none" ? "tiling off" : reason);
    if (mode === "none") {
      this.turnTilingOff(workspaceId, monitorIndex);
    } else {
      this.modes.turnTilingOn(workspace, monitorIndex);
    }
    if (mode === "focus") {
      const focused = tracker.getFocusedManaged();
      if (focused && this.focusRefusal(workspaceId, monitorIndex, focused) === null) {
        this.enterFocus(workspaceId, monitorIndex, focused);
      } else {
        this.log.debug("focus mode wanted: workspace %d monitor %d", workspaceId, monitorIndex);
      }
    }
    this.hooks.relayouts.request();
  }

  private turnTilingOff(workspaceId: number, monitorIndex: number): void {
    this.modes.turnTilingOff(this.hooks.workspaceManager.workspaceAt(workspaceId), monitorIndex);
    // A kept-maximized window is scattered with the rest, un-maximized.
    for (const window of extractWindows(this.hooks.model.treeFor(workspaceId, monitorIndex))) {
      this.hooks.maximizePolicy.release(window);
    }
  }

  // Whether the window's screen wants focus mode and is not in it.
  awaitsFocus(window: MetaWindow | null): boolean {
    const { tracker, workspaceManager } = this.hooks;
    if (!window || !this.modes.hasFocusWanted() || !tracker.isManaged(window)) return false;
    const workspaceId = workspaceManager.getWorkspaceIdForWindow(window);
    const monitorIndex = workspaceManager.getMonitorIndexForWindow(window);
    return this.wantsFocus(workspaceId, monitorIndex) && this.modeOf(workspaceId, monitorIndex) === "tiling";
  }

  // A screen that wants focus mode enters it as soon as it can, again after
  // it ended for want of windows: checked at each relayout of the active
  // workspace, which follows every window opening, moving or taking focus
  // there.
  enterWantedFocus(workspaceId: number): void {
    if (!this.modes.hasFocusWanted()) return;
    const { tracker, workspaceManager } = this.hooks;
    const focused = tracker.getFocusedManaged();
    if (!focused || workspaceManager.getWorkspaceIdForWindow(focused) !== workspaceId) return;
    const monitorIndex = workspaceManager.getMonitorIndexForWindow(focused);
    if (!this.wantsFocus(workspaceId, monitorIndex)) return;
    // Already in it, or turned off: nothing to do.
    if (this.modeOf(workspaceId, monitorIndex) !== "tiling") return;
    if (this.focusRefusal(workspaceId, monitorIndex, focused) !== null) return;
    this.log.debug(
      "focus mode: entering the wanted mode on workspace %d monitor %d",
      workspaceId,
      monitorIndex,
    );
    this.enterFocus(workspaceId, monitorIndex, focused);
  }

  // Applies the configured modes to the screens that are new or whose
  // configuration changed. A screen keeps a mode set by shortcut otherwise.
  // A screen is also new when its monitor moved to another index, taking its
  // focus mode along: plain tiling, which nobody chose for it, leaves that on.
  applyConfigured(reason: string, configChanged = false): void {
    const { settings, workspaceManager } = this.hooks;
    if (!this.started || !settings) return;
    if (this.hooks.isLocked()) {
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
    const screens = workspaceManager
      .getWorkspaces()
      .flatMap((workspace, workspaceIndex) =>
        connectors.map((c, monitorIndex) => ({ workspace, workspaceIndex, monitorIndex, connectors: c })),
      );
    const changes = this.configuredModes.sync(screens, settings.modeConfig, configChanged);
    for (const { screen, mode, isNew } of changes) {
      if (isNew && mode === "tiling" && this.modeOf(screen.workspaceIndex, screen.monitorIndex) === "focus") {
        // The flag under this index is of whichever monitor had it before.
        this.modes.setFocusWanted(screen.workspace, screen.monitorIndex, false);
        continue;
      }
      this.setScreenMode(screen.workspaceIndex, screen.monitorIndex, mode, `configured, ${reason}`);
    }
  }

  // Applies what the lock held back of the configured modes.
  applyHeldBack(): void {
    if (this.pendingConfiguredModes) this.applyConfigured("unlocked");
  }

  // Each monitor's connectors, by index: one, or several when mirrored.
  private monitorConnectors(): string[][] {
    const connectors: string[][] = Array.from(
      { length: this.hooks.workspaceManager.getMonitorCount() },
      () => [],
    );
    for (const logical of global.backend.get_monitor_manager().get_logical_monitors() ?? []) {
      const index = logical.get_number();
      if (index >= 0 && index < connectors.length) {
        connectors[index] = logical.get_monitors().map((m) => m.get_connector());
      }
    }
    return connectors;
  }

  // Toggles focus mode on the focused window's workspace and monitor.
  toggleFocusMode(): void {
    const { tracker, workspaceManager, focusMode } = this.hooks;
    const focused = tracker.getFocusedManaged();
    if (!focused) return;
    const workspaceId = workspaceManager.getWorkspaceIdForWindow(focused);
    const monitorIndex = workspaceManager.getMonitorIndexForWindow(focused);
    if (nextMode(this.modeOf(workspaceId, monitorIndex), "focus") === "tiling") {
      // Turned off by hand, the screen no longer wants it.
      this.modes.setFocusWanted(this.hooks.workspaceManager.workspaceAt(workspaceId), monitorIndex, false);
      focusMode.exit(workspaceId, monitorIndex, "toggled");
      this.hooks.relayouts.request();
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
      this.modes.setFocusWanted(this.hooks.workspaceManager.workspaceAt(workspaceId), monitorIndex, true);
    }
    this.enterFocus(workspaceId, monitorIndex, focused);
  }

  private isConfiguredForFocus(workspaceId: number, monitorIndex: number): boolean {
    const config = this.hooks.settings?.modeConfig;
    const connectors = this.monitorConnectors()[monitorIndex] ?? [];
    return config !== undefined && configuredMode(config, workspaceId, connectors) === "focus";
  }

  // Why focus mode cannot be entered on a screen around `window`, or null.
  private focusRefusal(workspaceId: number, monitorIndex: number, window: MetaWindow): string | null {
    const tree = this.hooks.model.treeFor(workspaceId, monitorIndex);
    if (!tree || !findLeaf(tree, window)) {
      return `${window.get_title() ?? "unknown"} is not tiled`;
    }
    // A fullscreen window stays over the whole monitor, out of the
    // relayout's reach, and would cover the thumbnails: the mode would be on,
    // with nothing of it on screen and the tiling shortcuts blocked.
    if (window.is_fullscreen()) {
      return `${window.get_title() ?? "unknown"} is fullscreen`;
    }
    // Counted as Coordinator.focusFrames counts them, so the mode is not
    // entered only to end again in its first relayout.
    if (extractVisibleWindows(tree).filter((w) => this.hooks.tracker.isManaged(w)).length < 2) {
      return `nothing to show as a thumbnail on monitor ${monitorIndex}`;
    }
    return null;
  }

  private enterFocus(workspaceId: number, monitorIndex: number, focused: MetaWindow): void {
    this.modes.turnTilingOn(this.hooks.workspaceManager.workspaceAt(workspaceId), monitorIndex);
    this.hooks.focusMode.enter(workspaceId, monitorIndex, focused);
    // A maximized window is un-maximized into the centered frame: the retile
    // transition opened here takes the frame the relayout gives it as its
    // target. Never from inside apply().
    if (focused.maximized_horizontally || focused.maximized_vertically) {
      this.log.debug(
        "focus mode: un-maximizing %s into the centered frame",
        focused.get_title() ?? "unknown",
      );
      this.hooks.maximizePolicy.cancel(focused);
      this.hooks.unmaximize(focused);
    }
    this.hooks.relayouts.request();
  }

  // A window has just joined the tree of a key (it opened there, or moved
  // there). In focus mode it is centered if it has focus, so focus never sits
  // on a window hidden behind a thumbnail; otherwise the next sync makes it a
  // thumbnail, at the end of the strip.
  joinFocusMode(window: MetaWindow, workspaceId: number, monitorIndex: number, how: string): void {
    const { focusMode } = this.hooks;
    if (!focusMode.isActive(workspaceId, monitorIndex)) return;
    const focused = global.display.focus_window === window;
    if (focused) focusMode.setCentered(workspaceId, monitorIndex, window);
    this.log.debug(
      "focus mode: %s %s on monitor %d, %s",
      window.get_title() ?? "unknown",
      how,
      monitorIndex,
      focused ? "centered" : "a thumbnail",
    );
  }

  // Layout commands do nothing on a key in focus mode: its tree is
  // suspended, and changing it would show on exit as a layout the user never
  // saw being made.
  blockedByFocusMode(window: MetaWindow, command: string): boolean {
    const { workspaceManager } = this.hooks;
    const workspaceId = workspaceManager.getWorkspaceIdForWindow(window);
    const monitorIndex = workspaceManager.getMonitorIndexForWindow(window);
    if (!this.hooks.focusMode.isActive(workspaceId, monitorIndex)) return false;
    this.log.debug("%s: ignored, monitor %d is in focus mode", command, monitorIndex);
    return true;
  }

  // The commands that change the layout, or a window's place in it, do
  // nothing with tiling off either: the tiles they would change are not on
  // screen.
  blockedByMode(window: MetaWindow, command: string): boolean {
    if (this.blockedByFocusMode(window, command)) return true;
    return this.blockedByNoTiling(window, command);
  }

  // Floating is the one layout command focus mode allows: the window leaves
  // the suspended tree and the strip, and comes back to it the same way.
  blockedByNoTiling(window: MetaWindow, command: string): boolean {
    if (!this.isOnNoTilingKey(window)) return false;
    this.log.debug("%s: ignored, tiling is off", command);
    return true;
  }

  // Locking ends focus mode everywhere, so no window is left hidden behind
  // the lock screen. The windows go back to their tiles on unlock, through
  // the relayout the lock deferred.
  endFocusModeForLock(): void {
    const { focusMode } = this.hooks;
    if (focusMode.isEmpty()) return;
    this.savedFocusMode = focusMode.describe();
    focusMode.endAllNow("locked");
    this.hooks.relayouts.deferUntilUnlock();
  }

  // Re-enters focus mode where it was on before the lock or the re-enable,
  // with the same centered window and thumbnail order, minus windows that
  // closed or moved away meanwhile. Before the monitors are re-checked,
  // whose re-home moves a state along with its windows if their monitor went
  // away during the lock.
  restoreSavedFocusMode(): void {
    const { model, tracker, focusMode } = this.hooks;
    const saved = this.savedFocusMode;
    this.savedFocusMode = [];
    for (const { workspaceId, monitorIndex, centered, thumbnails } of saved) {
      const tree = model.treeFor(workspaceId, monitorIndex);
      const members = tree ? extractVisibleWindows(tree).filter((w) => tracker.isManaged(w)) : [];
      if (!members.includes(centered) || members.length < 2) {
        this.log.debug("focus mode not restored on workspace %d monitor %d", workspaceId, monitorIndex);
        continue;
      }
      focusMode.enter(
        workspaceId,
        monitorIndex,
        centered,
        thumbnails.filter((w) => members.includes(w)),
      );
    }
  }

  // A window closed while the screen is locked leaves the focus mode saved
  // for unlock; a centered one is replaced by the first thumbnail.
  private forgetFromSavedFocusMode(window: MetaWindow): void {
    this.savedFocusMode = this.savedFocusMode.flatMap((info) => {
      const thumbnails = info.thumbnails.filter((w) => w !== window);
      if (info.centered !== window) return [{ ...info, thumbnails }];
      const [centered, ...rest] = thumbnails;
      return centered ? [{ ...info, centered, thumbnails: rest }] : [];
    });
  }

  // Ends a thumbnail selection and lets the keyboard go.
  endSelection(reason: string): void {
    this.hooks.focusMode.clearSelection(reason);
    this.selectionGrab.end();
  }

  // Focus mode ended its selection: the keyboard goes with it.
  selectionEnded(): void {
    this.selectionGrab.end();
  }

  // The focus key pointing at the strip selects the thumbnail nearest the
  // centered window, and holds the keyboard until the selection ends.
  // Returns whether it did.
  startSelection(focused: MetaWindow, direction: Direction): boolean {
    const { workspaceManager, focusMode } = this.hooks;
    const workspaceId = workspaceManager.getWorkspaceIdForWindow(focused);
    const monitorIndex = workspaceManager.getMonitorIndexForWindow(focused);
    if (!focusMode.isActive(workspaceId, monitorIndex)) return false;
    const side = parseFocusSide(this.hooks.settings?.focusModeSide);
    if (direction !== towardStrip(side)) return false;
    const windows = focusMode.strip(workspaceId, monitorIndex);
    if (windows.length === 0) return false;
    // Computed now, not kept from the last sync: a thumbnail that just
    // closed leaves its slot until the next relayout.
    const layout = this.hooks.focusLayout(workspaceId, monitorIndex, windows.length);
    // Among the thumbnails shown: the strip may be scrolled.
    const shown = nearestSlot(side, layout.slots, layout.centered);
    if (shown < 0) return false;
    const index = Math.min(windows.length - 1, focusMode.scrollOffset(workspaceId, monitorIndex) + shown);
    if (!this.selectionGrab.begin()) return false;
    if (!focusMode.select(workspaceId, monitorIndex, windows[index])) {
      this.selectionGrab.end();
      return false;
    }
    return true;
  }

  // One of our shortcuts, pressed while a thumbnail is selected.
  private onSelectionKeybinding(name: string): void {
    const { focusMode } = this.hooks;
    const sel = focusMode.selected();
    if (!sel) {
      this.selectionGrab.end();
      return;
    }
    const side = parseFocusSide(this.hooks.settings?.focusModeSide);
    const [command, direction] = name.split("-") as [string, Direction | undefined];
    if (name === "toggle-focus-mode") {
      focusMode.clearSelection("toggle");
      this.toggleFocusMode();
      return;
    }
    if (command === "focus" && direction) {
      const windows = focusMode.strip(sel.workspaceId, sel.monitorIndex);
      const index = windows.indexOf(sel.window);
      if (index < 0) {
        focusMode.clearSelection("strip gone");
        return;
      }
      const next = step(side, index, windows.length, direction);
      if (next.kind === "end") focusMode.clearSelection("back to the centered window");
      else if (next.kind === "select")
        focusMode.select(sel.workspaceId, sel.monitorIndex, windows[next.index]);
      return;
    }
    // The swap shortcut aimed at the centered window swaps the selected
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
    const sel = this.hooks.focusMode.selected();
    this.endSelection("promoted");
    sel?.window.activate(global.get_current_time());
  }

  // A click while a thumbnail is selected ends the selection; on a
  // thumbnail, it also promotes that one, as it would without a selection.
  private onSelectionClick(x: number, y: number): void {
    const { focusMode } = this.hooks;
    // Read before the selection ends, while the close button still shows.
    const closing = focusMode.closeButtonAt(x, y);
    this.endSelection("click");
    if (closing) {
      closing.delete(global.get_current_time());
      return;
    }
    const window = focusMode.thumbnailAt(x, y);
    window?.activate(global.get_current_time());
  }

  // Shows the top bar's button when its setting asks for it and the screen
  // is not locked, and takes it away otherwise.
  syncPanel(): void {
    const { settings } = this.hooks;
    const want = this.started && (settings?.showPanelIndicator ?? false) && !this.hooks.isLocked();
    if (!want) {
      this.panel?.destroy();
      this.panel = null;
      return;
    }
    if (this.panel || !settings) return;
    const host: PanelHost = {
      currentScreen: () => this.panelScreen(),
      modeOf: (workspaceId, monitorIndex) => this.modeOf(workspaceId, monitorIndex),
      wantsFocus: (workspaceId, monitorIndex) => this.wantsFocus(workspaceId, monitorIndex),
      setMode: (workspaceId, monitorIndex, mode) =>
        this.setScreenMode(workspaceId, monitorIndex, mode, "top bar"),
      thumbnails: () => this.hooks.focusMode.shownThumbnails(),
      blacklist: () => settings.blacklist,
      setBlacklist: (entries) => {
        settings.blacklist = entries;
      },
    };
    this.panel = new PanelIndicator(host, settings.panelPlacement);
  }

  // Moves the button to where its settings now put it.
  placePanel(): void {
    if (this.hooks.settings) this.panel?.setPlacement(this.hooks.settings.panelPlacement);
  }

  refreshPanel(): void {
    this.panel?.refresh();
  }

  // The focused window's workspace and monitor, or the active workspace on
  // the pointer's monitor.
  private panelScreen(): { workspaceId: number; monitorIndex: number } {
    const { workspaceManager } = this.hooks;
    // Any window, tiled or not: the button is clicked on the panel, so the
    // pointer's monitor says nothing about a focused dialog or blacklisted
    // window.
    const focused = global.display.focus_window as MetaWindow | null | undefined;
    if (focused) {
      return {
        workspaceId: workspaceManager.getWorkspaceIdForWindow(focused),
        monitorIndex: workspaceManager.getMonitorIndexForWindow(focused),
      };
    }
    const monitorIndex = global.display.get_current_monitor();
    return {
      workspaceId: workspaceManager.getActiveWorkspaceId(),
      monitorIndex: Math.min(Math.max(0, monitorIndex), workspaceManager.getMonitorCount() - 1),
    };
  }

  // A window became maximized or fullscreen. A thumbnail, or a window hidden
  // in a stack, that does is activated, and keeps its maximize: focus brings
  // it forward. Deferred to an idle, out of Mutter's notify.
  activateIfHidden(window: MetaWindow): void {
    const hidden = (): boolean =>
      this.hooks.focusMode.isThumbnail(window) || this.hooks.isHiddenInStack(window);
    if (!hidden() || this.pendingActivations.has(window)) return;
    const sourceId = GLib.idle_add(GLib.PRIORITY_DEFAULT, () => {
      this.pendingActivations.delete(window);
      if (!this.started || !this.hooks.tracker.isManaged(window) || !hidden()) {
        return GLib.SOURCE_REMOVE;
      }
      this.log.debug("%s maximized while hidden, activating it", window.get_title() ?? "unknown");
      window.activate(global.get_current_time());
      return GLib.SOURCE_REMOVE;
    });
    this.pendingActivations.set(window, sourceId);
  }

  private cancelActivation(window: MetaWindow): void {
    const sourceId = this.pendingActivations.get(window);
    if (sourceId === undefined) return;
    GLib.source_remove(sourceId);
    this.pendingActivations.delete(window);
  }
}
