// SPDX-License-Identifier: GPL-3.0-or-later

// General preferences: the top bar's button, picture-in-picture windows,
// logging and resetting the saved window sizes.

import Adw from "gi://Adw";
import Gio from "gi://Gio";
import Gtk from "gi://Gtk";

import { _ } from "./i18n.js";
import { choiceRow, type PrefsContext, switchRow } from "./rows.js";

export function generalPage(ctx: PrefsContext): Adw.PreferencesPage {
  const page = new Adw.PreferencesPage({
    title: _("General"),
    icon_name: "preferences-system-symbolic",
    description: _("While Parquet is on, it turns off GNOME’s automatic maximizing and edge tiling"),
  });

  page.add(topBarGroup(ctx));
  page.add(pipGroup(ctx));

  const debug = new Adw.PreferencesGroup({ title: _("Troubleshooting") });
  debug.add(
    choiceRow(ctx, "log-level", _("Log Level"), _("How much the extension writes to the system journal"), [
      ["error", _("Errors")],
      ["warn", _("Warnings")],
      ["info", _("Information")],
      ["debug", _("Debugging")],
    ]),
  );
  debug.add(resetSizesRow(ctx));
  page.add(debug);
  return page;
}

function topBarGroup(ctx: PrefsContext): InstanceType<typeof Adw.PreferencesGroup> {
  const group = new Adw.PreferencesGroup({ title: _("Top Bar") });
  group.add(
    switchRow(
      ctx,
      "show-panel-indicator",
      _("Show Button"),
      _("Set the screen's mode, and pick a window to stop or start tiling"),
    ),
  );
  return group;
}

function pipGroup(ctx: PrefsContext): InstanceType<typeof Adw.PreferencesGroup> {
  const group = new Adw.PreferencesGroup({ title: _("Picture-in-Picture") });
  group.add(
    switchRow(ctx, "pip-on-top", _("Keep on Top"), _("Small video windows stay above the other windows")),
  );
  const everywhere = switchRow(
    ctx,
    "pip-on-all-workspaces",
    _("Show on All Workspaces"),
    _("They also follow you from one workspace to another"),
  );
  ctx.settings.bind("pip-on-top", everywhere, "sensitive", Gio.SettingsBindFlags.GET);
  group.add(everywhere);
  return group;
}

function resetSizesRow(ctx: PrefsContext): InstanceType<typeof Adw.ActionRow> {
  const row = new Adw.ActionRow({
    title: _("Reset Saved Window Sizes"),
    subtitle: _("Forget the size each app opens its windows at"),
  });
  const button = new Gtk.Button({ label: _("Reset"), valign: Gtk.Align.CENTER });
  button.connect("clicked", () => confirmReset(ctx));
  row.add_suffix(button);
  row.activatable_widget = button;
  return row;
}

function confirmReset(ctx: PrefsContext): void {
  const dialog = new Adw.AlertDialog({
    heading: _("Reset Saved Window Sizes?"),
    body: _(
      "The sizes saved for all apps are forgotten. This cannot be undone. Each app's size is saved again as it opens.",
    ),
    default_response: "cancel",
    close_response: "cancel",
  });
  dialog.add_response("cancel", _("Cancel"));
  dialog.add_response("reset", _("Reset"));
  dialog.set_response_appearance("reset", Adw.ResponseAppearance.DESTRUCTIVE);
  dialog.connect("response", (_dialog: unknown, response: string) => {
    if (response === "reset") ctx.settings.set_boolean("reset-app-sizes", true);
  });
  dialog.present(ctx.window);
}
