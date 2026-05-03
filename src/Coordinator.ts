import GLib from "gi://GLib";
import { LayoutApplier } from "./LayoutApplier.js";
import { LayoutModel } from "./LayoutModel.js";
import { Logger } from "./Logger.js";
import { StrategyRegistry } from "./StrategyRegistry.js";
import type { MetaWindow } from "./types.js";
import { WindowTracker } from "./WindowTracker.js";
import { WorkspaceManager } from "./WorkspaceManager.js";
import type { Settings } from "./Settings.js";

export class Coordinator {
  private readonly log = new Logger("Coordinator");
  private readonly tracker = new WindowTracker();
  private readonly model = new LayoutModel();
  private readonly registry = new StrategyRegistry();
  private readonly applier = new LayoutApplier();
  private readonly workspaceManager = new WorkspaceManager();
  private readonly unsubscribers: Array<() => void> = [];
  private readonly settings: Settings | undefined;

  private relayoutSourceId: number | null = null;
  private started = false;
  private applying = false;

  constructor(settings?: Settings) {
    this.settings = settings;
  }

  start(): void {
    if (this.started) {
      return;
    }

    this.started = true;

    const initialWindows = this.workspaceManager.listAllWindows();
    this.log.info("starting, %d initial windows", initialWindows.length);
    this.tracker.start(initialWindows);

    // Seed the tree with pre-existing windows, each treating the previous as "focused"
    // so the dwindle algorithm produces a reasonable initial layout.
    let prevWindow: MetaWindow | null = null;
    for (const window of this.tracker.getManagedWindows()) {
      const workspaceId = this.workspaceManager.getWorkspaceIdForWindow(window);
      const workArea = this.workspaceManager.getWorkAreaForWorkspace(workspaceId);
      const strategy = this.registry.getForWorkspace(workspaceId);
      this.model.insertWindow(workspaceId, window, prevWindow, strategy, workArea);
      prevWindow = window;
    }

    this.unsubscribers.push(
      this.tracker.onAdded((window, ctx) => {
        const workspaceId = this.workspaceManager.getWorkspaceIdForWindow(window);
        const workArea = this.workspaceManager.getWorkAreaForWorkspace(workspaceId);
        const strategy = this.registry.getForWorkspace(workspaceId);
        this.model.insertWindow(workspaceId, window, ctx.focusAtCreation, strategy, workArea);
        this.requestRelayout();
      }),
    );

    this.unsubscribers.push(
      this.tracker.onRemoved((window) => {
        this.model.removeWindow(window);
        this.requestRelayout();
      }),
    );

    this.unsubscribers.push(
      this.tracker.onMoved((window) => {
        this.model.removeWindow(window);
        const workspaceId = this.workspaceManager.getWorkspaceIdForWindow(window);
        const workArea = this.workspaceManager.getWorkAreaForWorkspace(workspaceId);
        const strategy = this.registry.getForWorkspace(workspaceId);
        const focused = this.tracker.getFocused();
        this.model.insertWindow(workspaceId, window, focused, strategy, workArea);
        this.requestRelayout();
      }),
    );

    this.unsubscribers.push(
      this.workspaceManager.onActiveWorkspaceChanged(() => {
        this.requestRelayout();
      }),
    );

    this.requestRelayout();
  }

  destroy(): void {
    if (!this.started) {
      return;
    }

    this.started = false;
    this.log.info("stopping");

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
    const workArea = this.workspaceManager.getActiveWorkArea();
    const strategy = this.registry.getForWorkspace(workspaceId);

    const tree = this.model
      .treeForWorkspace(workspaceId);

    // Flatten the tree, then drop any frames whose window became unmanaged
    // between the removal event and this idle-scheduled relayout.
    const frames = strategy.flatten(tree, workArea).filter(
      (f) => this.tracker.isManaged(f.window),
    );
    this.log.debug("relayout: %d windows on workspace %d", frames.length, workspaceId);

    this.applying = true;
    try {
      this.applier.apply(frames);
    } finally {
      this.applying = false;
    }
  }
}
