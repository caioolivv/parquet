// SPDX-License-Identifier: GPL-3.0-or-later

// The window rules (PR-24): apps, or app windows by title, that are never
// tiled, and those that open floating. Entries are checked with the parser
// the extension itself uses, so one it would ignore is refused here.

import Adw, { type AdwPreferencesGroup, type AdwPreferencesPage } from "gi://Adw";
import type { GtkWidget } from "gi://Gtk";
import { BUILTIN_BLACKLIST, ruleProblem } from "../WindowRules.js";
import { _ } from "./i18n.js";
import { iconButton, type PrefsContext } from "./rows.js";


export function blacklistPage(ctx: PrefsContext): AdwPreferencesPage {
  const page = new Adw.PreferencesPage({ title: _("Window Rules"), icon_name: "view-list-symbolic" });
  const syntax = _("An app id (org.gnome.Nautilus) or window class, or an app and a window title " +
    "separated by a colon (firefox:Picture-in-Picture). A rule starting with a colon " +
    "matches that title in any app. Matching ignores case but is otherwise exact.");
  page.add(ruleGroup(ctx, "blacklist-wm-classes", _("Never tile"),
    `${_("These windows are left alone, as if the extension were off.")} ${syntax}`));
  page.add(ruleGroup(ctx, "float-list-wm-classes", _("Open floating"),
    _("These windows open floating, centered at their own size; the float shortcut still tiles them.")));

  const builtin = new Adw.PreferencesGroup({
    title: _("Always left alone"),
    description: _("Built in, and dialogs and other windows that belong to another window."),
  });
  builtin.add(new Adw.ActionRow({ title: BUILTIN_BLACKLIST.join(", "), subtitle: _("Desktop portals") }));
  page.add(builtin);
  return page;
}

function ruleGroup(ctx: PrefsContext, key: string, title: string, description: string): AdwPreferencesGroup {
  const group = new Adw.PreferencesGroup({ title, description });
  const rows: GtkWidget[] = [];
  const rules = (): string[] => ctx.settings.get_strv(key);

  const save = (row: { add_css_class(c: string): void; remove_css_class(c: string): void }, entry: string,
    index: number | null): boolean => {
    const list = rules();
    const problem = ruleProblem(entry, list, index ?? undefined);
    if (problem) {
      row.add_css_class("error");
      ctx.toast(_(problem));
      return false;
    }
    row.remove_css_class("error");
    if (index === null) list.push(entry.trim());
    else list[index] = entry.trim();
    ctx.settings.set_strv(key, list);
    return true;
  };

  const adder = new Adw.EntryRow({ title: _("Add a rule"), show_apply_button: true });
  adder.connect("apply", () => {
    if (save(adder, adder.text, null)) adder.text = "";
  });
  group.add(adder);

  const rebuild = (): void => {
    for (const row of rows.splice(0)) group.remove(row);
    rules().forEach((rule, index) => {
      const row = new Adw.EntryRow({ title: _("Rule"), text: rule, show_apply_button: true });
      row.connect("apply", () => save(row, row.text, index));
      row.add_suffix(iconButton("user-trash-symbolic", _("Remove"), () => {
        ctx.settings.set_strv(key, rules().filter((_, i) => i !== index));
      }));
      group.add(row);
      rows.push(row);
    });
  };
  rebuild();
  ctx.onChanged(key, rebuild);
  return group;
}
