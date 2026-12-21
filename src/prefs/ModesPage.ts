// SPDX-License-Identifier: GPL-3.0-or-later

// Layout modes: the mode every screen starts in, and overrides for a
// workspace on one monitor or on all of them. A screen takes its mode when it
// appears and whenever its entry here changes; the shortcuts still switch it
// in between.

import Adw from "gi://Adw";
import Gdk from "gi://Gdk";
import GLib from "gi://GLib";
import Gtk from "gi://Gtk";

import type { LayoutMode } from "../model/LayoutModes.js";
import {
  LAYOUT_MODES,
  type ModeOverride,
  parseOverrides,
  serializeOverrides,
} from "../model/ModeOverrides.js";
import { _, fmt, N_ } from "./i18n.js";
import { iconButton, type PrefsContext } from "./rows.js";

const KEY = "layout-mode-overrides";

// Marked here, translated where shown: gettext needs the extension loaded.
const LABELS: Record<LayoutMode, string> = {
  tiling: N_("Tiling"),
  none: N_("No tiling"),
  focus: N_("Focus mode"),
};

const label = (mode: LayoutMode): string => _(LABELS[mode]);

export function modesPage(ctx: PrefsContext): Adw.PreferencesPage {
  const page = new Adw.PreferencesPage({ title: _("Modes"), icon_name: "view-grid-symbolic" });

  const defaults = new Adw.PreferencesGroup({
    title: _("Default"),
    description: _(
      "The mode every screen starts in, unless set below. Focus mode starts once a screen has two windows.",
    ),
  });
  defaults.add(modeCards(ctx));
  page.add(defaults);

  page.add(overridesGroup(ctx));
  page.add(addGroup(ctx));
  return page;
}

// The default mode as three cards, each a drawing of the mode.
function modeCards(ctx: PrefsContext): Gtk.Widget {
  const box = new Gtk.Box({ spacing: 12, homogeneous: true });
  let first: Gtk.ToggleButton | null = null;
  const buttons = LAYOUT_MODES.map((mode) => {
    const content = new Gtk.Box({ orientation: Gtk.Orientation.VERTICAL, spacing: 8 });
    const picture = Gtk.Picture.new_for_filename(ctx.illustration(`mode-${mode}`));
    picture.content_fit = Gtk.ContentFit.CONTAIN;
    picture.can_shrink = true;
    // A shrinkable picture asks for no height of its own, and a narrow
    // window then gives it none: keep the drawing visible.
    picture.height_request = 96;
    content.append(picture);
    content.append(new Gtk.Label({ label: label(mode) }));
    const button = new Gtk.ToggleButton({ child: content, css_classes: ["flat", "mode-card"] });
    button.set_group(first);
    first ??= button;
    button.connect("toggled", () => {
      if (button.active && ctx.settings.get_string("default-layout-mode") !== mode) {
        ctx.settings.set_string("default-layout-mode", mode);
      }
    });
    box.append(button);
    return [mode, button] as const;
  });
  const sync = (): void => {
    const current = ctx.settings.get_string("default-layout-mode");
    for (const [mode, button] of buttons) if (mode === current) button.active = true;
  };
  sync();
  ctx.onChanged("default-layout-mode", sync);
  return box;
}

const screenKey = (entry: ModeOverride): string => `${entry.workspace}:${entry.connector}`;

// The first entry per screen, which is the one the extension applies: a
// hand-edited key can hold more, and the rows are told apart by screen.
function read(ctx: PrefsContext): ModeOverride[] {
  const seen = new Set<string>();
  return parseOverrides(ctx.settings.get_value(KEY).recursiveUnpack()).filter((entry) => {
    if (seen.has(screenKey(entry))) return false;
    seen.add(screenKey(entry));
    return true;
  });
}

function write(ctx: PrefsContext, overrides: readonly ModeOverride[]): void {
  ctx.settings.set_value(KEY, new GLib.Variant("a(iss)", serializeOverrides(overrides)));
}

// The monitors connected now, by connector, with a readable name.
function monitors(): Array<{ connector: string; label: string }> {
  const list = Gdk.Display.get_default()?.get_monitors();
  const out: Array<{ connector: string; label: string }> = [];
  for (let i = 0; list && i < list.get_n_items(); i += 1) {
    const monitor = list.get_item(i) as Gdk.Monitor | null;
    const connector = monitor?.get_connector();
    if (!monitor || !connector) continue;
    const name = monitor.get_description() ?? monitor.get_model();
    // The connector first: a long name is cut off in the Add form.
    out.push({ connector, label: name ? `${connector}: ${name}` : connector });
  }
  return out;
}

function monitorLabel(connector: string): string {
  if (connector === "") return _("Every monitor");
  return monitors().find((m) => m.connector === connector)?.label ?? fmt(_("%s, not connected"), connector);
}

// Calls back when a monitor is plugged in or out, until the window closes.
// GDK lists a new monitor before it knows its name, so each one's connector
// and description are watched too.
function onMonitorsChanged(ctx: PrefsContext, cb: () => void): void {
  const list = Gdk.Display.get_default()?.get_monitors();
  if (!list) return;
  const watched = new Map<Gdk.Monitor, number[]>();
  const watch = (): void => {
    for (let i = 0; i < list.get_n_items(); i += 1) {
      const monitor = list.get_item(i) as Gdk.Monitor | null;
      if (!monitor || watched.has(monitor)) continue;
      watched.set(
        monitor,
        (["notify::connector", "notify::description"] as const).map((signal) => monitor.connect(signal, cb)),
      );
    }
  };
  watch();
  const id = list.connect("items-changed", () => {
    watch();
    cb();
  });
  ctx.window.connect("close-request", () => {
    list.disconnect(id);
    for (const [monitor, ids] of watched) for (const handler of ids) monitor.disconnect(handler);
    return false;
  });
}

function overridesGroup(ctx: PrefsContext): Adw.PreferencesGroup {
  const group = new Adw.PreferencesGroup({
    title: _("Per workspace"),
    description: _("An entry for a monitor wins over one for every monitor."),
  });
  const items: Array<{ key: string; row: Adw.ActionRow; mode: Gtk.DropDown }> = [];
  const empty = new Adw.ActionRow({
    title: _("No overrides"),
    subtitle: _("Every screen starts in the default mode"),
  });
  group.add(empty);

  const addRow = (entry: ModeOverride): void => {
    const key = screenKey(entry);
    // Plain text: the subtitle is the monitor's own name.
    const row = new Adw.ActionRow({ title: fmt(_("Workspace %d"), entry.workspace + 1), use_markup: false });
    const mode = new Gtk.DropDown({
      model: Gtk.StringList.new(LAYOUT_MODES.map(label)),
      selected: LAYOUT_MODES.indexOf(entry.mode),
      valign: Gtk.Align.CENTER,
    });
    mode.connect("notify::selected", () => {
      const chosen = LAYOUT_MODES[mode.selected];
      if (!chosen) return;
      const list = read(ctx);
      const current = list.find((o) => screenKey(o) === key);
      if (!current || current.mode === chosen) return;
      write(
        ctx,
        list.map((o) => (o === current ? { ...o, mode: chosen } : o)),
      );
    });
    row.add_suffix(mode);
    row.add_suffix(
      iconButton("user-trash-symbolic", _("Remove"), () => {
        write(
          ctx,
          read(ctx).filter((o) => screenKey(o) !== key),
        );
      }),
    );
    group.add(row);
    items.push({ key, row, mode });
  };

  // Rows whose screen did not change stay, with their focus. The group can
  // only append, so those are the rows that match the new list in order.
  const sync = (): void => {
    const next = read(ctx);
    let kept = 0;
    for (const item of [...items]) {
      const entry = next[kept];
      if (entry && item.key === screenKey(entry)) {
        kept++;
        continue;
      }
      items.splice(items.indexOf(item), 1);
      group.remove(item.row);
    }
    for (const entry of next.slice(kept)) addRow(entry);
    next.forEach((entry, i) => {
      const item = items[i];
      if (!item) return;
      item.row.subtitle = monitorLabel(entry.connector);
      const selected = LAYOUT_MODES.indexOf(entry.mode);
      if (item.mode.selected !== selected) item.mode.selected = selected;
    });
    empty.visible = next.length === 0;
  };
  sync();
  ctx.onChanged(KEY, sync);
  onMonitorsChanged(ctx, sync);
  return group;
}

function addGroup(ctx: PrefsContext): Adw.PreferencesGroup {
  const group = new Adw.PreferencesGroup({ title: _("Add an override") });
  const workspace = Adw.SpinRow.new_with_range(1, 36, 1);
  workspace.title = _("Workspace");
  group.add(workspace);

  const allChoices = (): Array<{ connector: string; label: string }> => [
    { connector: "", label: _("Every monitor") },
    ...monitors(),
  ];
  let choices = allChoices();
  const names = (): Gtk.StringList => Gtk.StringList.new(choices.map((c) => c.label));
  const monitor = new Adw.ComboRow({ title: _("Monitor"), model: names() });
  group.add(monitor);
  onMonitorsChanged(ctx, () => {
    const connector = choices[monitor.selected]?.connector ?? "";
    choices = allChoices();
    monitor.model = names();
    // An unplugged monitor falls back to every monitor.
    monitor.selected = Math.max(
      0,
      choices.findIndex((c) => c.connector === connector),
    );
  });

  const mode = new Adw.ComboRow({ title: _("Mode"), model: Gtk.StringList.new(LAYOUT_MODES.map(label)) });
  mode.selected = LAYOUT_MODES.indexOf("none");
  group.add(mode);

  const add = new Gtk.Button({
    label: _("Add"),
    valign: Gtk.Align.CENTER,
    css_classes: ["suggested-action"],
  });
  add.connect("clicked", () => {
    const entry: ModeOverride = {
      workspace: Math.round(workspace.value) - 1,
      connector: choices[monitor.selected]?.connector ?? "",
      mode: LAYOUT_MODES[mode.selected] ?? "tiling",
    };
    // One entry per workspace and monitor: a second replaces the first.
    const list = read(ctx).filter((o) => o.workspace !== entry.workspace || o.connector !== entry.connector);
    write(ctx, [...list, entry]);
    ctx.toast(
      fmt(_("Workspace %d, %s: %s"), entry.workspace + 1, monitorLabel(entry.connector), label(entry.mode)),
    );
  });
  group.set_header_suffix(add);
  return group;
}
