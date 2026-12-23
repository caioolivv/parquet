// SPDX-License-Identifier: GPL-3.0-or-later

// General preferences: the top bar's button, logging, resetting the saved
// window sizes, and the welcome slides and About.

import Adw from "gi://Adw";
import Gtk from "gi://Gtk";

import { _ } from "./i18n.js";
import { choiceRow, type PrefsContext, switchRow } from "./rows.js";
import { showWelcome } from "./Welcome.js";

export function generalPage(ctx: PrefsContext, metadata: Record<string, unknown>): Adw.PreferencesPage {
  const page = new Adw.PreferencesPage({ title: _("General"), icon_name: "preferences-system-symbolic" });

  page.add(topBarGroup(ctx));

  const debug = new Adw.PreferencesGroup({ title: _("Troubleshooting") });
  debug.add(
    choiceRow(ctx, "log-level", _("Log level"), _("How much the extension writes to the system journal"), [
      ["error", _("Errors")],
      ["warn", _("Warnings")],
      ["info", _("Information")],
      ["debug", _("Debugging")],
    ]),
  );
  debug.add(resetSizesRow(ctx));
  page.add(debug);
  page.add(aboutGroup(ctx, metadata));
  return page;
}

function topBarGroup(ctx: PrefsContext): InstanceType<typeof Adw.PreferencesGroup> {
  const group = new Adw.PreferencesGroup({ title: _("Top bar") });
  group.add(
    switchRow(
      ctx,
      "show-panel-indicator",
      _("Show the button in the top bar"),
      _("Set the screen's mode, and pick a window to stop or start tiling"),
    ),
  );
  return group;
}

function resetSizesRow(ctx: PrefsContext): InstanceType<typeof Adw.ActionRow> {
  const row = new Adw.ActionRow({
    title: _("Reset saved window sizes"),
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
    heading: _("Reset saved window sizes?"),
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

function aboutGroup(
  ctx: PrefsContext,
  metadata: Record<string, unknown>,
): InstanceType<typeof Adw.PreferencesGroup> {
  const group = new Adw.PreferencesGroup({ title: _("About") });
  const link = (title: string, subtitle: string, onActivate: () => void): void => {
    const row = new Adw.ActionRow({ title, subtitle, activatable: true });
    row.add_suffix(new Gtk.Image({ icon_name: "go-next-symbolic" }));
    row.connect("activated", onActivate);
    group.add(row);
  };
  link(_("Welcome Slides"), _("The basics, from the start"), () => showWelcome(ctx));
  link(_("About"), _("Version, website and license"), () => showAbout(ctx, metadata));
  return group;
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
