// SPDX-License-Identifier: GPL-3.0-or-later

// General preferences (PR-21): how resizing, floating and dragging behave,
// and logging.

import Adw, { type AdwPreferencesPage } from "gi://Adw";
import { _ } from "./i18n.js";
import { choiceRow, spinRow, switchRow, type PrefsContext } from "./rows.js";

export function generalPage(ctx: PrefsContext): AdwPreferencesPage {
  const page = new Adw.PreferencesPage({ title: _("General"), icon_name: "preferences-system-symbolic" });

  const behaviour = new Adw.PreferencesGroup({ title: _("Behavior") });
  behaviour.add(spinRow(ctx, "resize-step", _("Resize step"),
    _("Share of a split each resize shortcut moves"), { min: 0.01, max: 0.5, step: 0.01, digits: 2 }));
  behaviour.add(spinRow(ctx, "drag-zone-edge-fraction", _("Drop zone edges"),
    _("Share of a tile, on each side, where a dropped window splits it instead of swapping"),
    { min: 0.05, max: 0.49, step: 0.01, digits: 2 }));
  page.add(behaviour);

  const floating = new Adw.PreferencesGroup({ title: _("Floating windows") });
  floating.add(switchRow(ctx, "float-center-enabled", _("Center floated windows"),
    _("A window taken out of the layout is centered at its own size")));
  floating.add(spinRow(ctx, "float-default-fraction", _("Default floating size"),
    _("Share of the screen a floated window takes when its own size is unknown"),
    { min: 0.1, max: 1, step: 0.05, digits: 2 }));
  page.add(floating);

  const debug = new Adw.PreferencesGroup({ title: _("Troubleshooting") });
  debug.add(choiceRow(ctx, "log-level", _("Log level"), _("How much the extension writes to the system journal"), [
    ["error", _("Errors")], ["warn", _("Warnings")], ["info", _("Information")], ["debug", _("Debugging")],
  ]));
  page.add(debug);
  return page;
}
