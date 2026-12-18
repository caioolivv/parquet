// SPDX-License-Identifier: GPL-3.0-or-later

// Appearance preferences (PR-25): gaps, stack tabs, focus mode, the drop
// preview and the animation speed. The M5 overrides add their rows here as they land.

import Adw, { type AdwPreferencesPage } from "gi://Adw";
import { _ } from "./i18n.js";
import { choiceRow, spinRow, type PrefsContext } from "./rows.js";

export function appearancePage(ctx: PrefsContext): AdwPreferencesPage {
  const page = new Adw.PreferencesPage({ title: _("Appearance"), icon_name: "applications-graphics-symbolic" });

  const gaps = new Adw.PreferencesGroup({ title: _("Gaps") });
  gaps.add(spinRow(ctx, "gap-inner", _("Between windows"), _("In pixels"), { min: 0, max: 200, step: 1 }));
  gaps.add(spinRow(ctx, "gap-outer", _("Around the screen's edge"), _("In pixels"), { min: 0, max: 200, step: 1 }));
  page.add(gaps);

  const stacks = new Adw.PreferencesGroup({ title: _("Stacks") });
  stacks.add(spinRow(ctx, "stack-tab-height", _("Tab bar height"),
    _("Height of the tabs over a tile holding several windows, in pixels"), { min: 26, max: 48, step: 1 }));
  page.add(stacks);

  const focus = new Adw.PreferencesGroup({ title: _("Focus mode") });
  focus.add(spinRow(ctx, "focus-mode-fraction", _("Size of the centered window"),
    _("Share of the space beside the thumbnails"), { min: 0.5, max: 1, step: 0.05, digits: 2 }));
  focus.add(choiceRow(ctx, "focus-mode-side", _("Thumbnails"), _("Edge of the screen the thumbnails run along"), [
    ["right", _("Right")], ["bottom", _("Bottom")], ["left", _("Left")], ["top", _("Top")],
  ]));
  focus.add(spinRow(ctx, "focus-mode-thumbnail-size", _("Thumbnail size"),
    _("Side of each thumbnail, in pixels"), { min: 64, max: 512, step: 8 }));
  page.add(focus);

  const drag = new Adw.PreferencesGroup({ title: _("Dragging") });
  drag.add(spinRow(ctx, "drag-preview-opacity", _("Drop preview opacity"),
    _("How opaque the preview of where a dragged window lands is"), { min: 0, max: 1, step: 0.05, digits: 2 }));
  page.add(drag);

  const animations = new Adw.PreferencesGroup({ title: _("Animations") });
  animations.add(choiceRow(ctx, "animation-speed", _("Speed"),
    _("How fast Parquet's animations run. Windows opening and closing follow the desktop's"), [
      ["slow", _("Slow")], ["normal", _("Normal")], ["fast", _("Fast")], ["fastest", _("Fastest")],
    ]));
  page.add(animations);
  return page;
}
