// SPDX-License-Identifier: GPL-3.0-or-later

// A stack bar stays above its moving window, including an uncommitted
// resize (#105) and one that interrupts another (#283). Serial: the tests
// count moving and misaligned paints.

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

// `keys` resize the stack's tile, or with `swap` move it between tiles made
// unequal first.
type Setup = { flags: string[]; keys: string[]; gapMs: number; swap?: boolean };

async function motion(t: TestContext, { flags, keys, gapMs, swap }: Setup): Promise<Sample[]> {
  let samples: Sample[] = [];
  await withSession(t, {}, async (s) => {
    const ws = (await openInTurn(s, 3, flags)).sort((a, b) => a.title.localeCompare(b.title));
    // w1 and w2 stack, beside w3.
    await s.focus(ws[1].title);
    await s.keys("Super_L", "Shift_L", "Alt_L", "h");
    await s.settled();
    await s.waitFor(
      () => s.stackThumbnails(),
      (th) => th.length === 2,
      { what: "two stack tabs" },
    );

    if (swap) {
      const { width } = (await s.window(ws[1].title)).frame;
      await s.keys("Super_L", "Control_L", "l");
      await s.waitFor(
        () => s.window(ws[1].title),
        (w) => w.frame.width > width,
        { what: "the stack's tile grown" },
      );
      await s.settled();
    }

    await s.eval(PROBE);
    for (const key of keys) {
      await s.keys("Super_L", swap ? "Shift_L" : "Control_L", key);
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
  assertOnWindow(await motion(t, { flags: [], keys: ["l", "h"], gapMs: 400 }));
});

test("stack bar: as wide as its window while a slow client has not committed a resize", async (t) => {
  assertOnWindow(
    await motion(t, { flags: ["--slow-commit", "70"], keys: ["l", "l", "h", "h", "l", "h"], gapMs: 90 }),
  );
});

// Each resize lands while the last one is still crossfading or waiting, so the
// snapshot standing in for the window is seldom as wide as its frame.
test("stack bar: as wide as its window while resizes of a slow client overlap", async (t) => {
  assertOnWindow(
    await motion(t, { flags: ["--slow-commit", "70"], keys: ["l", "l", "h", "h", "l", "h"], gapMs: 40 }),
  );
});

// The snapshot then stands elsewhere than the frame, not only at another width.
test("stack bar: over its window while swaps of a slow client overlap", async (t) => {
  assertOnWindow(
    await motion(t, { flags: ["--slow-commit", "70"], keys: ["l", "h", "l", "h"], gapMs: 60, swap: true }),
  );
});
