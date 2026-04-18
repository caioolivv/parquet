import type { MetaWindow } from "./types.js";

export class LayoutModel {
  private readonly workspaceWindows = new Map<number, MetaWindow[]>();

  addWindow(workspaceId: number, window: MetaWindow): void {
    const windows = this.workspaceWindows.get(workspaceId) ?? [];
    if (!windows.includes(window)) {
      windows.push(window);
      this.workspaceWindows.set(workspaceId, windows);
    }
  }

  removeWindow(window: MetaWindow): void {
    for (const [workspaceId, windows] of this.workspaceWindows) {
      const next = windows.filter((candidate) => candidate !== window);
      if (next.length !== windows.length) {
        this.workspaceWindows.set(workspaceId, next);
      }
    }
  }

  windowsForWorkspace(workspaceId: number): MetaWindow[] {
    const windows = this.workspaceWindows.get(workspaceId) ?? [];
    return [...windows];
  }

  clear(): void {
    this.workspaceWindows.clear();
  }
}
