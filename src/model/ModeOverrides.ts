// SPDX-License-Identifier: GPL-3.0-or-later

// The layout mode each screen is configured to start in: the
// `default-layout-mode` key, outranked by `layout-mode-overrides` entries for
// a workspace index and a monitor connector (or every monitor). Pure, so the
// preferences window can use it too.

import type { LayoutMode } from "./LayoutModes.js";

export const LAYOUT_MODES: readonly LayoutMode[] = ["tiling", "none", "focus"];

// One entry of `layout-mode-overrides`. An empty connector means every
// monitor.
export type ModeOverride = { workspace: number; connector: string; mode: LayoutMode };

export type ModeConfig = { defaultMode: LayoutMode; overrides: readonly ModeOverride[] };

export function parseMode(value: unknown): LayoutMode | null {
  return typeof value === "string" && (LAYOUT_MODES as readonly string[]).includes(value)
    ? (value as LayoutMode)
    : null;
}

// The key's unpacked value, as [workspace, connector, mode] triples. Anything
// else, a negative or fractional workspace, or an unknown mode, is dropped.
export function parseOverrides(raw: unknown): ModeOverride[] {
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((entry): ModeOverride[] => {
    if (!Array.isArray(entry) || entry.length !== 3) return [];
    const [workspace, connector, mode] = entry as unknown[];
    const parsed = parseMode(mode);
    if (typeof workspace !== "number" || !Number.isInteger(workspace) || workspace < 0) return [];
    if (typeof connector !== "string" || parsed === null) return [];
    return [{ workspace, connector, mode: parsed }];
  });
}

export function serializeOverrides(overrides: readonly ModeOverride[]): Array<[number, string, string]> {
  return overrides.map((o) => [o.workspace, o.connector, o.mode]);
}

// The mode configured for one screen. A monitor shows as several connectors
// when it is mirrored; any of them matches. An entry for the connector wins
// over one for every monitor, which wins over the default; among equals, the
// first entry.
export function configuredMode(
  config: ModeConfig,
  workspace: number,
  connectors: readonly string[],
): LayoutMode {
  const forWorkspace = config.overrides.filter((o) => o.workspace === workspace);
  const exact = forWorkspace.find((o) => o.connector !== "" && connectors.includes(o.connector));
  if (exact) return exact.mode;
  const any = forWorkspace.find((o) => o.connector === "");
  return any?.mode ?? config.defaultMode;
}

// One screen as the extension sees it now: a workspace (by identity, so a
// renumbered workspace is the same screen), its index, and a monitor's index
// and connectors.
export type Screen<Workspace> = {
  workspace: Workspace;
  workspaceIndex: number;
  monitorIndex: number;
  connectors: readonly string[];
};

// Remembers the mode configured for each screen: a screen gets its configured
// mode once when it first appears and again only when the configuration
// changes, so a mode set by shortcut stays. Renumbered workspaces keep their
// modes. Mode state is kept by index (LayoutModes), so a monitor moved to
// another index is new; one unplugged is forgotten.
export class ConfiguredModes<Workspace> {
  private readonly applied = new Map<Workspace, Map<string, LayoutMode>>();

  // The screens whose configured mode is to be applied now, with that mode:
  // the new ones (`isNew`), and with `configChanged` those whose mode it
  // changed.
  // Forgets the workspaces and connectors no longer there.
  sync(
    screens: readonly Screen<Workspace>[],
    config: ModeConfig,
    configChanged: boolean,
  ): Array<{ screen: Screen<Workspace>; mode: LayoutMode; isNew: boolean }> {
    const out: Array<{ screen: Screen<Workspace>; mode: LayoutMode; isNew: boolean }> = [];
    const seen = new Map<Workspace, Set<string>>();
    for (const screen of screens) {
      const id = screenId(screen);
      let monitors = this.applied.get(screen.workspace);
      if (!monitors) this.applied.set(screen.workspace, (monitors = new Map()));
      let ids = seen.get(screen.workspace);
      if (!ids) seen.set(screen.workspace, (ids = new Set()));
      ids.add(id);
      const mode = configuredMode(config, screen.workspaceIndex, screen.connectors);
      const known = monitors.has(id);
      if (known && monitors.get(id) === mode) continue;
      monitors.set(id, mode);
      if (!known || configChanged) out.push({ screen, mode, isNew: !known });
    }
    for (const [workspace, monitors] of this.applied) {
      const ids = seen.get(workspace);
      if (!ids) {
        this.applied.delete(workspace);
        continue;
      }
      for (const id of [...monitors.keys()]) if (!ids.has(id)) monitors.delete(id);
    }
    return out;
  }

  // What has been applied, as plain data, each workspace by its index
  // (`indexOf`, null for one that is gone).
  snapshot(indexOf: (workspace: Workspace) => number | null): SavedConfiguredMode[] {
    return [...this.applied].flatMap(([workspace, monitors]) => {
      const index = indexOf(workspace);
      return index === null
        ? []
        : [...monitors].map(([screen, mode]) => ({ workspace: index, screen, mode }));
    });
  }

  // Replaces what has been applied with `saved`, on the workspaces
  // `workspaceAt` still finds, so the next sync treats those screens as known.
  restore(saved: readonly SavedConfiguredMode[], workspaceAt: (index: number) => Workspace | null): void {
    this.applied.clear();
    for (const { workspace: index, screen, mode } of saved) {
      const workspace = workspaceAt(index);
      if (workspace === null) continue;
      let monitors = this.applied.get(workspace);
      if (!monitors) this.applied.set(workspace, (monitors = new Map()));
      monitors.set(screen, mode);
    }
  }

  clear(): void {
    this.applied.clear();
  }
}

// One screen's applied mode, as plain data: `screen` is the key screenId
// gives it.
export type SavedConfiguredMode = { workspace: number; screen: string; mode: LayoutMode };

// A monitor at an index: what the mode's state is kept under, and which
// monitor it is, by its connectors when Mutter reports them.
function screenId(screen: Screen<unknown>): string {
  return `${screen.monitorIndex}:${[...screen.connectors].sort().join("+")}`;
}
