// SPDX-License-Identifier: GPL-3.0-or-later

// #203: resizing a stack during a focus change must let its tabs finish
// fading to the opacity that goes with the bar's focus color.

import assert from "node:assert/strict";
import { test } from "node:test";

import { schemeFor, tabPalette } from "../src/model/TabStyle.js";
import { withSession } from "./lib/session.js";
import { openInTurn } from "./lib/steps.js";

for (const slow of [false, true]) {
  test(`stack bar: tabs follow focus through resizes and cycling with ${slow ? "slow" : "normal"} clients`, async (t) => {
    await withSession(t, {}, async (s) => {
      await s.setAnimations(true);
      const [other, shown, neighbor] = (await openInTurn(s, 3, slow ? ["--slow-commit", "70"] : [])).sort(
        (a, b) => a.title.localeCompare(b.title),
      );
      await s.settled();
      await s.focus(shown.title);
      await s.keys("Super_L", "Shift_L", "Alt_L", "h");
      await s.settled();

      const scheme =
        await s.eval<string>(`new imports.gi.Gio.Settings({schema_id: "org.gnome.desktop.interface"})
        .get_string("color-scheme")`);
      const palette = tabPalette(schemeFor(scheme));
      async function checkBar(focus: number): Promise<void> {
        assert.equal(await s.focusedId(), focus);
        const active = focus !== neighbor.id;
        const color = (active ? palette.bar : palette.backdropBar) + "ff";
        await s.waitFor(
          () =>
            s.eval<{ color: string; tabs: number[] }>(`const strip = global.window_group.get_children()
              .find(c => c.name === "parquet-stack-strip" && c.is_mapped());
            const children = strip.get_children().filter(c => c.is_mapped());
            const bar = children.find(c => c.name === "parquet-stack-bar");
            ({ color: bar.get_theme_node().get_background_color().to_string(),
               tabs: children.filter(c => c.name?.startsWith("parquet-stack:")).map(c => c.opacity) })`),
          (v) => v.color === color && v.tabs.length === 2 && v.tabs.every((o) => o === (active ? 255 : 128)),
          { what: active ? "both tabs bright on the focused bar" : "both tabs dim on the backdrop bar" },
        );
      }

      await s.focus(neighbor.title);
      await checkBar(neighbor.id);
      await s.focus(shown.title);
      await s.keys("Super_L", "Control_L", "l");
      await s.settled();
      await checkBar(shown.id);

      await s.focus(neighbor.title);
      await s.keys("Super_L", "Control_L", "h");
      await s.settled();
      await checkBar(neighbor.id);

      await s.focus(shown.title);
      await checkBar(shown.id);
      await s.keys("Super_L", "bracketright");
      await s.keys("Super_L", "Control_L", "l");
      await s.settled();
      await checkBar(other.id);
    });
  });
}
