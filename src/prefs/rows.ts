// SPDX-License-Identifier: GPL-3.0-or-later

// Rows bound to settings keys, shared by the preferences pages (PR-21). Runs
// in the preferences process: GTK and libadwaita, never the shell's modules.

import Adw, { type AdwActionRow, type AdwComboRow, type AdwPreferencesWindow, type AdwSpinRow } from "gi://Adw";
import Gdk from "gi://Gdk";
import Gio, { type GioSettings } from "gi://Gio";
import Gtk from "gi://Gtk";

// What every page is built with: the window's one settings object, a
// subscription to a key that ends when the window closes, and a toast.
export type PrefsContext = {
  settings: GioSettings;
  window: AdwPreferencesWindow;
  onChanged(key: string, cb: () => void): void;
  toast(title: string): void;
  // The path of a drawing in the extension's illustrations/ folder.
  illustration(name: string): string;
};

export function makeContext(settings: GioSettings, window: AdwPreferencesWindow, dir: string): PrefsContext {
  const ids: number[] = [];
  // The extension's own icons, its own (parquet) among them, by name.
  const display = Gdk.Display.get_default();
  if (display) Gtk.IconTheme.get_for_display(display).add_search_path(`${dir}/icons`);
  window.connect("close-request", () => {
    for (const id of ids.splice(0)) settings.disconnect(id);
    return false;
  });
  return {
    settings,
    window,
    onChanged(key, cb): void {
      ids.push(settings.connect(`changed::${key}`, cb));
    },
    toast(title): void {
      // Plain text: a title can hold a monitor's or a window's name.
      window.add_toast(new Adw.Toast({ title, timeout: 4, use_markup: false }));
    },
    illustration(name): string {
      return `${dir}/illustrations/${name}.svg`;
    },
  };
}

export function spinRow(
  ctx: PrefsContext, key: string, title: string, subtitle: string,
  range: { min: number; max: number; step: number; digits?: number },
): AdwSpinRow {
  const row = Adw.SpinRow.new_with_range(range.min, range.max, range.step);
  row.title = title;
  row.subtitle = subtitle;
  if (range.digits !== undefined) row.digits = range.digits;
  ctx.settings.bind(key, row, "value", Gio.SettingsBindFlags.DEFAULT);
  return row;
}

export function switchRow(ctx: PrefsContext, key: string, title: string, subtitle: string): AdwActionRow {
  const row = new Adw.SwitchRow({ title, subtitle });
  ctx.settings.bind(key, row, "active", Gio.SettingsBindFlags.DEFAULT);
  return row;
}

// A combo for a string key with choices, in the order given.
export function choiceRow(
  ctx: PrefsContext, key: string, title: string, subtitle: string,
  choices: ReadonlyArray<readonly [value: string, label: string]>,
): AdwComboRow {
  const row = new Adw.ComboRow({
    title,
    subtitle,
    model: Gtk.StringList.new(choices.map(([, label]) => label)),
  });
  const sync = (): void => {
    const index = choices.findIndex(([value]) => value === ctx.settings.get_string(key));
    if (index >= 0 && row.selected !== index) row.selected = index;
  };
  sync();
  row.connect("notify::selected", () => {
    const choice = choices[row.selected];
    if (choice && ctx.settings.get_string(key) !== choice[0]) ctx.settings.set_string(key, choice[0]);
  });
  ctx.onChanged(key, sync);
  return row;
}

export function iconButton(icon: string, tooltip: string, onClick: () => void): ReturnType<typeof flatButton> {
  return flatButton({ icon_name: icon, tooltip_text: tooltip }, onClick);
}

function flatButton(props: Record<string, unknown>, onClick: () => void): InstanceType<typeof Gtk.Button> {
  const button = new Gtk.Button({ ...props, valign: Gtk.Align.CENTER, css_classes: ["flat"] });
  button.connect("clicked", onClick);
  return button;
}
