// SPDX-License-Identifier: GPL-3.0-or-later

// The focus border follows the focused window through promotion, a tab
// switch and a close handoff. With no eligible window it is hidden. (#218)

import assert from "node:assert/strict";
import { test } from "node:test";

import { CLOSE_PROBE, CLOSE_STOP, type CloseSample } from "./lib/focus-border-motion.js";
import { withSession } from "./lib/session.js";
import { closeAndSettle, openInTurn } from "./lib/steps.js";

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

// Tab keys show and place the next member before focusing it. If its client
// has not committed the hidden resize yet, that placement holds its actor.
test("focus border: tab keys during a slow resize", async (t) => {
  await withSession(t, {}, async (s) => {
    await s.setAnimations(true);
    const [, w2, w3] = (await openInTurn(s, 3, ["--slow-commit", "250"])).sort((a, b) =>
      a.title.localeCompare(b.title),
    );
    await s.focus(w3.title);
    await s.keys("Super_L", "Shift_L", "Alt_L", "k");
    await s.waitFor(
      () => s.stackThumbnails(),
      (tabs) => tabs.length === 2,
      { what: "two stack tabs" },
    );
    await s.settled();
    await s.eval(CLOSE_PROBE);
    await s.keys("Super_L", "Control_L", "h");
    await s.keys("Super_L", "bracketright");
    await s.waitFor(
      () => s.focusedId(),
      (id) => id === w2.id,
      { what: "the hidden member focused" },
    );
    await s.settled();
    const samples = await s.eval<CloseSample[]>(CLOSE_STOP);
    const selected = samples.filter((p) => p.focus === w2.id);
    assert.ok(selected.length > 0, "tab handoff sampled");
    assert.ok(
      selected.some((p) => p.held),
      "the selected member's resize hold was sampled",
    );
    assert.deepEqual(
      selected.filter((p) => !p.mapped || p.opacity === 0),
      [],
      "no missing border",
    );
  });
});

// A handoff is only for a successor that gets a border.
test("focus border: goes away on an empty workspace and when the last window closes", async (t) => {
  await withSession(t, {}, async (s) => {
    await s.setAnimations(true);
    const [window] = await openInTurn(s, 1);
    await s.eval(CLOSE_PROBE);
    await s.eval("global.workspace_manager.get_workspace_by_index(1).activate(global.get_current_time()); 0");
    await s.waitFor(
      () => s.eval<CloseSample[]>("__closePaints"),
      (samples) => samples.some((p) => p.focus === null),
      { what: "an empty workspace painted" },
    );
    const empty = await s.eval<CloseSample[]>(CLOSE_STOP);
    assert.deepEqual(
      empty.filter((p) => p.focus === null && p.mapped),
      [],
      "no ring on the empty workspace",
    );

    await s.eval("global.workspace_manager.get_workspace_by_index(0).activate(global.get_current_time()); 0");
    await s.waitFor(
      () => s.snapshot(),
      (snap) => snap.focusBorder?.windowId === window.id && snap.focusBorder.mapped,
      { what: "border back on the only window" },
    );
    await s.settled();
    await s.eval(CLOSE_PROBE);
    await closeAndSettle(s, window.id);
    const closed = await s.eval<CloseSample[]>(CLOSE_STOP);
    assert.ok(
      closed.some((p) => p.focus === null),
      "paints with no focus sampled",
    );
    assert.deepEqual(
      closed.filter((p) => p.focus === null && p.mapped),
      [],
      "no ring with the last window closed",
    );
  });
});

// The close can also leave a focused window that gets no border.
for (const kind of ["unmanaged", "maximized"]) {
  test(`focus border: goes away when the close focuses the ${kind} window`, async (t) => {
    await withSession(t, {}, async (s) => {
      await s.setAnimations(true);
      // The built-in list is left alone, so its window is never managed.
      s.spawn("1", "0", "1", ...(kind === "unmanaged" ? ["--app-id", "xdg-desktop-portal"] : []));
      await s.waitForWindows(1);
      await s.settled();
      s.spawn("1", "0", "1", "--first-index", "2");
      await s.waitForWindows(2);
      const [next, closing] = (await s.settled()).sort((a, b) => a.title.localeCompare(b.title));
      if (kind === "maximized") {
        // A floated window stays maximized even as focus moves away.
        await s.focus(next.title);
        await s.keys("Super_L", "BackSpace");
        await s.waitFor(
          () => s.snapshot(),
          (snap) => snap.floating.some((f) => f.id === next.id),
          { what: "the successor floated" },
        );
        await s.eval("global.display.focus_window.maximize(); 0");
        await s.waitFor(
          () => s.window(next.title),
          (w) => w.maximized,
          { what: "the successor maximized" },
        );
      }
      await s.focus(closing.title);
      await s.settled();
      assert.equal((await s.snapshot()).focusBorder?.windowId, closing.id);
      await s.eval(CLOSE_PROBE);
      await closeAndSettle(s, closing.id);
      const samples = await s.eval<CloseSample[]>(CLOSE_STOP);
      assert.equal(await s.focusedId(), next.id);
      assert.ok(
        samples.some((p) => p.focus === next.id),
        "successor painted",
      );
      assert.deepEqual(
        samples.filter((p) => p.focus === next.id && p.mapped),
        [],
        "no ring on the successor",
      );
      if (kind === "maximized") assert.ok((await s.window(next.title)).maximized);
    });
  });
}
