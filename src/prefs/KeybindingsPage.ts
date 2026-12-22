// SPDX-License-Identifier: GPL-3.0-or-later

// Keyboard shortcuts. Each row shows its shortcut; activating it
// captures a new one. Mutter re-reads a bound key when it changes, so a new
// shortcut works at once.

import Adw from "gi://Adw";
import Gdk from "gi://Gdk";
import Gtk from "gi://Gtk";

import { _, fmt, N_ } from "./i18n.js";
import { iconButton, type PrefsContext } from "./rows.js";

type Binding = readonly [key: string, title: string];

const GROUPS: ReadonlyArray<readonly [title: string, bindings: readonly Binding[]]> = [
  [
    N_("Focus"),
    [
      ["focus-left", N_("Focus the window to the left")],
      ["focus-down", N_("Focus the window below")],
      ["focus-up", N_("Focus the window above")],
      ["focus-right", N_("Focus the window to the right")],
    ],
  ],
  [
    N_("Swap"),
    [
      ["swap-left", N_("Swap with the window to the left")],
      ["swap-down", N_("Swap with the window below")],
      ["swap-up", N_("Swap with the window above")],
      ["swap-right", N_("Swap with the window to the right")],
    ],
  ],
  [
    N_("Move"),
    [
      ["move-left", N_("Move window or stack left")],
      ["move-down", N_("Move window or stack down")],
      ["move-up", N_("Move window or stack up")],
      ["move-right", N_("Move window or stack right")],
    ],
  ],
  [
    N_("Resize"),
    [
      ["resize-left", N_("Narrower")],
      ["resize-down", N_("Taller")],
      ["resize-up", N_("Shorter")],
      ["resize-right", N_("Wider")],
    ],
  ],
  [
    N_("Stacks"),
    [
      ["stack-left", N_("Stack or unstack to the left")],
      ["stack-down", N_("Stack or unstack downward")],
      ["stack-up", N_("Stack or unstack upward")],
      ["stack-right", N_("Stack or unstack to the right")],
      ["stack-next", N_("Next window of the stack")],
      ["stack-prev", N_("Previous window of the stack")],
    ],
  ],
  [
    N_("Windows and modes"),
    [
      ["toggle-orientation", N_("Rotate around the neighboring window")],
      ["toggle-float", N_("Float or tile the window")],
      ["toggle-focus-mode", N_("Focus mode")],
      ["toggle-no-tiling", N_("Turn tiling off or on")],
    ],
  ],
];

const ALL: readonly Binding[] = GROUPS.flatMap(([, bindings]) => bindings);

const schemaKey = (key: string): string => `keybinding-${key}`;

export function keybindingsPage(ctx: PrefsContext): Adw.PreferencesPage {
  const page = new Adw.PreferencesPage({
    title: _("Shortcuts"),
    icon_name: "preferences-desktop-keyboard-shortcuts-symbolic",
  });
  for (const [title, bindings] of GROUPS) {
    const group = new Adw.PreferencesGroup({ title: _(title) });
    for (const binding of bindings) group.add(shortcutRow(ctx, binding));
    page.add(group);
  }
  return page;
}

function shortcuts(ctx: PrefsContext, key: string): string[] {
  return ctx.settings.get_strv(schemaKey(key)).filter((a) => a !== "");
}

function defaultsOf(ctx: PrefsContext, key: string): string[] {
  const value = ctx.settings.get_default_value(schemaKey(key))?.recursiveUnpack();
  return Array.isArray(value) ? value.filter((a): a is string => typeof a === "string") : [];
}

// The page sets one shortcut per action. Mutter binds every accelerator in the
// key, so more can be added with gsettings: the row lists them all, one per
// line, and a new shortcut replaces them.
function shortcutRow(ctx: PrefsContext, [key, title]: Binding): InstanceType<typeof Adw.ActionRow> {
  const row = new Adw.ActionRow({ title: _(title), activatable: true });
  const chips = new Gtk.Box({
    orientation: Gtk.Orientation.VERTICAL,
    spacing: 6,
    valign: Gtk.Align.CENTER,
    margin_top: 6,
    margin_bottom: 6,
  });
  const reset = iconButton("edit-undo-symbolic", _("Reset to the default"), () => {
    takeChords(ctx, key, defaultsOf(ctx, key));
    ctx.settings.reset(schemaKey(key));
  });
  row.add_suffix(chips);
  row.add_suffix(reset);
  const sync = (): void => {
    for (let child = chips.get_first_child(); child; child = chips.get_first_child()) chips.remove(child);
    const list = shortcuts(ctx, key);
    if (list.length === 0)
      chips.append(new Gtk.ShortcutLabel({ accelerator: "", disabled_text: _("Disabled") }));
    for (const accelerator of list) {
      chips.append(new Gtk.ShortcutLabel({ accelerator, halign: Gtk.Align.END }));
    }
    reset.visible = list.join("\n") !== defaultsOf(ctx, key).join("\n");
  };
  sync();
  ctx.onChanged(schemaKey(key), sync);
  row.connect("activated", () => capture(ctx, key, title));
  return row;
}

// Waits for a chord with Super, Ctrl or Alt (Shift alone only with a function
// key: the action would otherwise take a typed capital from every app), which
// replaces the action's shortcut. Escape cancels; Backspace disables the action.
function capture(ctx: PrefsContext, key: string, title: string): void {
  const status = new Adw.StatusPage({
    title: _(title),
    description: _(
      "Press the new shortcut, with Super, Ctrl or Alt.\nEscape cancels, Backspace disables it.\n\n" +
        "To capture a shortcut that is already in use, allow this window to inhibit shortcuts when asked.",
    ),
    icon_name: "preferences-desktop-keyboard-shortcuts-symbolic",
  });
  const view = new Adw.ToolbarView({ content: status });
  view.add_top_bar(new Adw.HeaderBar());
  const dialog = new Adw.Dialog({ title: _("Set Shortcut"), content_width: 440, child: view });
  // On the dialog, which receives the keys while it is open (one on the
  // window does not), ahead of its own buttons.
  const keys = new Gtk.EventControllerKey({ propagation_phase: Gtk.PropagationPhase.CAPTURE });
  keys.connect("key-pressed", (_controller, keyval, _keycode, state) => {
    const mods = state & Gtk.accelerator_get_default_mod_mask();
    const lower = Gdk.keyval_to_lower(keyval);
    if (mods === 0 && lower === Gdk.KEY_Escape) {
      dialog.close();
      return true;
    }
    if (mods === 0 && lower === Gdk.KEY_BackSpace) {
      ctx.settings.set_strv(schemaKey(key), []);
      dialog.close();
      return true;
    }
    // A modifier on its own is not valid yet: wait for the rest of the chord.
    const functionKey = lower >= Gdk.KEY_F1 && lower <= Gdk.KEY_F12;
    const enough = (mods & ~Gdk.ModifierType.SHIFT_MASK) !== 0 || (mods !== 0 && functionKey);
    if (!enough || !Gtk.accelerator_valid(lower, mods)) return true;
    const accelerator = Gtk.accelerator_name(lower, mods);
    takeChords(ctx, key, [accelerator]);
    ctx.settings.set_strv(schemaKey(key), [accelerator]);
    dialog.close();
    return true;
  });
  dialog.add_controller(keys);
  dialog.present(ctx.window);
  // Mutter acts on a bound chord before the window sees it, so ask for the
  // desktop's shortcuts while the dialog is open. GNOME asks the user once.
  const surface = ctx.window.get_surface() as Gdk.Toplevel | null;
  surface?.inhibit_system_shortcuts(null);
  dialog.connect("closed", () => surface?.restore_system_shortcuts());
}

// Removes the chords from every other action, and says so: Mutter runs only
// one action for a chord, so a second holder of it would be dead.
function takeChords(ctx: PrefsContext, key: string, chords: readonly string[]): void {
  for (const [other, title] of ALL) {
    if (other === key) continue;
    const list = shortcuts(ctx, other);
    const kept = list.filter((a) => !chords.some((chord) => sameChord(a, chord)));
    if (kept.length === list.length) continue;
    const taken = list.find((a) => !kept.includes(a)) as string;
    const [, keyval, mods] = Gtk.accelerator_parse(taken);
    ctx.settings.set_strv(schemaKey(other), kept);
    ctx.toast(fmt(_("%s was removed from “%s”"), Gtk.accelerator_get_label(keyval, mods ?? 0), _(title)));
  }
}

function sameChord(a: string, b: string): boolean {
  if (a === "" || b === "") return false;
  const [okA, keyA, modsA] = Gtk.accelerator_parse(a);
  const [okB, keyB, modsB] = Gtk.accelerator_parse(b);
  return okA && okB && Gdk.keyval_to_lower(keyA) === Gdk.keyval_to_lower(keyB) && modsA === modsB;
}
