// SPDX-License-Identifier: GPL-3.0-or-later

// General preferences: how resizing, floating and dragging behave,
// the top bar's button, logging, and the welcome slides and About.

import Adw from "gi://Adw";
import Gio from "gi://Gio";
import Gtk from "gi://Gtk";

import { _ } from "./i18n.js";
import { choiceRow, type PrefsContext, spinRow, switchRow } from "./rows.js";
import { showWelcome } from "./Welcome.js";

const ORGANIZER_UUID = "top-bar-organizer@julian.gse.jsts.xyz";

export function generalPage(ctx: PrefsContext, metadata: Record<string, unknown>): Adw.PreferencesPage {
  const page = new Adw.PreferencesPage({ title: _("General"), icon_name: "preferences-system-symbolic" });

  const behaviour = new Adw.PreferencesGroup({ title: _("Behavior") });
  behaviour.add(
    spinRow(ctx, "resize-step", _("Resize step"), _("Share of a split each resize shortcut moves"), {
      min: 0.01,
      max: 0.5,
      step: 0.01,
      digits: 2,
    }),
  );
  behaviour.add(
    spinRow(
      ctx,
      "drag-zone-edge-fraction",
      _("Drop zone edges"),
      _("Share of a tile, on each side, where a dropped window splits it instead of swapping"),
      { min: 0.05, max: 0.49, step: 0.01, digits: 2 },
    ),
  );
  page.add(behaviour);

  const floating = new Adw.PreferencesGroup({ title: _("Floating windows") });
  floating.add(
    switchRow(
      ctx,
      "float-center-enabled",
      _("Center floated windows"),
      _("A window taken out of the layout is centered at its own size"),
    ),
  );
  floating.add(
    spinRow(
      ctx,
      "float-default-fraction",
      _("Default floating size"),
      _("Share of the screen a floated window takes when its own size is unknown"),
      { min: 0.1, max: 1, step: 0.05, digits: 2 },
    ),
  );
  page.add(floating);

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
  const show = switchRow(
    ctx,
    "show-panel-indicator",
    _("Show the button in the top bar"),
    _("Set the screen's mode, and pick a window to stop or start tiling"),
  );
  const box = choiceRow(ctx, "panel-indicator-box", _("Section"), _("Where in the top bar the button goes"), [
    ["left", _("Left")],
    ["center", _("Center")],
    ["right", _("Right")],
  ]);
  const position = spinRow(
    ctx,
    "panel-indicator-position",
    _("Position"),
    _("Its place in the section, counting from the left: 0 is first"),
    { min: 0, max: 20, step: 1 },
  );
  const organizer = switchRow(
    ctx,
    "panel-indicator-organizer",
    _("Let Top Bar Organizer place it"),
    _("Off, the button stays where it is set here even when Top Bar Organizer sorts the top bar"),
  );
  // Only with Top Bar Organizer on: without it, nothing else moves the button.
  const shell = new Gio.Settings({ schema_id: "org.gnome.shell" });
  const sync = (): void => {
    const shown = ctx.settings.get_boolean("show-panel-indicator");
    const hasOrganizer = shell.get_strv("enabled-extensions").includes(ORGANIZER_UUID);
    const organizerDecides = hasOrganizer && ctx.settings.get_boolean("panel-indicator-organizer");
    organizer.visible = hasOrganizer;
    organizer.sensitive = shown;
    box.sensitive = position.sensitive = shown && !organizerDecides;
  };
  sync();
  ctx.onChanged("show-panel-indicator", sync);
  ctx.onChanged("panel-indicator-organizer", sync);
  const shellId = shell.connect("changed::enabled-extensions", sync);
  ctx.window.connect("close-request", () => {
    shell.disconnect(shellId);
    return false;
  });
  for (const row of [show, box, position, organizer]) group.add(row);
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
