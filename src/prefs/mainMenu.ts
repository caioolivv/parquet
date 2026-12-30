// SPDX-License-Identifier: GPL-3.0-or-later

// The main menu in the preferences' header bar: the welcome slides and About.

import Adw from "gi://Adw";
import Gio from "gi://Gio";
import Gtk from "gi://Gtk";

import { _ } from "./i18n.js";
import type { PrefsContext } from "./rows.js";
import { showWelcome } from "./Welcome.js";

export function addMainMenu(ctx: PrefsContext, metadata: Record<string, unknown>): void {
  const actions = new Gio.SimpleActionGroup();
  const menu = new Gio.Menu();
  const item = (name: string, label: string, onActivate: () => void): void => {
    const action = new Gio.SimpleAction({ name });
    action.connect("activate", onActivate);
    actions.add_action(action);
    menu.append(label, `main-menu.${name}`);
  };
  item("welcome", _("Welcome Slides"), () => showWelcome(ctx));
  item("about", _("About Parquet"), () => showAbout(ctx, metadata));
  ctx.window.insert_action_group("main-menu", actions);

  // `primary` is what makes F10 open it.
  const button = new Gtk.MenuButton({
    icon_name: "open-menu-symbolic",
    menu_model: menu,
    primary: true,
    tooltip_text: _("Main Menu"),
  });
  findHeaderBar(ctx.window)?.pack_end(button);
}

// Adw.PreferencesWindow gives no access to its header bars. The first in the
// tree is the one over the pages; search has its own after it.
function findHeaderBar(widget: Gtk.Widget): Adw.HeaderBar | null {
  if (widget instanceof Adw.HeaderBar) return widget;
  for (let child = widget.get_first_child(); child; child = child.get_next_sibling()) {
    const bar = findHeaderBar(child);
    if (bar) return bar;
  }
  return null;
}

function showAbout(ctx: PrefsContext, metadata: Record<string, unknown>): void {
  const text = (key: string): string => (typeof metadata[key] === "string" ? (metadata[key] as string) : "");
  const url = text("url");
  const version = text("version-name") || String(metadata.version ?? "");
  const about = new Adw.AboutDialog({
    application_name: text("name") || "Parquet",
    application_icon: "parquet",
    version,
    comments: _("Tiles windows on every workspace and monitor, from the keyboard or the mouse."),
    website: url,
    issue_url: url ? `${url}/issues` : "",
    license_type: Gtk.License.GPL_3_0,
    developer_name: "Caio Lima de Oliveira",
    // Translators: your names, one per line, shown in the About dialog.
    translator_credits: _("translator-credits"),
  });
  about.present(ctx.window);
}
