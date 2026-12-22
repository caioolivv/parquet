// SPDX-License-Identifier: GPL-3.0-or-later

// The window that asks what to do with a picked window: a program of its own,
// started by the extension. It reads one line of JSON from standard input and
// prints the choice as another, or nothing when it is closed.

import Adw from "gi://Adw";
import Gdk from "gi://Gdk?version=4.0";
import Gio from "gi://Gio";
import GioUnix from "gi://GioUnix";
import Gtk from "gi://Gtk?version=4.0";
import Pango from "gi://Pango";

import { type Behavior, BEHAVIORS, type RuleRequest, type Scope, SCOPES } from "./model/WindowChoice.js";
import { RULE_WINDOW_ID } from "./model/WindowRules.js";
import Gettext from "gettext";

type Input = RuleRequest & { domain: string; localeDir: string };

const stdin = new Gio.DataInputStream({
  base_stream: new GioUnix.InputStream({ fd: 0, close_fd: false }),
});
const input = JSON.parse(stdin.read_line_utf8(null)[0] ?? "") as Input;
Gettext.bindtextdomain(input.domain, input.localeDir);
const _ = (text: string): string => Gettext.domain(input.domain).gettext(text);

type Radio = { row: Adw.ActionRow; check: Gtk.CheckButton };

// A radio row. Window titles and app names go in subtitles, never read as
// markup.
function radioRow(title: string, subtitle: string, group: Gtk.CheckButton | null): Radio {
  const check = new Gtk.CheckButton({ valign: Gtk.Align.CENTER });
  if (group) check.set_group(group);
  const row = new Adw.ActionRow({
    use_markup: false,
    use_underline: true,
    title,
    subtitle,
    subtitle_lines: 2,
    activatable_widget: check,
  });
  row.add_prefix(check);
  return { row, check };
}

type Radios<Value extends string> = Record<Value, Radio>;

function radioGroup<Value extends string>(
  title: string,
  values: readonly Value[],
  rows: Record<Value, [title: string, subtitle: string]>,
  chosen: Value,
): { group: Adw.PreferencesGroup; radios: Radios<Value> } {
  const group = new Adw.PreferencesGroup({ title });
  const radios = {} as Radios<Value>;
  let first: Gtk.CheckButton | null = null;
  for (const value of values) {
    const [title, subtitle] = rows[value];
    const radio = radioRow(title, subtitle, first);
    first ??= radio.check;
    radio.check.active = value === chosen;
    group.add(radio.row);
    radios[value] = radio;
  }
  return { group, radios };
}

function chosenIn<Value extends string>(values: readonly Value[], radios: Radios<Value>): Value {
  return values.find((value) => radios[value].check.active)!;
}

function button(label: string, activate: () => void): Gtk.Button {
  const widget = new Gtk.Button({ label, use_underline: true, halign: Gtk.Align.CENTER });
  widget.add_css_class("pill");
  widget.connect("clicked", activate);
  return widget;
}

// The two groups of choices and Apply, which prints the choice.
function addChoices(box: Gtk.Box, window: Gtk.Window): void {
  const { offers, current } = input;
  const behavior = radioGroup<Behavior>(
    _("Behavior"),
    BEHAVIORS,
    {
      tile: [_("_Tile normally"), ""],
      float: [_("Open _floating"), _("This window now, others when they open")],
      never: [_("_Never tile"), ""],
    },
    current.behavior,
  );
  const scope = radioGroup<Scope>(
    _("Applies to"),
    SCOPES,
    {
      app: [_("_Every window of the app"), input.app],
      title: [_("_Only this title"), input.title ?? ""],
    },
    current.scope,
  );
  const apply = button(_("_Apply"), () => {
    const choice = { behavior: chosenIn(BEHAVIORS, behavior.radios), scope: chosenIn(SCOPES, scope.radios) };
    print(JSON.stringify(choice));
    window.close();
  });
  apply.add_css_class("suggested-action");

  const note = (label: string): Gtk.Label => {
    const widget = new Gtk.Label({
      label,
      wrap: true,
      max_width_chars: 40,
      justify: Gtk.Justification.CENTER,
    });
    widget.add_css_class("dim-label");
    return widget;
  };
  const limit = note(_("A rule for the whole app comes first."));
  const overridden = note(_("A rule for this title in every app comes first for this window."));
  const shared = note(_("This changes a rule for every app's windows with this title."));
  // Only what the chosen scope can bring about is left to choose, and Apply
  // only when it would write something.
  const update = (): void => {
    const chosenScope = chosenIn(SCOPES, scope.radios);
    const offered = offers[chosenScope];
    for (const value of SCOPES) scope.radios[value].row.sensitive = offers[value].length > 0;
    for (const value of BEHAVIORS) behavior.radios[value].row.sensitive = offered.includes(value);
    if (!offered.includes(chosenIn(BEHAVIORS, behavior.radios))) {
      const fallback = offered.includes(current.behavior) ? current.behavior : offered[0];
      behavior.radios[fallback].check.active = true;
    }
    const effect = input.effects[`${chosenScope}:${chosenIn(BEHAVIORS, behavior.radios)}`];
    apply.sensitive = effect?.changes ?? false;
    limit.visible = chosenScope === "title" && offered.length < BEHAVIORS.length && offers.app.length > 0;
    overridden.visible = effect?.overridden ?? false;
    shared.visible = effect?.shared ?? false;
  };
  const radios = [...SCOPES.map((v) => scope.radios[v]), ...BEHAVIORS.map((v) => behavior.radios[v])];
  for (const { check } of radios) {
    // The radio left behind toggles first, while none of its group is active.
    check.connect("toggled", () => {
      if (check.active) update();
    });
  }
  update();
  for (const widget of [behavior.group, scope.group, limit, overridden, shared, apply]) box.append(widget);
  window.set_default_widget(apply);
}

// What is shown when there is nothing to choose.
function addExplanation(box: Gtk.Box, window: Gtk.Window, explanation: string): void {
  const name = [input.app, input.title].filter((s) => !!s).join(": ") || _("Untitled window");
  // A path or an address in a title has no space to wrap at.
  const heading = new Gtk.Label({
    label: name,
    wrap: true,
    wrap_mode: Pango.WrapMode.WORD_CHAR,
    ellipsize: Pango.EllipsizeMode.END,
    lines: 3,
    max_width_chars: 40,
    justify: Gtk.Justification.CENTER,
  });
  heading.add_css_class("heading");
  const text = new Gtk.Label({ label: explanation, wrap: true, justify: Gtk.Justification.CENTER });
  const close = button(_("_Close"), () => window.close());
  for (const widget of [heading, text, close]) box.append(widget);
  window.set_default_widget(close);
  close.grab_focus();
}

function open(application: Adw.Application): void {
  const window = new Adw.ApplicationWindow({
    application,
    title: _("Window Rules"),
    default_width: 420,
    resizable: false,
  });
  const box = new Gtk.Box({
    orientation: Gtk.Orientation.VERTICAL,
    spacing: 18,
    margin_top: 12,
    margin_bottom: 24,
    margin_start: 18,
    margin_end: 18,
  });
  if (input.explanation === null) addChoices(box, window);
  else addExplanation(box, window, input.explanation);

  const view = new Adw.ToolbarView({ content: box });
  // Only a close button: a minimized window would be left waiting unseen.
  view.add_top_bar(new Adw.HeaderBar({ decoration_layout: ":close" }));
  window.content = view;
  const keys = new Gtk.EventControllerKey();
  keys.connect("key-pressed", (_controller: unknown, keyval: number) => {
    if (keyval !== Gdk.KEY_Escape) return false;
    window.close();
    return true;
  });
  window.add_controller(keys);
  window.present();
}

// Not unique, so a new pick never reaches a window that is closing.
const application = new Adw.Application({
  application_id: RULE_WINDOW_ID,
  flags: Gio.ApplicationFlags.NON_UNIQUE,
});
application.connect("activate", () => open(application));
application.run([]);
