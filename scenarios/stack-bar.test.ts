// SPDX-License-Identifier: GPL-3.0-or-later

// Coming back from the overview, a stack bar fades in through its copy and
// is opaque from the first paint of the real bar (#105).

import assert from "node:assert/strict";
import { test } from "node:test";

import { withSession } from "./lib/session.js";
import { openInTurn } from "./lib/steps.js";

test("stack bar: fades in as the overview closes, and is opaque once it has", async (t) => {
  await withSession(t, {}, async (s) => {
    const ws = (await openInTurn(s, 2)).sort((a, b) => a.title.localeCompare(b.title));
    await s.focus(ws[0].title);
    await s.keys("Super_L", "Shift_L", "Alt_L", "l");
    await s.settled();
    await s.eval("Main.overview.show(); 0");
    await s.waitFor(
      () => s.eval<boolean>("Main.overview.visible && !Main.overview.animationInProgress"),
      (v) => v,
      { what: "the overview to open" },
    );
    // The opacity of the bar's copy, then of its holder, at each paint.
    await s.eval(`(() => {
      globalThis.__parquetBarFade = [];
      globalThis.__parquetBarFadeId = global.stage.connect("after-paint", () => {
        const h = global.window_group.get_children().find(c => c.name === "parquet-stack-strip");
        const copy = Main.uiGroup.get_children().find(c => c.name === "parquet-overview-copy:parquet-stack-strip");
        if (h && h.is_mapped()) __parquetBarFade.push({ copy: false, opacity: h.opacity });
        else if (copy) __parquetBarFade.push({ copy: true, opacity: copy.opacity });
      });
      return 0;
    })()`);
    await s.eval("Main.overview.hide(); 0");
    await s.waitFor(
      () => s.eval<boolean>("Main.overview.visible || Main.overview.animationInProgress"),
      (v) => !v,
      { what: "the overview to close" },
    );
    await s.settled();
    const paints = await s.eval<Array<{ copy: boolean; opacity: number }>>(
      "global.stage.disconnect(__parquetBarFadeId); __parquetBarFade",
    );
    assert.ok(
      paints[0]?.copy && paints[0].opacity < 255,
      "the bar starts transparent as the overview closes",
    );
    const real = paints.filter((p) => !p.copy);
    assert.ok(real.length > 0, "the bar itself is drawn after the overview");
    assert.ok(
      real.every((p) => p.opacity === 255),
      "and is opaque from its first paint",
    );
  });
});
