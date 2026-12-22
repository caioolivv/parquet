// SPDX-License-Identifier: GPL-3.0-or-later

// The top bar's button: sets the current screen's layout mode, and starts
// picking a window to edit its rules. Its menu is rebuilt each time it opens,
// from what the Coordinator reports then.

import Gio from "gi://Gio";
import St from "gi://St";

import { gettext as _, Extension } from "resource:///org/gnome/shell/extensions/extension.js";
import * as Main from "resource:///org/gnome/shell/ui/main.js";
import * as PanelMenu from "resource:///org/gnome/shell/ui/panelMenu.js";
import * as PopupMenu from "resource:///org/gnome/shell/ui/popupMenu.js";

import { fmt, N_ } from "../model/Format.js";
import type { LayoutMode } from "../model/LayoutModes.js";
import { ornamentIcon } from "../shell/ShellPrivate.js";

const PANEL_ROLE = "parquet";
const PANEL_BOX = "right";
const PANEL_POSITION = 0;

// The modes' icons ship with the extension, in its icons/ folder. Tiling and
// no tiling are GNOME Icon Library's blocks-symbolic and windows-symbolic,
// which the icon theme does not have; focus mode is GNOME's new-window icon
// without its plus. Looked up from the extension's folder, which holds every
// module, so the result does not depend on where this one sits in it.
const icon = (file: string) => (): Gio.Icon => {
  const dir = Extension.lookupByURL(import.meta.url)!.dir;
  return new Gio.FileIcon({ file: dir.resolve_relative_path(`icons/${file}`) });
};
const ICONS: Record<LayoutMode, () => Gio.Icon> = {
  tiling: icon("tiling-mode-symbolic.svg"),
  none: icon("tiling-off-symbolic.svg"),
  focus: icon("tiling-focus-mode-symbolic.svg"),
};

// Marked here, translated where shown: gettext needs the extension loaded.
const LABELS: Record<LayoutMode, string> = {
  tiling: N_("Tiling"),
  none: N_("No Tiling"),
  focus: N_("Focus Mode"),
};

// What the button asks of the Coordinator.
export interface PanelHost {
  // The screen the button acts on: the focused window's, or the active
  // workspace on the pointer's monitor.
  currentScreen(): { workspaceId: number; monitorIndex: number };
  modeOf(workspaceId: number, monitorIndex: number): LayoutMode;
  wantsFocus(workspaceId: number, monitorIndex: number): boolean;
  setMode(workspaceId: number, monitorIndex: number, mode: LayoutMode): void;
  pickWindow(): void;
}

export class PanelIndicator {
  private readonly button: PanelMenu.Button;
  private readonly icon: St.Widget & { gicon: unknown };
  private iconMode: LayoutMode | null = null;

  constructor(private readonly host: PanelHost) {
    this.button = new PanelMenu.Button(0.5, "Parquet", false);
    // Narrower than the shell's 12px a side: the icon keeps its own padding.
    this.button.set_style("-natural-hpadding: 6px; -minimum-hpadding: 4px;");
    this.icon = new St.Icon({ style_class: "system-status-icon" });
    this.button.add_child(this.icon);
    this.menu.connect("open-state-changed", (_menu: unknown, open: unknown) => {
      if (open === true) this.rebuild();
    });
    Main.panel.addToStatusArea(PANEL_ROLE, this.button, PANEL_POSITION, PANEL_BOX);
    // An empty menu refuses to open, so it is filled once now as well.
    this.rebuild();
    this.refresh();
  }

  // Shows the current screen's mode on the button.
  refresh(): void {
    const { workspaceId, monitorIndex } = this.host.currentScreen();
    const mode = this.host.modeOf(workspaceId, monitorIndex);
    if (mode === this.iconMode) return;
    this.iconMode = mode;
    this.icon.gicon = ICONS[mode]();
  }

  destroy(): void {
    this.button.destroy();
  }

  // A button made with its menu has a PopupMenu, not the dummy one.
  private get menu(): PopupMenu.PopupMenu {
    return this.button.menu as PopupMenu.PopupMenu;
  }

  private rebuild(): void {
    const menu = this.menu;
    menu.removeAll();
    const { workspaceId, monitorIndex } = this.host.currentScreen();
    const mode = this.host.modeOf(workspaceId, monitorIndex);
    const waiting = mode === "tiling" && this.host.wantsFocus(workspaceId, monitorIndex);
    menu.addMenuItem(
      new PopupMenu.PopupSeparatorMenuItem(
        fmt(_("Workspace %d, Monitor %d"), workspaceId + 1, monitorIndex + 1),
      ),
    );
    for (const choice of ["tiling", "none", "focus"] as const) {
      const label =
        choice === "focus" && waiting ? _("Focus Mode (when there are two windows)") : _(LABELS[choice]);
      const item = new PopupMenu.PopupImageMenuItem(label, ICONS[choice]());
      const on = (choice === mode && !waiting) || (choice === "focus" && waiting);
      item.setOrnament(on ? PopupMenu.Ornament.DOT : PopupMenu.Ornament.NO_DOT);
      // The shell puts the dot after the label when an item has an icon;
      // first, the three dots line up as one radio group.
      const dot = ornamentIcon(item);
      if (dot) item.set_child_at_index(dot, 0);
      item.connect("activate", () => {
        this.host.setMode(workspaceId, monitorIndex, choice);
        this.refresh();
      });
      menu.addMenuItem(item);
    }

    menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
    const pick = new PopupMenu.PopupMenuItem(_("Pick a Window…"));
    pick.connect("activate", () => this.host.pickWindow());
    menu.addMenuItem(pick);

    menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
    const prefs = new PopupMenu.PopupMenuItem(_("Preferences"));
    prefs.connect("activate", () => Extension.lookupByURL(import.meta.url)?.openPreferences());
    menu.addMenuItem(prefs);
  }
}
