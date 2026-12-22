// SPDX-License-Identifier: GPL-3.0-or-later

// General preferences: the top bar's button, logging, and the welcome
// slides and About.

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
