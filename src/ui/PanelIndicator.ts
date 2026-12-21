// SPDX-License-Identifier: GPL-3.0-or-later

// The top bar's button: sets the current screen's layout mode, and
// picks a window with the pointer to stop or start tiling it, in a dialog.
// Its menu is rebuilt each time it opens, from what the Coordinator reports
// then.

import Clutter from "gi://Clutter";
import Gio from "gi://Gio";
import GLib from "gi://GLib";
import Meta from "gi://Meta";
import Shell from "gi://Shell";
import St from "gi://St";

import { gettext as _, Extension, ngettext } from "resource:///org/gnome/shell/extensions/extension.js";
import * as Dialog from "resource:///org/gnome/shell/ui/dialog.js";
import * as Main from "resource:///org/gnome/shell/ui/main.js";
import * as ModalDialog from "resource:///org/gnome/shell/ui/modalDialog.js";
import * as PanelMenu from "resource:///org/gnome/shell/ui/panelMenu.js";
import * as PopupMenu from "resource:///org/gnome/shell/ui/popupMenu.js";

import { fmt, N_ } from "../model/Format.js";
import type { LayoutMode } from "../model/LayoutModes.js";
import { Logger } from "../model/Logger.js";
import type { MetaWindow } from "../model/types.js";
import { type PickCandidate, pickWindowAt } from "../model/WindowPick.js";
import { blacklistState, identifiersOf, titleOf } from "../model/WindowRules.js";
import { readAccentHex } from "../shell/Accent.js";
import type { PanelPlacement } from "../shell/Settings.js";
import { ornamentIcon, panelBoxes } from "../shell/ShellPrivate.js";

export const PANEL_ROLE = "parquet";
const ORGANIZER_UUID = "top-bar-organizer@julian.gse.jsts.xyz";
const EXTENSION_ACTIVE = 1;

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
  // Focus mode's thumbnails on screen, whose windows are themselves hidden.
  thumbnails(): Array<PickCandidate<MetaWindow> & { actor: unknown }>;
  blacklist(): string[];
  setBlacklist(entries: string[]): void;
}

export class PanelIndicator {
  private readonly log = new Logger("Panel");
  private readonly button: PanelMenu.Button;
  private readonly icon: St.Widget & { gicon: unknown };
  private iconMode: LayoutMode | null = null;
  private readonly picker: WindowPicker;
  private dialog: ModalDialog.ModalDialog | null = null;
  private readonly boxSignals: Array<[St.BoxLayout, number]> = [];
  private placeIdle: number | null = null;
  private pickIdle: number | null = null;

  constructor(
    private readonly host: PanelHost,
    private placement: PanelPlacement,
  ) {
    this.button = new PanelMenu.Button(0.5, "Parquet", false);
    // Narrower than the shell's 12px a side: the icon keeps its own padding.
    this.button.set_style("-natural-hpadding: 6px; -minimum-hpadding: 4px;");
    this.icon = new St.Icon({ style_class: "system-status-icon" });
    this.button.add_child(this.icon);
    this.picker = new WindowPicker(
      () => this.host.thumbnails(),
      (window) => this.onPicked(window),
    );
    this.menu.connect("open-state-changed", (_menu: unknown, open: unknown) => {
      if (open === true) this.rebuild();
    });
    Main.panel.addToStatusArea(PANEL_ROLE, this.button, placement.position, placement.box);
    // Top Bar Organizer re-sorts every section after any item is added; the
    // button goes back to its place afterwards unless it is left to it.
    for (const box of Object.values(panelBoxes())) {
      this.boxSignals.push([box, box.connect("child-added", () => this.schedulePlace())]);
    }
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

  setPlacement(placement: PanelPlacement): void {
    this.placement = placement;
    this.place(true);
  }

  destroy(): void {
    if (this.pickIdle !== null) GLib.source_remove(this.pickIdle);
    this.pickIdle = null;
    this.picker.end();
    this.dialog?.close();
    this.dialog = null;
    for (const [box, id] of this.boxSignals) box.disconnect(id);
    this.boxSignals.length = 0;
    if (this.placeIdle !== null) GLib.source_remove(this.placeIdle);
    this.placeIdle = null;
    this.button.destroy();
  }

  private organizerDecides(): boolean {
    return (
      this.placement.organizer && Main.extensionManager.lookup(ORGANIZER_UUID)?.state === EXTENSION_ACTIVE
    );
  }

  private schedulePlace(): void {
    if (this.placeIdle !== null || this.organizerDecides()) return;
    // Once whoever added a child has finished re-sorting the section.
    this.placeIdle = GLib.idle_add(GLib.PRIORITY_DEFAULT, () => {
      this.placeIdle = null;
      this.place(false);
      return GLib.SOURCE_REMOVE;
    });
  }

  // Moves the button to its section and position, if it is elsewhere. A
  // change of the settings moves it even when Top Bar Organizer decides.
  private place(force: boolean): void {
    if (!force && this.organizerDecides()) return;
    const container = this.button.container;
    const box = panelBoxes()[this.placement.box];
    const parent = container.get_parent() as St.BoxLayout | null;
    const others = box.get_children().filter((c) => c !== container);
    const index = Math.min(this.placement.position, others.length);
    if (parent === box && box.get_children().indexOf(container) === index) return;
    parent?.remove_child(container);
    box.insert_child_at_index(container, index);
    this.log.debug("top bar button placed: %s %d", this.placement.box, index);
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
    pick.connect("activate", () => {
      // Once the menu has let go of its own grab.
      if (this.pickIdle !== null) return;
      this.pickIdle = GLib.idle_add(GLib.PRIORITY_DEFAULT, () => {
        this.pickIdle = null;
        this.picker.begin();
        return GLib.SOURCE_REMOVE;
      });
    });
    menu.addMenuItem(pick);

    menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
    const prefs = new PopupMenu.PopupMenuItem(_("Preferences"));
    prefs.connect("activate", () => Extension.lookupByURL(import.meta.url)?.openPreferences());
    menu.addMenuItem(prefs);
  }

  private onPicked(window: MetaWindow | null): void {
    if (!window) return;
    this.log.debug("picked %s", window.get_title() ?? "unknown");
    this.openDialog(window);
  }

  // Asks what to do with the picked window: stop tiling its app or windows
  // with its title, or tile it again.
  private openDialog(window: MetaWindow): void {
    this.dialog?.close();
    const app = Shell.WindowTracker.get_default().get_window_app(window)?.get_name() ?? null;
    const title = titleOf(window);
    const name = [app, title].filter((s) => !!s).join(": ") || _("Untitled window");
    const dialog = new ModalDialog.ModalDialog({});
    dialog.name = "parquet-pick-dialog";
    const cancel = {
      label: _("Cancel"),
      action: (): void => {
        dialog.close();
      },
      key: Clutter.KEY_Escape,
    };
    const close = {
      label: _("Close"),
      action: (): void => {
        dialog.close();
      },
      key: Clutter.KEY_Escape,
      default: true,
    };
    const apply = (label: string, entries: (list: string[]) => string[]): Dialog.ButtonInfo => ({
      label,
      action: (): void => {
        const list = entries(this.host.blacklist());
        this.log.info("blacklist from the top bar: %s", list.join(", "));
        this.host.setBlacklist(list);
        dialog.close();
      },
    });
    let description: string;
    let buttons: Dialog.ButtonInfo[];
    const state = window.get_transient_for()
      ? null
      : blacklistState(this.host.blacklist(), identifiersOf(window), title);
    if (state === null) {
      description = _("Dialogs are never tiled: they stay with the window they belong to.");
      buttons = [close];
    } else if (state.kind === "builtin") {
      description = _("This window is never tiled: it is on the built-in list.");
      buttons = [close];
    } else if (state.kind === "listed") {
      const rules = state.entries.map((e) => `“${e}”`).join(", ");
      description = fmt(
        ngettext(
          "This window is not tiled, because of the rule %s.",
          "This window is not tiled, because of the rules %s.",
          state.entries.length,
        ),
        rules,
      );
      buttons = [
        cancel,
        {
          ...apply(_("Tile Again"), (list) => list.filter((e) => !state.entries.includes(e))),
          default: true,
        },
      ];
    } else if (!state.appRule && !state.windowRule) {
      description = _("This window has nothing a rule could name it by.");
      buttons = [close];
    } else {
      const { appRule, windowRule } = state;
      description =
        appRule && windowRule
          ? fmt(_("Stop tiling every %s window, or only windows with this title?"), app ?? appRule)
          : _("Stop tiling this window?");
      buttons = [cancel];
      if (windowRule) buttons.push(apply(_("This Window"), (list) => [...list, windowRule]));
      if (appRule)
        buttons.push(apply(fmt(_("Every %s Window"), app ?? appRule), (list) => [...list, appRule]));
    }
    dialog.contentLayout.add_child(new Dialog.MessageDialogContent({ title: name, description }));
    dialog.setButtons(buttons);
    dialog.connect("destroy", () => {
      if (this.dialog === dialog) this.dialog = null;
    });
    // Closed with the window it is about.
    const unmanagedId = window.connect("unmanaged", () => dialog.close());
    dialog.connect("closed", () => window.disconnect(unmanagedId));
    this.dialog = dialog;
    dialog.open();
    this.log.debug("pick dialog: %s", description);
  }
}

// Holds the pointer and keyboard until a click picks the window under it,
// with a crosshair, as the screenshot UI does. Escape, or a system modal
// such as the lock screen, picks nothing.
class WindowPicker {
  private readonly log = new Logger("Panel");
  private actor: InstanceType<typeof Clutter.Actor> | null = null;
  // An outline over the window a click would pick, following the pointer.
  private highlight: St.Widget | null = null;
  private highlighted: MetaWindow | null = null;
  private grab: Clutter.Grab | null = null;
  private systemModalId: number | null = null;

  constructor(
    private readonly thumbnails: PanelHost["thumbnails"],
    private readonly done: (window: MetaWindow | null) => void,
  ) {}

  begin(): void {
    if (this.grab !== null) return;
    // The overview draws windows away from their frames, which are what a
    // pick goes by.
    if (Main.overview.visible) Main.overview.hide();
    // The pointer takes the cursor of the actor under it: while the grab
    // covers the stage that is this one, and destroying it restores the arrow.
    const actor = new Clutter.Actor({
      reactive: true,
      name: "parquet-window-picker",
      cursor_type: Clutter.CursorType.CROSSHAIR,
    });
    actor.add_constraint(
      new Clutter.BindConstraint({ source: global.stage, coordinate: Clutter.BindCoordinate.ALL }),
    );
    const keys = new Clutter.KeyController();
    keys.connect("key-press", (controller: Clutter.KeyController) => {
      if (controller.get_key()[1] === Clutter.KEY_Escape) this.finish(null);
      return Clutter.EVENT_STOP;
    });
    actor.add_action(keys);
    actor.connect("motion-event", (_actor: unknown, event: unknown) => {
      const [x, y] = (event as { get_coords(): [number, number] }).get_coords();
      this.track(x, y);
      return Clutter.EVENT_STOP;
    });
    actor.connect("button-press-event", (_actor: unknown, event: unknown) => {
      const [x, y] = (event as { get_coords(): [number, number] }).get_coords();
      const window = windowAt(x, y, this.thumbnails())?.window ?? null;
      this.log.debug("pick at %d,%d: %s", x, y, window?.get_title() ?? "no window");
      this.finish(window);
      return Clutter.EVENT_STOP;
    });
    const highlight = new St.Widget({
      name: "parquet-pick-highlight",
      reactive: false,
      style: highlightStyle(readAccentHex()),
    });
    highlight.hide();
    Main.uiGroup.add_child(highlight);
    this.highlight = highlight;
    Main.uiGroup.add_child(actor);
    this.actor = actor;
    const grab: Clutter.Grab = Main.pushModal(actor);
    this.grab = grab;
    if (grab.is_revoked()) {
      this.log.warn("the window picker's grab was revoked at once");
      this.finish(null);
      return;
    }
    this.systemModalId = Main.layoutManager.connect("system-modal-opened", () => this.finish(null));
    const [x, y] = global.get_pointer();
    this.track(x, y);
    this.log.debug("picking a window");
  }

  // Lets go without picking. Safe at any time, any number of times.
  end(): void {
    const grab = this.grab;
    const actor = this.actor;
    this.grab = null;
    this.actor = null;
    if (this.systemModalId !== null) {
      Main.layoutManager.disconnect(this.systemModalId);
      this.systemModalId = null;
    }
    if (grab !== null) {
      try {
        Main.popModal(grab);
      } catch (e) {
        this.log.warn("popModal failed: %s", String(e));
      }
    }
    actor?.destroy();
    this.highlight?.destroy();
    this.highlight = null;
    this.highlighted = null;
  }

  // Moves the outline to the window under (x, y), or hides it over none.
  private track(x: number, y: number): void {
    const highlight = this.highlight;
    if (!highlight) return;
    const hit = windowAt(x, y, this.thumbnails());
    const window = hit?.window ?? null;
    if (window === this.highlighted) return;
    this.highlighted = window;
    const rect = hit?.rect;
    if (!rect) {
      highlight.hide();
      return;
    }
    highlight.set_position(rect.x, rect.y);
    highlight.set_size(rect.width, rect.height);
    highlight.show();
  }

  private finish(window: MetaWindow | null): void {
    if (this.grab === null) return;
    this.end();
    this.done(window);
  }
}

// The pick outline: the accent color, a thick border over a light fill.
function highlightStyle(accentHex: string): string {
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(accentHex.slice(i, i + 2), 16));
  return `background-color: rgba(${r}, ${g}, ${b}, 0.15); border: 4px solid ${accentHex}; border-radius: 12px;`;
}

// The window drawn at a stage point on the active workspace, as itself or as
// a thumbnail, with where it is drawn; or null.
function windowAt(
  x: number,
  y: number,
  thumbnails: ReturnType<PanelHost["thumbnails"]>,
): PickCandidate<MetaWindow> | null {
  const active = global.workspace_manager.get_active_workspace();
  const windows = global.get_window_actors().flatMap((actor) => {
    const window = actor.meta_window;
    if (!window || !actor.visible || actor.opacity === 0 || window.minimized || window.is_override_redirect())
      return [];
    if (window.get_window_type() !== Meta.WindowType.NORMAL && !window.get_transient_for()) return [];
    if (window.get_workspace() !== active && !window.is_on_all_workspaces()) return [];
    return [{ window, actor: actor as unknown, rect: window.get_frame_rect() }];
  });
  // A thumbnail is not a window actor: take the stacking order from the group
  // both are in.
  const order = global.window_group.get_children() as unknown[];
  const stacked = [...windows, ...thumbnails]
    .sort((a, b) => order.indexOf(a.actor) - order.indexOf(b.actor))
    .map(({ window, rect }) => ({ window: { window, rect }, rect }));
  return pickWindowAt(stacked, x, y);
}
