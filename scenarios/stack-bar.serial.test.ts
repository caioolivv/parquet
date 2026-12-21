// SPDX-License-Identifier: GPL-3.0-or-later

// A stack's tab bar is drawn on its window at every paint of the window's
// move and resize (#105), not at the tile the window is still on its way to.
// Serial: it samples every paint. On the parent commit the bar jumps to the
// final tile while the window animates there, so it is far off its window for
// the whole animation; only the paints before the client commits the new size
// (the real window still at its old frame, the bar already laid out for the
// new one) may be off now.

import assert from "node:assert/strict";
import { test } from "node:test";

import { withSession } from "./lib/session.js";
import { openInTurn } from "./lib/steps.js";

// Hooked to the stage's after-paint: for each paint, how far the focused
// window's bar is from where the window is drawn (its actor's transform
// applied to its frame), at the left and in width, and whether the actor is
// off its frame.
const PROBE = `(() => {
  globalThis.__parquetBarProbe = [];
  globalThis.__parquetBarProbeId = global.stage.connect("after-paint", () => {
    const all = (a) => [a, ...a.get_children().flatMap(all)];
    const w = global.display.focus_window;
    const a = w && w.get_compositor_private();
    const bar = all(global.window_group).find(c => c.name === "parquet-stack-bar");
    if (!bar || !a || !a.visible || a.width === 0) return;
    const f = w.get_frame_rect(), b = w.get_buffer_rect();
    const ae = a.get_transformed_extents(), be = bar.get_transformed_extents();
    const sx = ae.get_width() / a.width, sy = ae.get_height() / a.height;
    __parquetBarProbe.push({
      dx: be.get_x() - (ae.get_x() + (f.x - b.x) * sx),
      dw: be.get_width() - f.width * sx,
      moving: a.translation_x !== 0 || a.translation_y !== 0 || sx !== 1 || sy !== 1,
    });
  });
  return 0;
})()`;

const STOP = `(() => {
  global.stage.disconnect(__parquetBarProbeId);
  return __parquetBarProbe;
})()`;

type Sample = { dx: number; dw: number; moving: boolean };

test("stack bar: drawn on its window at every paint of a resize of the stack's tile", async (t) => {
  await withSession(t, {}, async (s) => {
    const ws = (await openInTurn(s, 3)).sort((a, b) => a.title.localeCompare(b.title));
    await s.settled();
    // w1 and w2 stack, beside w3.
    await s.focus(ws[1].title);
    await s.keys("Super_L", "Shift_L", "Alt_L", "h");
    await s.settled();
    await s.waitFor(
      () => s.stackThumbnails(),
      (th) => th.length === 2,
      { what: "two stack tabs" },
    );

    await s.eval(PROBE);
    await s.keys("Super_L", "Control_L", "l");
    await s.settled();
    await s.keys("Super_L", "Control_L", "h");
    await s.settled();
    const samples = await s.eval<Sample[]>(STOP);

    assert.ok(
      samples.filter((p) => p.moving).length >= 5,
      `paints with the window animating were sampled (${samples.length} in all)`,
    );
    const off = samples.filter((p) => [p.dx, p.dw].some((d) => Math.abs(d) > 3));
    assert.ok(
      off.length <= 4,
      `the bar stays on its window: ${off.length} paints off: ${JSON.stringify(off)}`,
    );
  });
});
