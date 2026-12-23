// SPDX-License-Identifier: GPL-3.0-or-later

// A window released by a never-tile rule leaves the layout as if it had been
// floated by hand (#180): centered at its own size, animated on the way, and
// on top, though it may not have the focus.

import assert from "node:assert/strict";
import { test } from "node:test";

import { centered, NATURAL, rect } from "./lib/assert.js";
import { checkInvariants } from "./lib/invariants.js";
import { assertRestInvariant, release, setRules } from "./lib/never-tile-float.js";
import { type WindowState, withSession } from "./lib/session.js";
import { openInTurn } from "./lib/steps.js";
import { widthsDrawn } from "./lib/trace.js";

test("never tile: a maximized window is un-maximized, as when floated", async (t) => {
  await withSession(t, {}, async (s) => {
    await s.setAnimations(true);
    const ws = await openInTurn(s, 2);
    const w = ws.find((x) => x.title.includes("w2"))!;
    await s.eval(`global.get_window_actors().map(a => a.meta_window)
      .find(w => Number(w.get_id()) === ${w.id}).maximize(); 0`);
    await s.waitFor(
      () => s.window(w.title),
      (x) => x.maximized,
      { what: "it maximized" },
    );
    await s.settled();
    const [{ workArea }] = await s.monitors();
    await release(s, w);
    const now = await s.waitFor(
      () => s.window(w.title),
      (x) => !x.maximized && x.frame.width === NATURAL.width,
      { what: "it un-maximized at its own size" },
    );
    assert.equal(rect(now.frame), rect(centered(NATURAL, workArea)));
    await assertRestInvariant(s, w);
  });
});

test("never tile: a full-screen window and a floating one stay where they are", async (t) => {
  await withSession(t, {}, async (s) => {
    const ws = (await openInTurn(s, 3)).sort((a, b) => a.title.localeCompare(b.title));
    await s.focus(ws[1].title);
    await s.keys("Super_L", "BackSpace");
    await s.waitFor(
      () => s.snapshot(),
      (sn) => sn.floating.some((f) => f.id === ws[1].id),
      { what: "w2 to float" },
    );
    await s.settled();
    await s.eval(`const find = id => global.get_window_actors().map(a => a.meta_window)
        .find(w => Number(w.get_id()) === id);
      find(${ws[1].id}).move_frame(true, 40, 60);
      find(${ws[2].id}).make_fullscreen(); 0`);
    const [{ workArea }] = await s.monitors();
    await s.waitFor(
      () => s.window(ws[2].title),
      (w) => w.frame.width === workArea.width && w.frame.height > workArea.height,
      { what: "w3 full screen" },
    );
    const before = await s.settled();

    await setRules(s, ws[1].title, ws[2].title);
    await s.waitFor(
      () => s.snapshot(),
      (sn) => sn.tiles.length === 1 && sn.floating.length === 0,
      { what: "both released" },
    );
    const after = await s.settled();
    for (const { id, title } of [ws[1], ws[2]]) {
      const frameIn = (list: WindowState[]): string => rect(list.find((w) => w.id === id)!.frame);
      assert.equal(frameIn(after), frameIn(before), `${title} stays`);
    }
  });
});

// Its clone would be drawn over the workspace the user is on.
for (const { where, hide } of [
  { where: "on another workspace", hide: "w.change_workspace_by_index(1, true)" },
  { where: "minimized", hide: "w.minimize()" },
  { where: "maximized on another workspace", hide: "w.maximize(); w.change_workspace_by_index(1, true)" },
]) {
  test(`never tile: a window ${where} is released without being drawn`, async (t) => {
    await withSession(t, {}, async (s) => {
      await s.setAnimations(true);
      const [other, w] = (await openInTurn(s, 2)).sort((a, b) => a.title.localeCompare(b.title));
      await s.eval(`(() => {
        const w = global.get_window_actors().map(a => a.meta_window).find(w => Number(w.get_id()) === ${w.id});
        ${hide};
        return 0;
      })()`);
      await s.focus(other.title);
      await s.waitFor(
        () => s.window(w.title),
        (x) => !x.actor?.visible,
        { what: "it hidden" },
      );
      await s.settled();
      const [{ workArea }] = await s.monitors();

      await s.traceStart();
      const mark = s.logMark();
      await s.eval(`globalThis.__releasePaints = 0;
        globalThis.__releasePaintId = global.stage.connect("after-paint", () => __releasePaints++); 0`);
      await setRules(s, w.title);
      await s.waitFor(
        () => s.window(w.title),
        (x) => rect(x.frame) === rect(centered(NATURAL, workArea)),
        { what: "it centered at its own size" },
      );
      await s.settled();
      // A hidden release need not invalidate the viewport.
      await s.eval("global.stage.queue_redraw(); 0");
      await s.waitFor(
        () => s.eval<number>("__releasePaints"),
        (n) => n > 0,
        { what: "a paint during release" },
      );
      await s.eval("global.stage.disconnect(__releasePaintId); 0");
      assert.deepEqual(widthsDrawn(await s.traceStop(), w.id), [], "never drawn");
      assert.ok(
        s.logSince(mark).some((l) => l.includes(`place ${w.title} (monitor`)),
        "the hidden window was placed",
      );
      await assertRestInvariant(s, w);
    });
  });
}

test("never tile: a window closed while it floats away leaves nothing behind", async (t) => {
  await withSession(t, {}, async (s) => {
    await s.setAnimations(true);
    const ws = await openInTurn(s, 2, ["--slow-commit", "90"]);
    const w = ws.find((x) => x.title.includes("w2"))!;
    await setRules(s, w.title);
    await s.waitFor(
      () =>
        s.eval<boolean>(`global.window_group.get_children().some(a => a.name === "parquet-clone:${w.id}")`),
      (v) => v,
      { what: "the released window to be in flight" },
    );
    await s.closeWindow(w.id);
    const [left] = await s.settled();
    const [{ workArea }] = await s.monitors();
    assert.equal(left.frame.width, workArea.width - 16, "the other window takes the monitor");
    assert.deepEqual(await checkInvariants(s), []);
  });
});
