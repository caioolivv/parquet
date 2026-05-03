import GLib from "gi://GLib";
import { LayoutApplier } from "./LayoutApplier.js";
import { LayoutEngine } from "./LayoutEngine.js";
import { LayoutModel } from "./LayoutModel.js";
import { Logger } from "./Logger.js";
import { WindowTracker } from "./WindowTracker.js";
import { WorkspaceManager } from "./WorkspaceManager.js";

export class Coordinator {
  private readonly log = new Logger("Coordinator");
  private readonly tracker = new WindowTracker();
  private readonly model = new LayoutModel();
  private readonly engine = new LayoutEngine();
  private readonly applier = new LayoutApplier();
  private readonly workspaceManager = new WorkspaceManager();
  private readonly unsubscribers: Array<() => void> = [];

  private relayoutSourceId: number | null = null;
  private started = false;
  private applying = false;

  start(): void {
    if (this.started) {
      return;
    }

    this.started = true;

    const initialWindows = this.workspaceManager.listAllWindows();
    this.log.info("starting, %d initial windows", initialWindows.length);
    this.tracker.start(initialWindows);

    for (const window of this.tracker.getManagedWindows()) {
      const workspaceId = this.workspaceManager.getWorkspaceIdForWindow(window);
      this.model.addWindow(workspaceId, window);
    }

    this.unsubscribers.push(
      this.tracker.onAdded((window) => {
        const workspaceId =
          this.workspaceManager.getWorkspaceIdForWindow(window);
        this.model.addWindow(workspaceId, window);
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
        const workspaceId =
          this.workspaceManager.getWorkspaceIdForWindow(window);
        this.model.addWindow(workspaceId, window);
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
      this.log.warn("relayout re-entered while applying — skipped");
      return;
    }

    const workspaceId = this.workspaceManager.getActiveWorkspaceId();
    const windows = this.model
      .windowsForWorkspace(workspaceId)
      .filter((window) => this.tracker.isManaged(window));

    const workArea = this.workspaceManager.getActiveWorkArea();
    const frames = this.engine.calculateFrames(windows, workArea);
    this.log.debug("relayout: %d windows on workspace %d", windows.length, workspaceId);

    this.applying = true;
    try {
      this.applier.apply(frames);
    } finally {
      this.applying = false;
    }
  }
}
