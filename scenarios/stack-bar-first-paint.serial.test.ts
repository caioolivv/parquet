// SPDX-License-Identifier: GPL-3.0-or-later

// A stack's tab bar is in its place above its window at every paint of a move,
// a swap and a rotation, the first included (#213): the same height, the same
// offset from the window as at rest and as wide, the only one drawn, with its
// tabs opaque and its text not stretched, and the focus border is on the
// window. Serial: it samples every paint.

import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";

import { withSession } from "./lib/session.js";
import { openInTurn } from "./lib/steps.js";

// Hooked to the stage's after-paint: where the bar is drawn against where the
// stack's shown window is, that is its actor's transform applied to its frame,
// or while the actor is at opacity 0 the snapshot standing in for it.
const PROBE = `(() => {
  const w = global.display.focus_window;
  const sample = () => {
    const a = w.get_compositor_private();
    const group = global.window_group;
    const holders = group.get_children().filter(c => c.name === "parquet-stack-strip");
    const bar = holders.flatMap(h => h.get_children()).find(c => c.name === "parquet-stack-bar");
    const f = w.get_frame_rect(), b = w.get_buffer_rect();
    const ae = a.get_transformed_extents();
    const sx = ae.get_width() / a.width, sy = ae.get_height() / a.height;
    const clone = a.opacity === 0 && group.get_children().find(c => c.name === "parquet-clone:" + w.get_id());
    const ce = clone && clone.get_transformed_extents();
    const win = ce
      ? { x: ce.get_x(), y: ce.get_y(), width: ce.get_width() }
      : { x: ae.get_x() + (f.x - b.x) * sx, y: ae.get_y() + (f.y - b.y) * sy, width: f.width * sx };
    const moving = a.opacity === 0 || a.translation_x !== 0 || a.translation_y !== 0 || sx !== 1 || sy !== 1;
    const ring = group.get_children().find(c => c.name === "parquet-focus-border").get_first_child();
    const re = ring.get_transformed_extents();
    const border = ring.is_mapped()
      ? [re.get_x() - win.x, re.get_y() - win.y, re.get_width() - win.width].map(Math.round)
      : null;
    if (!bar || !bar.is_mapped() || bar.get_parent().opacity === 0) return { shown: false, moving, border };
    const be = bar.get_transformed_extents();
    const all = (c) => [c, ...c.get_children().flatMap(all)];
    const drawn = all(group).filter(c => c.is_mapped() && c.get_paint_opacity() > 0);
    const tabs = drawn.filter(c => c.name?.startsWith("parquet-stack:"));
    return {
      shown: true,
      moving,
      border,
      dx: Math.round(be.get_x() - win.x),
      dy: Math.round(be.get_y() - win.y),
      dw: Math.round(be.get_width() - win.width),
      height: Math.round(be.get_height()),
      // How many bars and tabs are drawn, how faint the faintest tab is, and
      // whether anything stretches the bar's text.
      bars: drawn.filter(c => c.name === "parquet-stack-bar").length,
      tabs: tabs.length,
      opacity: Math.min(...tabs.map(c => c.get_paint_opacity())),
      stretched: Math.abs(be.get_width() / bar.width - 1) > 0.01,
    };
  };
  globalThis.__parquetBarPaints = { rest: sample(), paints: [] };
  globalThis.__parquetBarPaintsId = global.stage.connect("after-paint", () => {
    __parquetBarPaints.paints.push(sample());
  });
  return 0;
})()`;

const STOP = `(() => {
  global.stage.disconnect(__parquetBarPaintsId);
  return __parquetBarPaints;
})()`;

type Sample = {
  shown: boolean;
  moving: boolean;
  dx: number;
  dy: number;
  dw: number;
  height: number;
  bars: number;
  tabs: number;
  opacity: number;
  stretched: boolean;
  // The focus border's left, top and width against the window's.
  border: number[] | null;
};

const CASES = [
  { name: "a move to the other side", keys: ["Super_L", "Alt_L", "h"] },
  { name: "a move into another shape", keys: ["Super_L", "Alt_L", "j"] },
  { name: "a swap", keys: ["Super_L", "Shift_L", "h"] },
  { name: "a rotation", keys: ["Super_L", "e"] },
];

async function paintsOf(t: TestContext, flags: string[], keys: string[]): Promise<void> {
  await withSession(t, {}, async (s) => {
    await s.setAnimations(true);
    const [, , w3] = (await openInTurn(s, 3, flags)).sort((a, b) => a.title.localeCompare(b.title));
    await s.focus(w3.title);
    await s.keys("Super_L", "Shift_L", "Alt_L", "k");
    await s.waitFor(
      () => s.stackThumbnails(),
      (tabs) => tabs.length === 2,
      { what: "two stack tabs" },
    );
    await s.settled();

    await s.eval(PROBE);
    await s.keys(...keys);
    await s.waitFor(
      () => s.eval<number>("__parquetBarPaints.paints.filter(p => p.moving).length"),
      (n) => n > 0,
      { what: "the window to animate" },
    );
    await s.settled();
    const { rest, paints } = await s.eval<{ rest: Sample; paints: Sample[] }>(STOP);

    assert.ok(rest.shown, "the bar is shown before the key");
    const off = paints.flatMap((p, paint) => {
      const fits =
        p.shown &&
        (["dx", "dy", "dw", "height"] as const).every((k) => Math.abs(p[k] - rest[k]) <= 2) &&
        (["bars", "tabs", "opacity", "stretched"] as const).every((k) => p[k] === rest[k]);
      return fits ? [] : [{ paint, ...p }];
    });
    assert.ok(
      off.length === 0,
      `the bar stays on its window: ${off.length} of ${paints.length} paints off ${JSON.stringify(rest)}: ` +
        JSON.stringify(off.slice(0, 6)),
    );
    // The ring is scaled with its window, up to twice as thick in these.
    const ringOff = paints.flatMap((p, paint) =>
      p.border?.every((v, i) => Math.abs(v - rest.border![i]) <= 7) ? [] : [{ paint, border: p.border }],
    );
    assert.ok(
      ringOff.length === 0,
      `the focus border stays on its window: ${ringOff.length} of ${paints.length} paints off ` +
        `${JSON.stringify(rest.border)}: ${JSON.stringify(ringOff.slice(0, 6))}`,
    );
  });
}

for (const { client, flags } of [
  { client: "", flags: [] },
  { client: " of a slow client", flags: ["--slow-commit", "70"] },
]) {
  for (const { name, keys } of CASES) {
    test(`stack bar: in its place at every paint of ${name}${client}`, async (t) => {
      await paintsOf(t, flags, keys);
    });
  }
}
