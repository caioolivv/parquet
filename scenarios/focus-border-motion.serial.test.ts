// SPDX-License-Identifier: GPL-3.0-or-later

// The focused window's border is drawn where its window is at every paint,
// through the animations of a swap, a resize and a newly opened window (#82),
// not waiting at the tile while the window is still on its way there. It
// fades in with a new window, then stays opaque while a resize holds the
// window behind its snapshot. Serial: it samples every paint. The motion
// test's parent commit predates the border; without the translation and
// scale bindings it fails on the swap, and with the opacity binding kept
// past the fade it fails on the late resize. The close handoffs have a
// border on their parent commits and fail when it disappears (#218).

import assert from "node:assert/strict";
import { test } from "node:test";

import { toggle, waitForMode } from "./lib/focus.js";
import { withSession } from "./lib/session.js";
import { closeAndSettle, openInTurn } from "./lib/steps.js";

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

// Unlike the motion probe, sample even when the ring or the focused actor
// is hidden, since that is the close handoff defect.
const CLOSE_PROBE = `(() => {
  globalThis.__closePaints = [];
  globalThis.__closePaintId = global.stage.connect("after-paint", () => {
    const holder = global.window_group.get_children().find(a => a.name === "parquet-focus-border");
    const ring = holder.get_first_child(), re = ring.get_transformed_extents();
    const w = global.display.focus_window;
    const a = w?.get_compositor_private();
    const rect = [re.get_x(), re.get_y(), re.get_width(), re.get_height()];
    let error = null;
    if (a && a.width > 0 && a.height > 0) {
      const ae = a.get_transformed_extents(), f = w.get_frame_rect(), b = w.get_buffer_rect();
      const sx = ae.get_width() / a.width, sy = ae.get_height() / a.height;
      const expected = [
        ae.get_x() + (f.x - b.x - 3) * sx, ae.get_y() + (f.y - b.y - 3) * sy,
        (f.width + 6) * sx, (f.height + 6) * sy,
      ];
      error = Math.max(...rect.map((v, i) => Math.abs(v - expected[i])));
    }
    __closePaints.push({
      focus: w ? Number(w.get_id()) : null,
      mapped: ring.is_mapped(),
      opacity: ring.get_paint_opacity(),
      rect,
      error,
      held: !!a?.visible && a.opacity === 0 &&
        global.window_group.get_children().some(c => c.name === "parquet-clone:" + w.get_id()),
    });
  });
  return 0;
})()`;

const CLOSE_STOP = "global.stage.disconnect(__closePaintId); __closePaints";

type CloseSample = {
  focus: number | null;
  mapped: boolean;
  opacity: number;
  rect: number[];
  error: number | null;
  held: boolean;
};

// A close must hand off the ring without a missing first paint (#218).
for (const mode of ["tiled", "stacked", "two-member stack", "floating", "focus mode"]) {
  for (const flags of [[], ["--slow-commit", "250"]]) {
    test(`focus border: close handoff in ${mode}${flags.length ? " with slow clients" : ""}`, async (t) => {
      await withSession(t, {}, async (s) => {
        await s.setAnimations(true);
        const count = mode === "two-member stack" ? 2 : 3;
        const [w1, w2, w3] = (await openInTurn(s, count, flags)).sort((a, b) =>
          a.title.localeCompare(b.title),
        );
        let closing = count === 2 ? w2 : w3;
        await s.focus(closing.title);
        if (mode === "two-member stack") {
          await s.keys("Super_L", "Shift_L", "Alt_L", "h");
          await s.waitFor(
            () => s.stackThumbnails(),
            (tabs) => tabs.length === 2 && tabs.every((tab) => tab.visible),
            { what: "two visible stack tabs" },
          );
        } else if (mode === "stacked") {
          await s.keys("Super_L", "Shift_L", "Alt_L", "k");
          await s.waitFor(
            () => s.stackThumbnails(),
            (tabs) => tabs.length === 2,
            { what: "two stacked windows" },
          );
          await s.settled();
          await s.focus(w1.title);
          await s.keys("Super_L", "Shift_L", "Alt_L", "l");
          await s.waitFor(
            () => s.stackThumbnails(),
            (tabs) => tabs.length === 3 && tabs.every((tab) => tab.visible),
            { what: "three visible stack tabs" },
          );
          closing = w1;
        } else if (mode === "floating") {
          await s.keys("Super_L", "BackSpace");
          await s.waitFor(
            () => s.snapshot(),
            (snap) => snap.floating.some((f) => f.id === closing.id),
            { what: "the focused window floated" },
          );
        } else if (mode === "focus mode") {
          await toggle(s);
          await waitForMode(s, true);
        }
        const stacked = await s.settled();
        assert.equal(await s.focusedId(), closing.id);

        const before = (await s.snapshot()).focusBorder;
        assert.equal(before?.windowId, closing.id, "border before closing");
        assert.ok(before?.mapped, "border shown before closing");

        await s.eval(CLOSE_PROBE);
        const remaining = await closeAndSettle(s, closing.id);
        const samples = await s.eval<CloseSample[]>(CLOSE_STOP);
        assert.equal(remaining.length, count - 1);
        const focused = remaining.find((w) => w.id === (samples.at(-1)?.focus ?? null));
        assert.ok(
          focused?.actor?.visible && focused.id === (await s.focusedId()),
          "successor shown and focused",
        );
        if (mode === "two-member stack") {
          const previous = stacked.find((w) => w.id === focused.id)!;
          assert.equal(previous.actor?.visible, false, "successor was hidden in the stack");
          assert.ok(focused.frame.height > previous.frame.height, "survivor grew into the tab bar's space");
        }
        assert.ok(
          samples.some((p) => p.focus === focused.id && p.mapped && p.opacity === 255),
          "handoff sampled",
        );
        assert.deepEqual(
          samples.filter((p) => !p.mapped),
          [],
          "no unmapped border during the close",
        );
        // A promotion can hold the newly shown actor behind a snapshot
        // away from its frame. The ring waits with the actor (HOLD_PROBE).
        assert.deepEqual(
          samples.filter((p) => p.opacity === 0 && !(mode === "focus mode" && p.held)),
          [],
          "no missing border on a drawn window",
        );
        assert.deepEqual(
          samples.filter((p) => p.mapped && p.opacity > 0 && (p.error === null || p.error > 0.5)),
          [],
          "the ring stays on the focused window's frame",
        );
        const after = (await s.snapshot()).focusBorder;
        assert.equal(after?.windowId, focused.id, "border on successor after close animation");
        assert.ok(after?.mapped);
        const { x, y, width, height } = focused.frame;
        assert.deepEqual(after.rect, { x: x - 3, y: y - 3, width: width + 6, height: height + 6 });
      });
    });
  }
}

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
      const [next, closing] = (await openInTurn(s, 2)).sort((a, b) => a.title.localeCompare(b.title));
      if (kind === "unmanaged") {
        await s.setSetting("blacklist-wm-classes", "as", [`:${next.title}`]);
        await s.waitFor(
          () => s.snapshot(),
          (snap) => snap.tiles.length === 1,
          { what: "the successor released from tiling" },
        );
      } else {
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
