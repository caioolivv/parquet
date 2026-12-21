// SPDX-License-Identifier: GPL-3.0-or-later

// Which (workspace, monitor) pairs have tiling turned off; tiling is the
// default, and focus mode's state is FocusMode's own. A workspace is
// identified by the token the caller passes (the Meta workspace), not its
// index, so removing an earlier workspace hands no mode to another. Pure.

export type LayoutMode = "tiling" | "none" | "focus";

// A mode's shortcut switches into it from any mode, and back to tiling from it.
export function nextMode(current: LayoutMode, pressed: Exclude<LayoutMode, "tiling">): LayoutMode {
  return current === pressed ? "tiling" : pressed;
}

// Where each workspace index went after workspaces were removed, added or
// reordered: its new index, or null if that workspace is gone.
export function renumbering<Workspace>(
  before: readonly Workspace[],
  after: readonly Workspace[],
): (index: number) => number | null {
  return (index) => {
    const now = index < before.length ? after.indexOf(before[index]) : -1;
    return now < 0 ? null : now;
  };
}

// LayoutModes as plain data, workspaces by index.
export type SavedModes = {
  off: Array<{ workspace: number; monitor: number; scatterPending: boolean }>;
  focusWanted: Array<{ workspace: number; monitor: number }>;
};

export class LayoutModes<Workspace> {
  // Per workspace, the monitors with tiling off; the value is whether their
  // windows are still to be scattered.
  private readonly off = new Map<Workspace, Map<number, boolean>>();
  // Per workspace, the monitors configured to be in focus mode that could
  // not enter it yet: they do once they hold two tiled windows and
  // one is focused.
  private readonly focusWanted = new Map<Workspace, Set<number>>();

  wantsFocus(workspace: Workspace, monitor: number): boolean {
    return this.focusWanted.get(workspace)?.has(monitor) ?? false;
  }

  hasFocusWanted(): boolean {
    return this.focusWanted.size > 0;
  }

  setFocusWanted(workspace: Workspace, monitor: number, wanted: boolean): void {
    let monitors = this.focusWanted.get(workspace);
    if (wanted) {
      if (!monitors) this.focusWanted.set(workspace, (monitors = new Set()));
      monitors.add(monitor);
      return;
    }
    monitors?.delete(monitor);
    if (monitors?.size === 0) this.focusWanted.delete(workspace);
  }

  isNoTiling(workspace: Workspace, monitor: number): boolean {
    return this.off.get(workspace)?.has(monitor) ?? false;
  }

  turnTilingOff(workspace: Workspace, monitor: number): void {
    let monitors = this.off.get(workspace);
    if (!monitors) this.off.set(workspace, (monitors = new Map()));
    monitors.set(monitor, true);
  }

  turnTilingOn(workspace: Workspace, monitor: number): void {
    const monitors = this.off.get(workspace);
    monitors?.delete(monitor);
    if (monitors?.size === 0) this.off.delete(workspace);
  }

  // Whether the key's windows are to be scattered now: once after tiling is
  // turned off, and never again, so the user's own placement stands.
  takePendingScatter(workspace: Workspace, monitor: number): boolean {
    const monitors = this.off.get(workspace);
    if (!monitors?.get(monitor)) return false;
    monitors.set(monitor, false);
    return true;
  }

  // Forgets the monitors that are gone.
  prune(monitorCount: number): void {
    for (const [workspace, monitors] of this.off) {
      for (const monitor of [...monitors.keys()]) {
        if (monitor >= monitorCount) this.turnTilingOn(workspace, monitor);
      }
    }
    for (const [workspace, monitors] of this.focusWanted) {
      for (const monitor of [...monitors]) {
        if (monitor >= monitorCount) this.setFocusWanted(workspace, monitor, false);
      }
    }
  }

  // Forgets the workspaces that are gone.
  retain(workspaces: readonly Workspace[]): void {
    for (const workspace of [...this.off.keys()]) {
      if (!workspaces.includes(workspace)) this.off.delete(workspace);
    }
    for (const workspace of [...this.focusWanted.keys()]) {
      if (!workspaces.includes(workspace)) this.focusWanted.delete(workspace);
    }
  }

  // Everything as plain data, each workspace by its index (`indexOf`, null
  // for one that is gone).
  snapshot(indexOf: (workspace: Workspace) => number | null): SavedModes {
    const off = [...this.off].flatMap(([workspace, monitors]) => {
      const index = indexOf(workspace);
      return index === null
        ? []
        : [...monitors].map(([monitor, scatterPending]) => ({ workspace: index, monitor, scatterPending }));
    });
    const focusWanted = [...this.focusWanted].flatMap(([workspace, monitors]) => {
      const index = indexOf(workspace);
      return index === null ? [] : [...monitors].map((monitor) => ({ workspace: index, monitor }));
    });
    return { off, focusWanted };
  }

  // Replaces everything with `saved`, on the workspaces `workspaceAt` still
  // finds.
  restore(saved: SavedModes, workspaceAt: (index: number) => Workspace | null): void {
    this.clear();
    for (const { workspace: index, monitor, scatterPending } of saved.off) {
      const workspace = workspaceAt(index);
      if (workspace === null) continue;
      this.turnTilingOff(workspace, monitor);
      if (!scatterPending) this.takePendingScatter(workspace, monitor);
    }
    for (const { workspace: index, monitor } of saved.focusWanted) {
      const workspace = workspaceAt(index);
      if (workspace !== null) this.setFocusWanted(workspace, monitor, true);
    }
  }

  entries(): Array<{ workspace: Workspace; monitor: number }> {
    return [...this.off].flatMap(([workspace, monitors]) =>
      [...monitors.keys()].map((monitor) => ({ workspace, monitor })),
    );
  }

  clear(): void {
    this.off.clear();
    this.focusWanted.clear();
  }
}
