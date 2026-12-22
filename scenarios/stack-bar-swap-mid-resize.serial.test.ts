// SPDX-License-Identifier: GPL-3.0-or-later

// A swap that lands while a resize still animates never draws a stack's bar
// laid out for the other tile's window (#213): until the relayout, the bar is
// left as it was. Serial: it samples every paint, and the paint that shows it
// is one between the swap and its relayout, so it swaps many times.

import assert from "node:assert/strict";
import { test } from "node:test";

import { withSession } from "./lib/session.js";
import { openInTurn } from "./lib/steps.js";

const SWAPS = 40;

// Hooked to the stage's after-paint: the separators between the bar's two
// tabs, and how much wider than its window the bar is.
const PROBE = `(() => {
  const w = global.display.focus_window;
  globalThis.__parquetSwapPaints = [];
  globalThis.__parquetSwapPaintsId = global.stage.connect("after-paint", () => {
    const a = w.get_compositor_private();
    const group = global.window_group;
    const holder = group.get_children().find(c => c.name === "parquet-stack-strip");
    const bar = holder.get_children().find(c => c.name === "parquet-stack-bar");
    if (!bar.is_mapped()) return;
    const clone = a.opacity === 0 && group.get_children().find(c => c.name === "parquet-clone:" + w.get_id());
    const width = clone
      ? clone.get_transformed_extents().get_width()
      : (w.get_frame_rect().width * a.get_transformed_extents().get_width()) / a.width;
    __parquetSwapPaints.push({
      separators: holder.get_children().filter(c => !c.name && c.width === 1).length,
      dw: Math.round(bar.get_transformed_extents().get_width() - width),
    });
  });
  return 0;
})()`;

const STOP = `(() => {
  global.stage.disconnect(__parquetSwapPaintsId);
  return __parquetSwapPaints;
})()`;

const pause = (ms: number): Promise<unknown> => new Promise((resolve) => setTimeout(resolve, ms));

test("stack bar: laid out for its own window through swaps during a resize", async (t) => {
  await withSession(t, {}, async (s) => {
    await s.setAnimations(true);
    const [, , w3] = (await openInTurn(s, 3)).sort((a, b) => a.title.localeCompare(b.title));
    await s.focus(w3.title);
    await s.keys("Super_L", "Shift_L", "Alt_L", "k");
    await s.waitFor(
      () => s.stackThumbnails(),
      (tabs) => tabs.length === 2,
      { what: "two stack tabs" },
    );
    // Tiles of different widths.
    await s.keys("Super_L", "Control_L", "l");
    await s.settled();

    await s.eval(PROBE);
    for (let i = 0; i < SWAPS; i++) {
      await s.keys("Super_L", "Control_L", i % 4 < 2 ? "l" : "h");
      // Spread over the resize, to swap at all its stages.
      await pause(10 + ((i * 17) % 130));
      await s.keys("Super_L", "Shift_L", i % 2 ? "l" : "h");
      await pause(30);
    }
    await s.settled();
    const paints = await s.eval<Array<{ separators: number; dw: number }>>(STOP);

    // A tile's width is off by hundreds of pixels; a commit still on its way,
    // by a resize step.
    const off = paints.filter((p) => p.separators !== 1 || Math.abs(p.dw) > 100);
    assert.ok(
      off.length === 0,
      `the bar is its window's: ${off.length} of ${paints.length} paints off: ` +
        JSON.stringify(off.slice(0, 6)),
    );
  });
});
