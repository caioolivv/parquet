// SPDX-License-Identifier: GPL-3.0-or-later

// Which (workspace, monitor) pairs have tiling turned off (PR-15). Tiling is
// the default, and focus mode's state is FocusMode's own.
//
// A workspace is identified by whatever token the caller passes (the Meta
// workspace itself), not its index, so removing an earlier workspace does not
// hand one workspace's mode to another.
//
// Pure: no gi:// imports, so it is unit-tested under Node.

export type LayoutMode = "tiling" | "none" | "focus";

// A mode's shortcut switches into it from any mode, and back to tiling from it.
export function nextMode(current: LayoutMode, pressed: Exclude<LayoutMode, "tiling">): LayoutMode {
  return current === pressed ? "tiling" : pressed;
}

// Where each workspace index went after workspaces were removed, added or
// reordered: its new index, or null if that workspace is gone.
export function renumbering<Workspace>(
  before: readonly Workspace[], after: readonly Workspace[],
): (index: number) => number | null {
  return (index) => {
    const now = index < before.length ? after.indexOf(before[index]) : -1;
    return now < 0 ? null : now;
  };
}

export class LayoutModes<Workspace> {
  // Per workspace, the monitors with tiling off; the value is whether their
  // windows are still to be scattered.
  private readonly off = new Map<Workspace, Map<number, boolean>>();
  // Per workspace, the monitors configured to be in focus mode that could
  // not enter it yet (PR-23): they do once they hold two tiled windows and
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
      if (!monitors) this.focusWanted.set(workspace, monitors = new Set());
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
    if (!monitors) this.off.set(workspace, monitors = new Map());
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

  entries(): Array<{ workspace: Workspace; monitor: number }> {
    return [...this.off].flatMap(([workspace, monitors]) =>
      [...monitors.keys()].map((monitor) => ({ workspace, monitor })));
  }

  clear(): void {
    this.off.clear();
    this.focusWanted.clear();
  }
}
