// SPDX-License-Identifier: GPL-3.0-or-later

// A new window whose client redraws late is held hidden (its surface
// container at opacity 0) while the actor itself is opaque and shown. The
// focus border must not be drawn around its tile during that wait: it shows
// with the window (#197). It fails when the border follows only the actor's
// opacity. A window a float rule floats as it opens has the border too, and
// not before it is drawn (#234); it is never held, so there what fails without
// that fix is only the border being drawn at all. Serial: under load no paint
// may sample the hold.

import assert from "node:assert/strict";
import { test } from "node:test";

import { setMutterSetting } from "./lib/mutter-settings.js";
import { withSession } from "./lib/session.js";

// For each paint: the focused window's id, the ring's effective opacity
// (holder and ring multiply) and its surface container's opacity.
const PROBE = `(() => {
  globalThis.__parquetSlowProbe = [];
  globalThis.__parquetSlowProbeId = global.stage.connect("after-paint", () => {
    const holder = global.window_group.get_children().find(a => a.name === "parquet-focus-border");
    const w = global.display.focus_window;
    const a = w && w.get_compositor_private();
    if (!holder || !holder.visible || !a) return;
    __parquetSlowProbe.push({
      id: Number(w.get_id()),
      ring: (holder.opacity * holder.get_first_child().opacity) / 255,
      surface: a.get_first_child().opacity,
      actor: a.visible ? a.opacity : 0,
    });
  });
  return 0;
})()`;

const STOP = `(() => {
  global.stage.disconnect(__parquetSlowProbeId);
  return __parquetSlowProbe;
})()`;

type Sample = { id: number; ring: number; surface: number; actor: number };

test("focus border: not drawn around a slow window before the window is", async (t) => {
  await withSession(t, {}, async (s) => {
    // The first window of an app is not pre-sized, so it is held until
    // its client redraws at the tile.
    await s.eval(PROBE);
    s.spawn("1", "0", "1", "--slow-commit", "250");
    const [added] = await s.waitForWindows(1);
    await s.settled();
    const samples = await s.eval<Sample[]>(STOP);

    const held = samples.filter((p) => p.id === added.id && p.surface === 0);
    assert.ok(held.length > 0, `paints with the new window held were sampled (${samples.length} in all)`);
    assert.deepEqual(
      held.filter((p) => p.ring > 0),
      [],
      "no border while the window is held",
    );
    assert.ok(
      samples.some((p) => p.id === added.id && p.surface === 255 && p.ring === 255),
      "the border is drawn once the window is",
    );
  });
});

for (const size of [[], ["--size", "1800x1000"]]) {
  const what = size.length ? "resized as it floats" : "at its own size";
  test(`focus border: comes with a slow window floated as it opens, ${what}`, async (t) => {
    await withSession(t, {}, async (s) => {
      await s.setAnimations(true);
      await s.setSetting("float-list-wm-classes", "as", ["org.example.SlowFloat"]);
      // So that the large one opens maximized, as for a user who turns it on.
      await setMutterSetting(s, "auto-maximize", true);
      await s.eval(PROBE);
      s.spawn("1", "0", "1", "--app-id", "org.example.SlowFloat", "--slow-commit", "250", ...size);
      const [added] = await s.waitForWindows(1);
      await s.settled();
      const samples = (await s.eval<Sample[]>(STOP)).filter((p) => p.id === added.id);

      assert.deepEqual(
        samples.filter((p) => (p.surface === 0 || p.actor === 0) && p.ring > 0),
        [],
        "no border while the window is not drawn",
      );
      assert.ok(
        samples.some((p) => p.surface === 255 && p.actor === 255 && p.ring === 255),
        `the border is drawn once the window is (${samples.length} paints sampled)`,
      );
    });
  });
}

test("focus border: comes with a slow child window, and follows its late resize", async (t) => {
  await withSession(t, {}, async (s) => {
    await s.setAnimations(true);
    await s.eval(PROBE);
    s.spawn("--dialog", "nonmodal", "--maximize-at", "0", "--dialog-at", "1000", "--slow-commit", "250");
    const [child] = await s.waitForWindows(1, "test-dialog child");
    await s.settled();
    const ringOnChild = (): Promise<boolean> =>
      s.eval<boolean>(`(() => {
        const holder = global.window_group.get_children().find(a => a.name === "parquet-focus-border");
        const w = global.display.focus_window;
        if (!holder?.visible || Number(w?.get_id()) !== ${child.id}) return false;
        const ring = holder.get_first_child().get_transformed_extents();
        const f = w.get_frame_rect();
        return ring.get_x() === f.x - 3 && ring.get_width() === f.width + 6 &&
          ring.get_y() === f.y - 3 && ring.get_height() === f.height + 6;
      })()`);
    await s.waitFor(ringOnChild, (on) => on, { what: "the border around the child" });
    const samples = (await s.eval<Sample[]>(STOP)).filter((p) => p.id === child.id);
    const opening = samples.filter((p) => p.actor < 255);
    assert.ok(opening.length > 0, `paints of the child opening were sampled (${samples.length} in all)`);
    assert.deepEqual(
      opening.filter((p) => p.ring > p.actor + 1),
      [],
      "the border is drawn no more than the opening child is",
    );

    await s.eval("global.display.focus_window.move_resize_frame(true, 100, 100, 700, 500); 0");
    await s.waitFor(
      async () => (await s.window(child.title)).frame,
      (f) => f.width === 700 && f.height === 500,
      { what: "the child's late commit" },
    );
    await s.waitFor(ringOnChild, (on) => on, { what: "the border around the resized child" });
  });
});
