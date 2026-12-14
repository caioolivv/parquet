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

export class LayoutModes<Workspace> {
  // Per workspace, the monitors with tiling off; the value is whether their
  // windows are still to be scattered.
  private readonly off = new Map<Workspace, Map<number, boolean>>();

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
  }

  entries(): Array<{ workspace: Workspace; monitor: number }> {
    return [...this.off].flatMap(([workspace, monitors]) =>
      [...monitors.keys()].map((monitor) => ({ workspace, monitor })));
  }

  clear(): void {
    this.off.clear();
  }
}
