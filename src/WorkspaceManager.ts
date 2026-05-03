import { Coordinate } from "./Coordinate.js";
import type { MetaWindow, MetaWorkspace, WorkAreaRect } from "./types.js";

type VoidCallback = () => void;

export class WorkspaceManager {
  private readonly signalIds: number[] = [];

  onActiveWorkspaceChanged(callback: VoidCallback): () => void {
    const id = global.workspace_manager.connect(
      "active-workspace-changed",
      () => {
        callback();
      },
    );

    this.signalIds.push(id);

    return () => {
      const index = this.signalIds.indexOf(id);
      if (index >= 0) {
        this.signalIds.splice(index, 1);
      }
      global.workspace_manager.disconnect(id);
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

  getActiveWorkArea(): WorkAreaRect {
    return this.getWorkAreaForWorkspace(this.getActiveWorkspaceId());
  }

  getWorkAreaForWorkspace(workspaceId: number): WorkAreaRect {
    const workspace = global.workspace_manager.get_workspace_by_index(
      workspaceId,
    ) as MetaWorkspace | null;
    if (
      workspace &&
      typeof workspace.get_work_area_all_monitors === "function"
    ) {
      const rect = workspace.get_work_area_all_monitors();
      return Coordinate.fromRect(rect).toRect();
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
    while (this.signalIds.length > 0) {
      const id = this.signalIds.pop();
      if (id !== undefined) {
        global.workspace_manager.disconnect(id);
      }
    }
  }

  private getActiveWorkspace(): MetaWorkspace | null {
    return global.workspace_manager.get_active_workspace() as MetaWorkspace | null;
  }
}
