// SPDX-License-Identifier: GPL-3.0-or-later

// The welcome slides: the basics of the extension, shown the first time
// Preferences opens and from the General page afterwards. Shortcuts are
// read from the settings, so the slides show the ones in use.

import Adw from "gi://Adw";
import Gtk from "gi://Gtk";

import { _, fmt } from "./i18n.js";
import type { PrefsContext } from "./rows.js";

const ARROWS: Record<string, string> = { Left: "←", Down: "↓", Up: "↑", Right: "→" };

// The first shortcut of an action, as GTK writes it ("Super+H"), or null
// when it has none.
function label(ctx: PrefsContext, key: string): string | null {
  const accel = ctx.settings.get_strv(`keybinding-${key}`).find((a) => a !== "");
  if (!accel) return null;
  const [ok, keyval, mods] = Gtk.accelerator_parse(accel);
  return ok ? Gtk.accelerator_get_label(keyval, mods ?? 0) : null;
}

// The arrow for an arrow key's name, or the name itself. GTK translates key
// names, so they are compared as it gives them.
function arrow(name: string): string {
  for (const [key, symbol] of Object.entries(ARROWS)) {
    const [, keyval] = Gtk.accelerator_parse(key);
    if (Gtk.accelerator_get_label(keyval, 0) === name) return symbol;
  }
  return name;
}

// Four directional shortcuts in one line: "Super+Shift+ H J K L" when they
// share their modifiers, each in full otherwise.
function directions(ctx: PrefsContext, action: string): string {
  const keys = ["left", "down", "up", "right"].map((d) => label(ctx, `${action}-${d}`));
  if (keys.some((k) => k === null)) return keys.filter((k) => k !== null).join("  ");
  const parts = (keys as string[]).map((k) => {
    const cut = k.lastIndexOf("+", k.length - 2);
    return [k.slice(0, cut + 1), k.slice(cut + 1)] as const;
  });
  if (parts.some(([mods]) => mods !== parts[0][0])) return (keys as string[]).join("  ");
  return `${parts[0][0]} ${parts.map(([, key]) => arrow(key)).join(" ")}`;
}

function bold(text: string | null): string {
  return text ? `<b>${text.replace(/&/g, "&amp;").replace(/</g, "&lt;")}</b>` : `<i>${_("no shortcut")}</i>`;
}

function slides(ctx: PrefsContext): Array<[drawing: string, title: string, text: string]> {
  return [
    [
      "mode-tiling",
      _("Welcome to Parquet"),
      _(
        "Windows share the screen instead of piling up. A new window splits the space of the focused one, " +
          "and closing a window gives its space back.",
      ),
    ],
    [
      "welcome-keyboard",
      _("The Keyboard"),
      [
        fmt(_("Focus a neighbor with %s."), bold(directions(ctx, "focus"))),
        fmt(_("Swap with it: %s."), bold(directions(ctx, "swap"))),
        fmt(_("Move the window or its whole stack: %s."), bold(directions(ctx, "move"))),
        fmt(_("Resize it: %s."), bold(directions(ctx, "resize"))),
        fmt(_("%s turns it around its neighbor."), bold(label(ctx, "toggle-orientation"))),
      ].join("\n"),
    ],
    [
      "welcome-mouse",
      _("The Mouse"),
      _(
        "Drag a window onto another to swap them, or near a tile's edge to split that tile. " +
          "Drag the border between two windows to resize both.",
      ),
    ],
    [
      "welcome-float",
      _("Floating and Stacks"),
      [
        fmt(_("%s takes a window out of the layout, and puts it back."), bold(label(ctx, "toggle-float"))),
        fmt(
          _(
            "%s joins a neighboring tile or takes the window out beside its stack; %s and %s switch between tabs.",
          ),
          bold(directions(ctx, "stack")),
          bold(label(ctx, "stack-next")),
          bold(label(ctx, "stack-prev")),
        ),
        _("Holding Ctrl while dropping a dragged window in the middle of a tile stacks it there too."),
      ].join("\n"),
    ],
    [
      "welcome-modes",
      _("Modes"),
      [
        _(
          "Each workspace and monitor is tiled, left alone, or in focus mode: one window in the middle, " +
            "the others as thumbnails beside it.",
        ),
        fmt(
          _("%s turns tiling off and on, %s toggles focus mode, and so does the button in the top bar."),
          bold(label(ctx, "toggle-no-tiling")),
          bold(label(ctx, "toggle-focus-mode")),
        ),
        _("The Modes page sets the mode each one starts in."),
      ].join("\n"),
    ],
    [
      "welcome-rules",
      _("Window Rules"),
      _(
        "Some windows are best left alone, or opened floating. List them on the Window Rules page, " +
          "or choose Pick a Window… in the top bar's menu and click one.",
      ),
    ],
  ];
}

// One slide: the drawing, then its title and text.
function slide(ctx: PrefsContext, drawing: string, title: string, text: string): Gtk.Widget {
  const box = new Gtk.Box({
    orientation: Gtk.Orientation.VERTICAL,
    spacing: 12,
    hexpand: true,
    vexpand: true,
    valign: Gtk.Align.CENTER,
    margin_start: 36,
    margin_end: 36,
  });
  const picture = Gtk.Picture.new_for_filename(ctx.illustration(drawing));
  picture.content_fit = Gtk.ContentFit.CONTAIN;
  picture.can_shrink = true;
  box.append(picture);
  box.append(
    new Gtk.Label({
      label: title,
      css_classes: ["title-1"],
      wrap: true,
      justify: Gtk.Justification.CENTER,
      margin_top: 12,
    }),
  );
  box.append(
    new Gtk.Label({
      label: text,
      use_markup: true,
      wrap: true,
      justify: Gtk.Justification.CENTER,
      max_width_chars: 52,
    }),
  );
  return box;
}

export function showWelcome(ctx: PrefsContext): void {
  const carousel = new Adw.Carousel({
    vexpand: true,
    hexpand: true,
    halign: Gtk.Align.FILL,
    overflow: Gtk.Overflow.HIDDEN,
  });
  for (const [drawing, title, text] of slides(ctx)) carousel.append(slide(ctx, drawing, title, text));
  const back = new Gtk.Button({ label: _("Back"), sensitive: false });
  const next = new Gtk.Button({ label: _("Next"), css_classes: ["suggested-action"] });
  const bar = new Gtk.Box({
    spacing: 12,
    margin_top: 12,
    margin_bottom: 12,
    margin_start: 12,
    margin_end: 12,
  });
  bar.append(back);
  bar.append(new Adw.CarouselIndicatorDots({ carousel, hexpand: true }));
  bar.append(next);

  const view = new Adw.ToolbarView({ content: carousel });
  view.add_top_bar(new Adw.HeaderBar());
  view.add_bottom_bar(bar);
  const dialog = new Adw.Dialog({
    title: _("Welcome"),
    content_width: 560,
    content_height: 640,
    child: view,
  });

  const last = (): number => carousel.n_pages - 1;
  const page = (): number => Math.round(carousel.position);
  const sync = (): void => {
    back.sensitive = page() > 0;
    next.label = page() >= last() ? _("Done") : _("Next");
  };
  carousel.connect("page-changed", sync);
  back.connect("clicked", () => carousel.scroll_to(carousel.get_nth_page(Math.max(0, page() - 1)), true));
  next.connect("clicked", () => {
    if (page() >= last()) dialog.close();
    else carousel.scroll_to(carousel.get_nth_page(page() + 1), true);
  });
  dialog.present(ctx.window);
}
