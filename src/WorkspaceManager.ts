// SPDX-License-Identifier: GPL-3.0-or-later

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

  // The signals after which a workspace may have a new index.
  onWorkspacesRenumbered(callback: VoidCallback): () => void {
    const ids = (["workspace-added", "workspace-removed", "workspaces-reordered"] as const).map(
      (signal) => global.workspace_manager.connect(signal, () => callback()),
    );
    this.workspaceManagerSignalIds.push(...ids);

    return () => {
      for (const id of ids) {
        const index = this.workspaceManagerSignalIds.indexOf(id);
        if (index < 0) continue;
        this.workspaceManagerSignalIds.splice(index, 1);
        global.workspace_manager.disconnect(id);
      }
    };
  }

  // Every workspace, at its index.
  getWorkspaces(): unknown[] {
    return Array.from(
      { length: global.workspace_manager.get_n_workspaces() },
      (_, i) => global.workspace_manager.get_workspace_by_index(i),
    );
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

  // Strict variants: null when the window's workspace/monitor can't be
  // determined, instead of guessing. Callers whose decision would be *wrong*
  // under a guess want these -- the maximize policy compares a window against
  // the focused one, and the fallbacks below resolve to the active workspace
  // and monitor 0, which is exactly what the focused window almost always is,
  // so an indeterminate read would silently compare equal.
  getWorkspaceIdForWindowStrict(window: MetaWindow): number | null {
    const workspace = window.get_workspace() as MetaWorkspace | null;
    if (workspace && typeof workspace.index === "function") {
      return workspace.index();
    }
    return null;
  }

  getMonitorIndexForWindowStrict(window: MetaWindow): number | null {
    if (typeof window.get_monitor === "function") {
      const idx = window.get_monitor();
      return typeof idx === "number" && idx >= 0 ? idx : null;
    }
    return null;
  }

  getWorkspaceIdForWindow(window: MetaWindow): number {
    return this.getWorkspaceIdForWindowStrict(window) ?? this.getActiveWorkspaceId();
  }

  getMonitorIndexForWindow(window: MetaWindow): number {
    return this.getMonitorIndexForWindowStrict(window) ?? 0;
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
