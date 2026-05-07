import GLib from "gi://GLib";
import { FloatingState } from "./FloatingState.js";
import { KeybindingRegistry } from "./Keybindings.js";
import { LayoutApplier } from "./LayoutApplier.js";
import { LayoutModel } from "./LayoutModel.js";
import { extractWindows, findLeaf, findNearestWindow, findWindowInDirection, flattenToFrames, insertNextTo, makeLeaf, swapWindowsInTrees } from "./LayoutTree.js";
import type { Direction, SplitNode, TreeNode } from "./LayoutTree.js";
import type { SplitAxis } from "./types.js";
import { Logger } from "./Logger.js";
import { mergeOrphansIntoTree } from "./MonitorMerge.js";
import { StrategyRegistry } from "./StrategyRegistry.js";
import type { MetaWindow, WindowFrame } from "./types.js";
import { WindowFilter } from "./WindowFilter.js";
import { WindowTracker } from "./WindowTracker.js";
import { WorkspaceManager } from "./WorkspaceManager.js";
import type { Settings } from "./Settings.js";

function directionAxis(direction: Direction): SplitAxis {
  return (direction === "left" || direction === "right") ? "vertical" : "horizontal";
}

// Chooses how to split the target's tile when inserting the moved window.
// Heuristic: if source and target share the same perpendicular extent (within
// PERP_TOL), split perpendicular to the move direction with the moved window
// on the source side. Otherwise (target's perpendicular extent is larger —
// the source is "smaller" or offset along the cross axis), split parallel to
// the direction so the moved window lands on the side of the split that
// matches the source's perpendicular center.
function chooseInsertion(
  direction: Direction,
  src: WindowFrame,
  tgt: WindowFrame,
): { axis: SplitAxis; place: "before" | "after" } {
  const PERP_TOL = 16;
  const horizontal = direction === "left" || direction === "right";

  if (horizontal) {
    const perpMatch =
      Math.abs(src.y - tgt.y) <= PERP_TOL &&
      Math.abs((src.y + src.height) - (tgt.y + tgt.height)) <= PERP_TOL;
    if (perpMatch) {
      return { axis: "vertical", place: direction === "right" ? "before" : "after" };
    }
    const srcCy = src.y + src.height / 2;
    const tgtCy = tgt.y + tgt.height / 2;
    return { axis: "horizontal", place: srcCy < tgtCy ? "before" : "after" };
  }

  const perpMatch =
    Math.abs(src.x - tgt.x) <= PERP_TOL &&
    Math.abs((src.x + src.width) - (tgt.x + tgt.width)) <= PERP_TOL;
  if (perpMatch) {
    return { axis: "horizontal", place: direction === "down" ? "before" : "after" };
  }
  const srcCx = src.x + src.width / 2;
  const tgtCx = tgt.x + tgt.width / 2;
  return { axis: "vertical", place: srcCx < tgtCx ? "before" : "after" };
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
  readonly keybindings = new KeybindingRegistry();
  private readonly unsubscribers: Array<() => void> = [];
  private readonly settings: Settings | undefined;

  private relayoutSourceId: number | null = null;
  private started = false;
  private applying = false;
  private readonly pendingCrossMonitorSwap = new Set<MetaWindow>();

  constructor(settings?: Settings) {
    this.settings = settings;
    this.filter = new WindowFilter(settings);
    this.tracker = new WindowTracker(this.filter, this.floating);
    this.applier = new LayoutApplier(this.floating);
    this.keybindings.register("toggle-float", "keybinding-toggle-float", () => {
      const focused = this.tracker.getFocused();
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
    this.keybindings.register("toggle-orientation", "keybinding-toggle-orientation", () => this.toggleSplitOrientation());
    this.keybindings.register("resize-left",  "keybinding-resize-left",  () => this.resizeInDirection("left"));
    this.keybindings.register("resize-right", "keybinding-resize-right", () => this.resizeInDirection("right"));
    this.keybindings.register("resize-up",    "keybinding-resize-up",    () => this.resizeInDirection("up"));
    this.keybindings.register("resize-down",  "keybinding-resize-down",  () => this.resizeInDirection("down"));
  }

  start(): void {
    if (this.started) {
      return;
    }

    this.started = true;

    if (this.settings) {
      this.keybindings.enable(this.settings);
    }

    const initialWindows = this.workspaceManager.listAllWindows();
    this.log.info("starting, %d initial windows", initialWindows.length);
    this.tracker.start(initialWindows);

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
      prevByKey.set(key, window);
    }

    this.unsubscribers.push(
      this.tracker.onAdded((window, ctx) => {
        const workspaceId = this.workspaceManager.getWorkspaceIdForWindow(window);
        const monitorIndex = this.workspaceManager.getMonitorIndexForWindow(window);
        const workArea = this.workspaceManager.getWorkAreaForMonitor(workspaceId, monitorIndex);
        const strategy = this.registry.getFor(workspaceId, monitorIndex);
        this.model.insertWindow(workspaceId, monitorIndex, window, ctx.focusAtCreation, strategy, workArea);
        this.requestRelayout();
      }),
    );

    this.unsubscribers.push(
      this.tracker.onRemoved((window) => {
        this.pendingCrossMonitorSwap.delete(window);
        this.model.removeWindow(window);
        this.requestRelayout();
      }),
    );

    this.unsubscribers.push(
      this.tracker.onMoved((window) => {
        if (this.pendingCrossMonitorSwap.delete(window)) {
          return;
        }
        this.model.removeWindow(window);
        if (!this.floating.isFloating(window)) {
          const workspaceId = this.workspaceManager.getWorkspaceIdForWindow(window);
          const monitorIndex = this.workspaceManager.getMonitorIndexForWindow(window);
          const workArea = this.workspaceManager.getWorkAreaForMonitor(workspaceId, monitorIndex);
          const strategy = this.registry.getFor(workspaceId, monitorIndex);
          const focused = this.tracker.getFocused();
          this.model.insertWindow(workspaceId, monitorIndex, window, focused, strategy, workArea);
        }
        this.requestRelayout();
      }),
    );

    this.unsubscribers.push(
      this.workspaceManager.onActiveWorkspaceChanged(() => {
        this.requestRelayout();
      }),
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
        }),
      );
    }

    this.requestRelayout();
  }

  destroy(): void {
    if (!this.started) {
      return;
    }

    this.started = false;
    this.log.info("stopping");

    this.keybindings.disable();

    if (this.relayoutSourceId !== null) {
      GLib.source_remove(this.relayoutSourceId);
      this.relayoutSourceId = null;
    }

    while (this.unsubscribers.length > 0) {
      const unsubscribe = this.unsubscribers.pop();
      if (unsubscribe) {
        unsubscribe();
      }
    }

    this.tracker.stop();
    this.workspaceManager.destroy();
    this.model.clear();
    this.floating.clear();
    this.pendingCrossMonitorSwap.clear();
  }

  toggleFloat(window: MetaWindow): void {
    if (!this.tracker.isManaged(window)) return;

    if (this.floating.isFloating(window)) {
      const saved = this.floating.restore(window);
      const workspaceId = this.workspaceManager.getWorkspaceIdForWindow(window);
      const monitorIndex = this.workspaceManager.getMonitorIndexForWindow(window);
      const workArea = this.workspaceManager.getWorkAreaForMonitor(workspaceId, monitorIndex);
      const strategy = this.registry.getFor(workspaceId, monitorIndex);
      const floatFrame = window.get_frame_rect?.() ?? window.get_frame?.() ?? saved ?? { x: 0, y: 0, width: 0, height: 0 };
      const currentTree = this.model.treeFor(workspaceId, monitorIndex);
      const anchor = currentTree ? findNearestWindow(currentTree, floatFrame, workArea) : null;
      this.model.insertWindow(workspaceId, monitorIndex, window, anchor, strategy, workArea);
      this.log.info("re-tiled: %s (saved frame: %dx%d)", window.get_title?.() ?? "unknown", saved?.width ?? 0, saved?.height ?? 0);
    } else {
      const frame = window.get_frame_rect?.() ?? window.get_frame?.() ?? { x: 0, y: 0, width: 0, height: 0 };
      this.floating.save(window, frame);
      this.model.removeWindow(window);
      this.log.info("floating: %s", window.get_title?.() ?? "unknown");
    }

    this.requestRelayout();
  }

  private focusInDirection(direction: Direction): void {
    const focused = this.tracker.getFocused();
    if (!focused) return;
    const workspaceId = this.workspaceManager.getWorkspaceIdForWindow(focused);
    const monitorCount = this.workspaceManager.getMonitorCount();

    const frames: WindowFrame[] = [];
    for (let m = 0; m < monitorCount; m += 1) {
      const tree = this.model.treeFor(workspaceId, m);
      if (!tree) continue;
      const workArea = this.workspaceManager.getWorkAreaForMonitor(workspaceId, m);
      frames.push(...flattenToFrames(tree, workArea));
    }

    const target = findWindowInDirection(frames, focused, direction);
    if (target) target.focus(global.get_current_time());
  }

  private swapInDirection(direction: Direction): void {
    const focused = this.tracker.getFocused();
    if (!focused) return;
    const workspaceId = this.workspaceManager.getWorkspaceIdForWindow(focused);
    const monitorCount = this.workspaceManager.getMonitorCount();

    const frames: WindowFrame[] = [];
    const trees: Array<TreeNode | null> = [];
    for (let m = 0; m < monitorCount; m += 1) {
      const tree = this.model.treeFor(workspaceId, m);
      trees.push(tree);
      if (!tree) continue;
      const workArea = this.workspaceManager.getWorkAreaForMonitor(workspaceId, m);
      frames.push(...flattenToFrames(tree, workArea));
    }

    const target = findWindowInDirection(frames, focused, direction);
    if (!target) return;
    if (!swapWindowsInTrees(trees, focused, target)) return;

    // If the swap crosses monitors, each window will emit an onMoved event
    // (via the monitor-transition path in WindowTracker) after LayoutApplier
    // moves it. Mark them so the onMoved listener ignores that next event —
    // otherwise it would remove+reinsert and clobber the swap.
    const focusedMon = this.workspaceManager.getMonitorIndexForWindow(focused);
    const targetMon = this.workspaceManager.getMonitorIndexForWindow(target);
    if (focusedMon !== targetMon) {
      this.pendingCrossMonitorSwap.add(focused);
      this.pendingCrossMonitorSwap.add(target);
    }

    this.requestRelayout();
  }

  private moveInDirection(direction: Direction): void {
    const focused = this.tracker.getFocused();
    if (!focused) return;
    if (this.floating.isFloating(focused)) return;

    const workspaceId = this.workspaceManager.getWorkspaceIdForWindow(focused);
    const sourceMon = this.workspaceManager.getMonitorIndexForWindow(focused);
    const monitorCount = this.workspaceManager.getMonitorCount();

    const frames: WindowFrame[] = [];
    const trees: Array<TreeNode | null> = [];
    for (let m = 0; m < monitorCount; m += 1) {
      const tree = this.model.treeFor(workspaceId, m);
      trees.push(tree);
      if (!tree) continue;
      const workArea = this.workspaceManager.getWorkAreaForMonitor(workspaceId, m);
      frames.push(...flattenToFrames(tree, workArea));
    }

    const target = findWindowInDirection(frames, focused, direction);
    const sourceTree = this.model.treeFor(workspaceId, sourceMon);
    const focusedLeaf = sourceTree ? findLeaf(sourceTree, focused) : null;

    // Boundary: no neighbor. If focused has a sibling, rotate the parent split
    // so its axis matches the move direction and place focused on the
    // direction-side child slot.
    if (!target) {
      if (!focusedLeaf || !focusedLeaf.parent) return;
      const parent = focusedLeaf.parent;
      const wantedAxis = directionAxis(direction);
      const wantsFirst = direction === "left" || direction === "up";
      const sibling = parent.first === focusedLeaf ? parent.second : parent.first;
      const alreadyOnTargetSide = wantsFirst ? parent.first === focusedLeaf : parent.second === focusedLeaf;
      if (parent.axis === wantedAxis && alreadyOnTargetSide) return;
      parent.axis = wantedAxis;
      parent.ratio = 0.5;
      parent.first = wantsFirst ? focusedLeaf : sibling;
      parent.second = wantsFirst ? sibling : focusedLeaf;
      this.requestRelayout();
      return;
    }

    // Bug fix: if focused and target are siblings under a split whose axis
    // matches the move direction, the proper "move toward sibling" semantic
    // is a swap (otherwise removing + re-inserting next to the sibling lands
    // focused exactly where it was).
    const targetLeafSrc = sourceTree ? findLeaf(sourceTree, target) : null;
    if (
      focusedLeaf && targetLeafSrc &&
      focusedLeaf.parent && focusedLeaf.parent === targetLeafSrc.parent &&
      focusedLeaf.parent.axis === directionAxis(direction)
    ) {
      if (!swapWindowsInTrees(trees, focused, target)) return;
      this.requestRelayout();
      return;
    }

    const srcFrame = frames.find((f) => f.window === focused);
    const tgtFrame = frames.find((f) => f.window === target);
    if (!srcFrame || !tgtFrame) return;

    const targetMon = this.workspaceManager.getMonitorIndexForWindow(target);
    const { axis, place } = chooseInsertion(direction, srcFrame, tgtFrame);

    // Validate target tree/leaf BEFORE mutating the model, so a transient
    // drift can't drop focused from the layout without re-inserting it.
    // The LeafNode reference survives removeWindow even if the source and
    // target are in the same tree (only the removed leaf's parent and its
    // sibling's parent pointer are touched), so capturing it here is safe.
    const targetTreeBefore = this.model.treeFor(workspaceId, targetMon);
    if (!targetTreeBefore) return;
    const targetLeaf = findLeaf(targetTreeBefore, target);
    if (!targetLeaf) return;

    this.model.removeWindow(focused);
    const targetTree = this.model.treeFor(workspaceId, targetMon);
    if (!targetTree) return;
    const newRoot = insertNextTo(targetTree, targetLeaf, makeLeaf(focused), axis, 0.5, place);
    this.model.setTree(workspaceId, targetMon, newRoot);

    if (sourceMon !== targetMon) {
      this.pendingCrossMonitorSwap.add(focused);
    }

    this.requestRelayout();
  }

  private resizeInDirection(direction: Direction): void {
    const focused = this.tracker.getFocused();
    if (!focused) return;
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
        const next = Math.min(0.9, Math.max(0.1, split.ratio + delta));
        if (next === split.ratio) return;
        split.ratio = next;
        this.requestRelayout();
        return;
      }
      node = split;
      split = split.parent;
    }
  }

  private toggleSplitOrientation(): void {
    const focused = this.tracker.getFocused();
    if (!focused) return;
    if (this.floating.isFloating(focused)) return;

    const workspaceId = this.workspaceManager.getWorkspaceIdForWindow(focused);
    const sourceMon = this.workspaceManager.getMonitorIndexForWindow(focused);
    const sourceTree = this.model.treeFor(workspaceId, sourceMon);
    if (!sourceTree) return;

    const focusedLeaf = findLeaf(sourceTree, focused);
    if (!focusedLeaf || !focusedLeaf.parent) return;

    const parent = focusedLeaf.parent;
    parent.axis = parent.axis === "vertical" ? "horizontal" : "vertical";
    this.requestRelayout();
  }

  getFloatingWindows(): Map<MetaWindow, { x: number; y: number; width: number; height: number }> {
    return this.floating.getFloatingWindows();
  }

  private requestRelayout(): void {
    if (!this.started || this.relayoutSourceId !== null) {
      return;
    }

    this.relayoutSourceId = GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
      this.relayoutSourceId = null;
      this.performRelayout();
      return GLib.SOURCE_REMOVE;
    });
  }

  private performRelayout(): void {
    if (!this.started) {
      return;
    }

    if (this.applying) {
      this.log.warn("relayout re-entered while applying - skipped");
      return;
    }

    const workspaceId = this.workspaceManager.getActiveWorkspaceId();
    const monitorCount = this.workspaceManager.getMonitorCount();

    const allFrames: WindowFrame[] = [];
    for (let monitorIndex = 0; monitorIndex < monitorCount; monitorIndex += 1) {
      const tree = this.model.treeFor(workspaceId, monitorIndex);
      if (!tree) continue;

      const workArea = this.workspaceManager.getWorkAreaForMonitor(workspaceId, monitorIndex);
      const strategy = this.registry.getFor(workspaceId, monitorIndex);
      const frames = strategy.flatten(tree, workArea).filter(
        (f) => this.tracker.isManaged(f.window),
      );
      allFrames.push(...frames);
    }

    this.log.debug(
      "relayout: %d windows on workspace %d across %d monitors",
      allFrames.length,
      workspaceId,
      monitorCount,
    );

    this.applying = true;
    try {
      this.applier.apply(allFrames);
    } finally {
      this.applying = false;
    }
  }

  private handleMonitorsChanged(): void {
    if (!this.started) return;

    const monitorCount = this.workspaceManager.getMonitorCount();
    this.log.info("monitors-changed: %d monitors", monitorCount);

    // Phase 1: collect orphan windows from trees keyed to removed monitors,
    // preserving the depth-first order they appeared in within each dying tree
    // so the merge can place them in a stable, predictable sequence.
    const orphans: MetaWindow[] = [];
    const orphanSet = new Set<MetaWindow>();
    for (const k of this.model.keys()) {
      if (k.monitorIndex < monitorCount) continue;
      const tree = this.model.treeFor(k.workspaceId, k.monitorIndex);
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
      const merged = mergeOrphansIntoTree(target, windows, workArea);
      this.model.setTree(ws, mon, merged);
      this.log.debug(
        "merged %d orphans into workspace %d monitor %d",
        windows.length, ws, mon,
      );
    }

    this.requestRelayout();
  }
}
