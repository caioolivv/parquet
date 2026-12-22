// SPDX-License-Identifier: GPL-3.0-or-later

// The window rules: apps, or app windows by title, that are never
// tiled, and those that open floating. Entries are checked with the parser
// the extension itself uses, so one it would ignore is refused here.

import Adw from "gi://Adw";
import Gtk from "gi://Gtk";

import { BUILTIN_BLACKLIST, ruleProblem } from "../model/WindowRules.js";
import { _ } from "./i18n.js";
import { pickGroup } from "./PickGroup.js";
import { iconButton, type PrefsContext } from "./rows.js";

export function blacklistPage(ctx: PrefsContext): Adw.PreferencesPage {
  const page = new Adw.PreferencesPage({ title: _("Window Rules"), icon_name: "view-list-symbolic" });
  const syntax = _(
    "An app id (org.gnome.Nautilus) or window class, or an app and a window title " +
      "separated by a colon (firefox:Picture-in-Picture). A rule starting with a colon " +
      "matches that title in any app. Matching ignores case but is otherwise exact.",
  );
  page.add(pickGroup(ctx));
  page.add(
    ruleGroup(
      ctx,
      "blacklist-wm-classes",
      _("Never tile"),
      `${_("These windows are left alone, as if the extension were off.")} ${syntax}`,
    ),
  );
  page.add(
    ruleGroup(
      ctx,
      "float-list-wm-classes",
      _("Open floating"),
      _(
        "These windows open floating at their own size, and the float shortcut still tiles them. " +
          "A change here applies to windows opened afterward.",
      ),
    ),
  );

  const builtin = new Adw.PreferencesGroup({
    title: _("Always left alone"),
    description: _("Built in, and dialogs and other windows that belong to another window."),
  });
  builtin.add(new Adw.ActionRow({ title: BUILTIN_BLACKLIST.join(", "), subtitle: _("Desktop portals") }));
  page.add(builtin);
  return page;
}

// Sets a row's text without leaving its apply button showing: libadwaita takes
// any change of the text for an edit, and forgets it when the button is turned
// off.
function setText(row: Adw.EntryRow, text: string): void {
  row.show_apply_button = false;
  row.text = text;
  row.show_apply_button = true;
}

// A row refused stops being marked as soon as it is typed in again.
function entryRow(props: { title: string; text?: string }): Adw.EntryRow {
  const row = new Adw.EntryRow({ ...props, show_apply_button: true });
  row.connect("changed", () => row.remove_css_class("error"));
  return row;
}

function ruleGroup(ctx: PrefsContext, key: string, title: string, description: string): Adw.PreferencesGroup {
  const group = new Adw.PreferencesGroup({ title, description });
  const items: Array<{ rule: string; row: Adw.EntryRow }> = [];
  const rules = (): string[] => ctx.settings.get_strv(key);

  // Whether the entry is accepted; the row is marked when it is not.
  const accept = (row: Adw.EntryRow, entry: string, except?: number): boolean => {
    const problem = ruleProblem(entry, rules(), except);
    if (problem) {
      row.add_css_class("error");
      ctx.toast(_(problem));
      return false;
    }
    return true;
  };

  const adder = entryRow({ title: _("Add a rule") });
  adder.connect("apply", () => {
    if (!accept(adder, adder.text)) return;
    ctx.settings.set_strv(key, [...rules(), adder.text.trim()]);
    setText(adder, "");
  });
  group.add(adder);

  const addRow = (rule: string): void => {
    const row = entryRow({ title: _("Rule"), text: rule });
    const item = { rule, row };
    row.connect("apply", () => {
      const index = items.indexOf(item);
      if (!accept(row, row.text, index)) return;
      const list = rules();
      // Before the write: its change signal must find this row up to date.
      item.rule = list[index] = row.text.trim();
      ctx.settings.set_strv(key, list);
      setText(row, item.rule);
    });
    row.add_suffix(
      iconButton("user-trash-symbolic", _("Remove"), () => {
        const index = items.indexOf(item);
        // To a neighbor first: focus falling back to the top of the group would
        // scroll the page there.
        ((items[index + 1] ?? items[index - 1])?.row ?? adder).grab_focus();
        ctx.settings.set_strv(
          key,
          rules().filter((_, i) => i !== index),
        );
      }),
    );
    group.add(row);
    items.push(item);
  };

  // Brings back the default rules that were removed, keeping the user's.
  const value = ctx.settings.get_default_value(key)?.recursiveUnpack();
  const defaults = Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : [];
  const missing = (): string[] => defaults.filter((rule) => ruleProblem(rule, rules()) === null);
  const restore = new Gtk.Button({ label: _("Restore default rules"), valign: Gtk.Align.CENTER });
  restore.add_css_class("flat");
  restore.connect("clicked", () => ctx.settings.set_strv(key, [...rules(), ...missing()]));
  group.set_header_suffix(restore);

  // Rows whose rule did not change stay, with their focus and unsaved text.
  // The group can only append, so those are the rows that match the new list
  // in order.
  const sync = (): void => {
    const next = rules();
    let kept = 0;
    for (const item of [...items]) {
      if (item.rule === next[kept]) {
        kept++;
        continue;
      }
      items.splice(items.indexOf(item), 1);
      group.remove(item.row);
    }
    for (const rule of next.slice(kept)) addRow(rule);
    restore.visible = missing().length > 0;
  };
  sync();
  ctx.onChanged(key, sync);
  return group;
}
