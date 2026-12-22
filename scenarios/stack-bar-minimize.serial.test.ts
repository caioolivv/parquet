// SPDX-License-Identifier: GPL-3.0-or-later

// A stack's bar shrinks with its shown window as the shell minimizes it, and
// grows back with it: only a transition of ours leaves the bar at its own
// size (#213). Serial: it samples every paint.

import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";

import { type Session, withSession } from "./lib/session.js";
import { openInTurn } from "./lib/steps.js";

// Hooked to the stage's after-paint: the bar against the window's frame as its
// actor's transform draws it, in the window's scale.
const PROBE = `(() => {
  const w = global.display.focus_window;
  globalThis.__parquetMinimized = w;
  const sample = globalThis.__parquetBarSample = () => {
    const a = w.get_compositor_private();
    const bar = global.window_group.get_children()
      .filter(c => c.name === "parquet-stack-strip")
      .flatMap(h => h.get_children()).find(c => c.name === "parquet-stack-bar");
    if (!a.visible || !bar || !bar.is_mapped()) return null;
    const f = w.get_frame_rect(), b = w.get_buffer_rect();
    const ae = a.get_transformed_extents(), be = bar.get_transformed_extents();
    const sx = ae.get_width() / a.width, sy = ae.get_height() / a.height;
    return {
      sx,
      sy,
      dx: be.get_x() - (ae.get_x() + (f.x - b.x) * sx),
      dy: be.get_y() - (ae.get_y() + (f.y - b.y) * sy),
      dw: be.get_width() - f.width * sx,
      height: be.get_height(),
    };
  };
  globalThis.__parquetBarPaints = { rest: sample(), paints: [] };
  globalThis.__parquetBarPaintsId = global.stage.connect("after-paint", () => {
    const s = sample();
    if (s) __parquetBarPaints.paints.push(s);
  });
  return 0;
})()`;

const STOP = `(() => {
  global.stage.disconnect(__parquetBarPaintsId);
  return __parquetBarPaints;
})()`;

type Sample = { sx: number; sy: number; dx: number; dy: number; dw: number; height: number };

// The paints of `call` on the minimized window: each has the bar where the
// window's scale puts it.
async function assertScaledWith(s: Session, call: "minimize" | "unminimize", rest: Sample): Promise<void> {
  await s.eval(`globalThis.__parquetBarPaints.paints = []; __parquetMinimized.${call}(); 0`);
  await s.waitFor(
    () => s.eval<number>("__parquetBarPaints.paints.filter(p => p.sy < 0.9).length"),
    (n) => n > 0,
    { what: `the window to ${call}` },
  );
  await s.settled();
  await s.waitFor(
    () =>
      s.eval<boolean>(`(() => { const a = __parquetMinimized.get_compositor_private();
        return !a.get_transition("scale-y") && a.visible === !__parquetMinimized.minimized; })()`),
    (done) => done,
    { what: `the ${call} to end` },
  );
  const paints = await s.eval<Sample[]>("__parquetBarPaints.paints");
  const off = paints.filter(
    (p) =>
      Math.abs(p.dx) > 3 ||
      Math.abs(p.dw) > 3 ||
      Math.abs(p.dy - rest.dy * p.sy) > 3 ||
      Math.abs(p.height - rest.height * p.sy) > 3,
  );
  assert.ok(
    off.length === 0,
    `the bar is scaled with its window in ${call}: ${off.length} of ${paints.length} paints off: ` +
      JSON.stringify(off.slice(0, 4)),
  );
}

async function minimizes(t: TestContext, flags: string[]): Promise<void> {
  await withSession(t, {}, async (s) => {
    await s.setAnimations(true);
    const [w1, , w3] = (await openInTurn(s, 3, flags)).sort((a, b) => a.title.localeCompare(b.title));
    // w3 joins w2's stack. The lone w1, focused before it, takes the focus as
    // w3 minimizes, so the stack goes on showing w3.
    await s.focus(w3.title);
    await s.keys("Super_L", "Shift_L", "Alt_L", "k");
    await s.waitFor(
      () => s.stackThumbnails(),
      (tabs) => tabs.length === 2,
      { what: "two stack tabs" },
    );
    await s.focus(w1.title);
    await s.focus(w3.title);
    await s.settled();

    await s.eval(PROBE);
    const rest = await s.eval<Sample>("__parquetBarPaints.rest");
    await assertScaledWith(s, "minimize", rest);
    await assertScaledWith(s, "unminimize", rest);
    const last = await s.eval<Sample>("__parquetBarSample()");
    await s.eval(STOP);
    for (const key of ["dx", "dy", "dw", "height"] as const) {
      assert.ok(Math.abs(last[key] - rest[key]) <= 2, `${key} at rest: ${last[key]}, was ${rest[key]}`);
    }
  });
}

test("stack bar: scaled with its window through a minimize and back", async (t) => {
  await minimizes(t, []);
});

test("stack bar: scaled with a slow client's window through a minimize and back", async (t) => {
  await minimizes(t, ["--slow-commit", "70"]);
});
