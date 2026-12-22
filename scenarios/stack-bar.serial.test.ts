// SPDX-License-Identifier: GPL-3.0-or-later

// A stack's tab bar is drawn on its window at every paint of the window's
// move and resize (#105), not at the tile the window is still on its way to,
// and while the window waits for its client's commit, held behind its
// snapshot at its old size, the bar is as wide as that and not as the new
// tile. Serial: it samples every paint. On the parent commit the bar jumps to
// the final tile while the window animates there, and a slow client leaves it
// that wide for the whole wait. Coming back from the overview, the bar fades
// in rather than appearing at once.

import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";

import { withSession } from "./lib/session.js";
import { openInTurn } from "./lib/steps.js";

// Hooked to the stage's after-paint: for each paint, how far the focused
// window's bar is from where the window is drawn, at the left and in width,
// and whether the actor is off its frame. That is the actor's transform applied
// to its frame, or while the actor is held at opacity 0 the snapshot standing
// in for it.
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
    const clone = a.opacity === 0 && global.window_group.get_children().find(c => c.name === "parquet-clone:" + w.get_id());
    const ce = clone && clone.get_transformed_extents();
    __parquetBarProbe.push({
      dx: be.get_x() - (ce ? ce.get_x() : ae.get_x() + (f.x - b.x) * sx),
      dw: be.get_width() - (ce ? ce.get_width() : f.width * sx),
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

type Setup = { flags: string[]; keys: string[]; gapMs: number };

async function resizes(t: TestContext, { flags, keys, gapMs }: Setup): Promise<Sample[]> {
  let samples: Sample[] = [];
  await withSession(t, {}, async (s) => {
    const ws = (await openInTurn(s, 3, flags)).sort((a, b) => a.title.localeCompare(b.title));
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
    for (const key of keys) {
      await s.keys("Super_L", "Control_L", key);
      await new Promise((resolve) => setTimeout(resolve, gapMs));
    }
    await s.settled();
    samples = await s.eval<Sample[]>(STOP);
  });
  return samples;
}

function assertOnWindow(samples: Sample[]): void {
  assert.ok(
    samples.filter((p) => p.moving).length >= 5,
    `paints with the window animating were sampled (${samples.length} in all)`,
  );
  const off = samples.filter((p) => [p.dx, p.dw].some((d) => Math.abs(d) > 5));
  assert.ok(off.length <= 2, `the bar stays on its window: ${off.length} paints off: ${JSON.stringify(off)}`);
}

test("stack bar: drawn on its window at every paint of a resize of the stack's tile", async (t) => {
  assertOnWindow(await resizes(t, { flags: [], keys: ["l", "h"], gapMs: 400 }));
});

test("stack bar: as wide as its window while a slow client has not committed a resize", async (t) => {
  assertOnWindow(
    await resizes(t, { flags: ["--slow-commit", "70"], keys: ["l", "l", "h", "h", "l", "h"], gapMs: 90 }),
  );
});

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
