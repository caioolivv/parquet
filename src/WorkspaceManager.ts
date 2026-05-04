import * as Main from "resource:///org/gnome/shell/ui/main.js";
import { Coordinate } from "./Coordinate.js";
import type { MetaWindow, MetaWorkspace, WorkAreaRect } from "./types.js";

type VoidCallback = () => void;

export class WorkspaceManager {
  private readonly workspaceManagerSignalIds: number[] = [];
  private readonly layoutManagerSignalIds: number[] = [];

  onActiveWorkspaceChanged(callback: VoidCallback): () => void {
    const id = global.workspace_manager.connect(
      "active-workspace-changed",
      () => {
        callback();
      },
    );

    this.workspaceManagerSignalIds.push(id);

    return () => {
      const index = this.workspaceManagerSignalIds.indexOf(id);
      if (index >= 0) {
        this.workspaceManagerSignalIds.splice(index, 1);
      }
      global.workspace_manager.disconnect(id);
    };
  }

  onMonitorsChanged(callback: VoidCallback): () => void {
    // monitors-changed lives on Main.layoutManager (and the underlying
    // MonitorManager), not on Meta.Display.
    const id = Main.layoutManager.connect("monitors-changed", () => {
      callback();
    });

    this.layoutManagerSignalIds.push(id);

    return () => {
      const index = this.layoutManagerSignalIds.indexOf(id);
      if (index >= 0) {
        this.layoutManagerSignalIds.splice(index, 1);
      }
      Main.layoutManager.disconnect(id);
    };
  }

  getActiveWorkspaceId(): number {
    const workspace = this.getActiveWorkspace();
    if (workspace && typeof workspace.index === "function") {
      return workspace.index();
    }
    return 0;
  }

  getWorkspaceIdForWindow(window: MetaWindow): number {
    const workspace = window.get_workspace() as MetaWorkspace | null;
    if (workspace && typeof workspace.index === "function") {
      return workspace.index();
    }
    return this.getActiveWorkspaceId();
  }

  getMonitorIndexForWindow(window: MetaWindow): number {
    if (typeof window.get_monitor === "function") {
      const idx = window.get_monitor();
      return typeof idx === "number" && idx >= 0 ? idx : 0;
    }
    return 0;
  }

  getMonitorCount(): number {
    if (typeof global.display.get_n_monitors === "function") {
      const n = global.display.get_n_monitors();
      return typeof n === "number" && n > 0 ? n : 1;
    }
    return 1;
  }

  getWorkAreaForMonitor(workspaceId: number, monitorIndex: number): WorkAreaRect {
    const workspace = global.workspace_manager.get_workspace_by_index(
      workspaceId,
    ) as MetaWorkspace | null;
    if (workspace) {
      if (typeof workspace.get_work_area_for_monitor === "function") {
        return Coordinate.fromRect(workspace.get_work_area_for_monitor(monitorIndex)).toRect();
      }
      if (typeof workspace.get_work_area_all_monitors === "function") {
        return Coordinate.fromRect(workspace.get_work_area_all_monitors()).toRect();
      }
    }

    return { x: 0, y: 0, width: 1, height: 1 };
  }

  listAllWindows(): MetaWindow[] {
    const windows: MetaWindow[] = [];
    const total = global.workspace_manager.get_n_workspaces();

    for (let index = 0; index < total; index += 1) {
      const workspace = global.workspace_manager.get_workspace_by_index(
        index,
      ) as MetaWorkspace | null;
      if (!workspace || typeof workspace.list_windows !== "function") {
        continue;
      }

      for (const window of workspace.list_windows()) {
        windows.push(window);
      }
    }

    return windows;
  }

  destroy(): void {
    while (this.workspaceManagerSignalIds.length > 0) {
      const id = this.workspaceManagerSignalIds.pop();
      if (id !== undefined) {
        global.workspace_manager.disconnect(id);
      }
    }
    while (this.layoutManagerSignalIds.length > 0) {
      const id = this.layoutManagerSignalIds.pop();
      if (id !== undefined) {
        Main.layoutManager.disconnect(id);
      }
    }
  }

  private getActiveWorkspace(): MetaWorkspace | null {
    return global.workspace_manager.get_active_workspace() as MetaWorkspace | null;
  }
}
