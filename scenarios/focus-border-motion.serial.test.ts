// SPDX-License-Identifier: GPL-3.0-or-later

// The focused window's border is drawn where its window is at every paint,
// through the animations of a swap, a resize and a newly opened window (#82):
// unlike a stack's bar (#105), it does not wait at the tile while the window
// is still on its way there. It fades in with a new window, then stays
// opaque while a resize holds the window behind its snapshot. Serial: it
// samples every paint. There is no border on the parent commit to fail on;
// with the translation and scale bindings left out it fails on the swap, and
// with the opacity binding kept past the fade it fails on the late resize.

import assert from "node:assert/strict";
import { test } from "node:test";

import { withSession } from "./lib/session.js";
import { openInTurn } from "./lib/steps.js";

// Hooked to the stage's after-paint: for each paint, how far the ring is
// drawn from where the focused window's actor puts its frame (ring outset
// included, the actor's scale applied), the focused window's id, the ring's
// and the actor's opacity, and whether the actor is fading (the shell's open
// animation; a resize's hold behind its snapshot sets opacity without a
// transition). Kept in a global the test reads back.
const PROBE = `(() => {
  globalThis.__parquetBorderProbe = [];
  globalThis.__parquetBorderProbeId = global.stage.connect("after-paint", () => {
    const holder = global.window_group.get_children().find(a => a.name === "parquet-focus-border");
    const w = global.display.focus_window;
    const a = w && w.get_compositor_private();
    if (!holder || !holder.visible || !a || a.width === 0 || a.height === 0) return;
    const ring = holder.get_first_child();
    const f = w.get_frame_rect(), b = w.get_buffer_rect();
    const ae = a.get_transformed_extents(), re = ring.get_transformed_extents();
    const sx = ae.get_width() / a.width, sy = ae.get_height() / a.height;
    const x = ae.get_x() + (f.x - b.x - 3) * sx, y = ae.get_y() + (f.y - b.y - 3) * sy;
    __parquetBorderProbe.push({
      id: Number(w.get_id()),
      dx: re.get_x() - x,
      dy: re.get_y() - y,
      dw: re.get_width() - (f.width + 6) * sx,
      dh: re.get_height() - (f.height + 6) * sy,
      moving: a.translation_x !== 0 || a.translation_y !== 0 || sx !== 1 || sy !== 1,
      ring: holder.opacity,
      window: a.opacity,
      fading: a.get_transition("opacity") !== null,
    });
  });
  return 0;
})()`;

type Sample = {
  id: number;
  dx: number;
  dy: number;
  dw: number;
  dh: number;
  moving: boolean;
  ring: number;
  window: number;
  fading: boolean;
};

const STOP = `(() => {
  global.stage.disconnect(__parquetBorderProbeId);
  return __parquetBorderProbe;
})()`;

test("focus border: drawn on its window at every paint of a swap, a resize, an open and a late resize", async (t) => {
  await withSession(t, {}, async (s) => {
    const ws = await openInTurn(s, 2);
    const left = ws.sort((a, b) => a.frame.x - b.frame.x)[0];
    await s.focus(left.title);
    await s.settled();

    await s.eval(PROBE);
    await s.keys("Super_L", "Shift_L", "l");
    await s.settled();
    await s.keys("Super_L", "Control_L", "h");
    await s.settled();
    // A third window opens with the focus, fading in under the shell's
    // open animation. It then resizes, committing late, so it is held
    // behind its snapshot for several paints.
    s.spawn("1", "0", "1", "--first-index", "3", "--slow-commit", "70");
    await s.waitForWindows(3);
    await s.settled();
    const third = await s.window("test-window r1 w3 slow70");
    await s.keys("Super_L", "Control_L", "h");
    await s.settled();
    const samples = await s.eval<Sample[]>(STOP);

    assert.ok(
      samples.filter((p) => p.moving).length >= 5,
      `paints with the window animating were sampled (${samples.length} in all)`,
    );
    const off = samples.filter((p) => [p.dx, p.dy, p.dw, p.dh].some((d) => Math.abs(d) > 0.5));
    assert.deepEqual(off, [], "the ring stays on its window's frame at every paint");
    // While the new window fades in, its ring fades with it.
    const fading = samples.filter((p) => p.fading);
    assert.ok(fading.length > 0, "the open's fade was sampled");
    for (const p of fading) assert.equal(p.ring, p.window, "the ring fades in with its window");
    // Once opaque, it no longer follows the window's opacity: held at 0
    // behind its snapshot, the window that faded in keeps its ring.
    const held = samples.filter((p) => p.id === third.id && p.window === 0 && !p.fading);
    assert.ok(held.length > 0, "a resize's hold was sampled");
    for (const p of held) assert.equal(p.ring, 255, "the ring stays opaque while its window is held");
  });
});

// For each paint while the focused window is held at opacity 0 behind its
// snapshot: the ring's opacity, and how far the ring's inside is from where
// the snapshot is drawn.
const HOLD_PROBE = `(() => {
  globalThis.__parquetBorderHold = [];
  globalThis.__parquetBorderHoldId = global.stage.connect("after-paint", () => {
    const holder = global.window_group.get_children().find(a => a.name === "parquet-focus-border");
    const w = global.display.focus_window;
    const a = w && w.get_compositor_private();
    if (!holder || !holder.visible || !a || !a.visible || a.opacity !== 0) return;
    const clone = global.window_group.get_children().find(c => c.name === "parquet-clone:" + w.get_id());
    if (!clone) return;
    const r = holder.get_first_child().get_transformed_extents(), c = clone.get_transformed_extents();
    __parquetBorderHold.push({
      ring: holder.opacity,
      away: Math.max(
        Math.abs(r.get_x() + 3 - c.get_x()),
        Math.abs(r.get_y() + 3 - c.get_y()),
        Math.abs(r.get_width() - 6 - c.get_width()),
        Math.abs(r.get_height() - 6 - c.get_height()),
      ),
    });
  });
  return 0;
})()`;

const HOLD_STOP = `(() => {
  global.stage.disconnect(__parquetBorderHoldId);
  return __parquetBorderHold;
})()`;

// A thumbnail's window is shown at its own frame, held at opacity 0, while
// its snapshot starts from the thumbnail; the ring drawn around that frame
// was a ring around nothing for a frame. Fails on the parent commit.
test("focus border: no ring away from a thumbnail's window as focus mode promotes it", async (t) => {
  await withSession(t, {}, async (s) => {
    const ws = await openInTurn(s, 3);
    const first = ws.find((w) => w.title.endsWith("w1"))!;
    await s.keys("Shift_L", "Super_L", "f");
    await s.waitFor(
      () => s.snapshot(),
      (snap) => (snap.focusMode?.[0]?.thumbnails.length ?? 0) === 2,
      { what: "focus mode with two thumbnails" },
    );
    await s.settled();

    await s.eval(HOLD_PROBE);
    await s.focus(first.title);
    await s.waitFor(
      () => s.snapshot(),
      (snap) => snap.focusMode?.[0]?.centered.id === first.id,
      { what: "the thumbnail's window centered" },
    );
    await s.settled();
    const held = await s.eval<Array<{ ring: number; away: number }>>(HOLD_STOP);

    assert.ok(held.length > 0, "the promotion's hold was sampled");
    const stray = held.filter((p) => p.ring > 0 && p.away > 2);
    assert.deepEqual(stray, [], "no ring shown away from the snapshot while the window is held");
  });
});
