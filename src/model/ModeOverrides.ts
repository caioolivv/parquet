// SPDX-License-Identifier: GPL-3.0-or-later

// The layout mode each screen is configured to start in (PR-23): the
// `default-layout-mode` key, outranked by `layout-mode-overrides` entries for
// a workspace index and a monitor connector (or every monitor).
//
// Pure: no gi:// imports, so it is unit-tested under Node, and the
// preferences window can use it too.

import type { LayoutMode } from "./LayoutModes.js";

export const LAYOUT_MODES: readonly LayoutMode[] = ["tiling", "none", "focus"];

// One entry of `layout-mode-overrides`. An empty connector means every
// monitor.
export type ModeOverride = { workspace: number; connector: string; mode: LayoutMode };

export type ModeConfig = { defaultMode: LayoutMode; overrides: readonly ModeOverride[] };

export function parseMode(value: unknown): LayoutMode | null {
  return typeof value === "string" && (LAYOUT_MODES as readonly string[]).includes(value)
    ? value as LayoutMode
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
export function configuredMode(config: ModeConfig, workspace: number, connectors: readonly string[]): LayoutMode {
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

// Remembers the mode configured for each screen, so that a screen gets its
// configured mode once when it first appears, and again only when the
// configuration changes and gives it another: a mode the user set by
// shortcut on a screen whose configuration did not change stays. Workspaces
// renumbered (an empty one closing) keep their modes, even where their new
// index has another entry: that entry is recorded without being applied, so
// only a later change of it is.
//
// A screen is a workspace, a monitor index and its connectors. The mode's
// state is kept by index (LayoutModes), so a monitor that moves to another
// index is new and takes its configured mode there. One unplugged is
// forgotten, and takes its configured mode again when it is plugged back.
export class ConfiguredModes<Workspace> {
  private readonly applied = new Map<Workspace, Map<string, LayoutMode>>();

  // The screens whose configured mode is to be applied now, with that mode:
  // the new ones (`isNew`), and with `configChanged` those whose mode it
  // changed.
  // Forgets the workspaces and connectors no longer there.
  sync(
    screens: readonly Screen<Workspace>[], config: ModeConfig, configChanged: boolean,
  ): Array<{ screen: Screen<Workspace>; mode: LayoutMode; isNew: boolean }> {
    const out: Array<{ screen: Screen<Workspace>; mode: LayoutMode; isNew: boolean }> = [];
    const seen = new Map<Workspace, Set<string>>();
    for (const screen of screens) {
      const id = screenId(screen);
      let monitors = this.applied.get(screen.workspace);
      if (!monitors) this.applied.set(screen.workspace, monitors = new Map());
      let ids = seen.get(screen.workspace);
      if (!ids) seen.set(screen.workspace, ids = new Set());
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

  clear(): void {
    this.applied.clear();
  }
}

// A monitor at an index: what the mode's state is kept under, and which
// monitor it is, by its connectors when Mutter reports them.
function screenId(screen: Screen<unknown>): string {
  return `${screen.monitorIndex}:${[...screen.connectors].sort().join("+")}`;
}
