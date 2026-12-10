// SPDX-License-Identifier: GPL-3.0-or-later

// PR-57b: focus mode's interaction rules, which replace PR-57a's safe
// defaults (where a new window, a move, a monitor change or a lock simply
// ended the mode).
//
// Each scenario but one (the centred window maximizing, which PR-57a already
// allowed) fails on PR-57a (98d4497) on its outcome: there the mode is off,
// or the window is not where the rule puts it.

import assert from "node:assert/strict";
import { test } from "node:test";

import { rect } from "./lib/assert.js";
import type { Snapshot } from "../src/DebugSnapshot.js";
import { assertFocusMode, centre, toggle, waitForCentred, waitForMode } from "./lib/focus.js";
import { checkInvariants } from "./lib/invariants.js";
import { type Session, withSession } from "./lib/session.js";
import { parseTrace } from "./lib/trace.js";

function inside(a: { x: number; y: number; width: number; height: number }, b: typeof a, tol = 2): boolean {
  return a.x >= b.x - tol && a.y >= b.y - tol &&
    a.x + a.width <= b.x + b.width + tol && a.y + a.height <= b.y + b.height + tol;
}

// A new window becomes the centred one, drawn there from its first visible
// frame (no flash at a square or at its own size), and the one it replaces
// takes the first slot of the strip.
test("PR-57b: a new window opens centred, and the old centred window takes the first slot", async (t) => {
  await withSession(t, {}, async (s) => {
    s.spawn("3", "100", "1");
    const ws = await s.waitForWindows(3);
    await s.settled();
    const first = ws.find((w) => w.title.endsWith("w1"))!;
    await s.focus(first.title);
    await toggle(s);
    await waitForMode(s, true);
    await assertFocusMode(s, first.id);

    await s.traceStart();
    s.spawn("1", "0", "1");
    const now = await s.waitForWindows(4);
    const added = now.find((w) => !ws.some((x) => x.id === w.id))!;
    await waitForCentred(s, added.id);
    await assertFocusMode(s, added.id);
    const lines = await s.traceStop();

    const mode = (await s.snapshot()).focusMode![0];
    assert.equal(mode.thumbnails[0].id, first.id, "the old centred window takes the first slot");
    assert.equal(await s.focusedId(), added.id, "the new window has focus");

    // From its first visible frame, the new window is only ever drawn inside
    // where it rests: the centred frame.
    const mine = parseTrace(lines).filter((e) => e.id === added.id);
    const actor = mine.filter((e) => e.layer === "actor");
    assert.ok(actor.length > 0, "no trace lines for the new window");
    const rest = actor[actor.length - 1].drawn;
    const outside = mine
      .filter((e) => e.opacity > 0 && !inside(e.drawn, rest))
      .map((e) => `${e.ms}ms #${e.paint}: ${e.layer} ${rect(e.drawn)} op=${e.opacity}`);
    assert.deepEqual(outside, [], `the new window drawn outside ${rect(rest)}`);
  });
});

// Runs `method` on the MetaWindow with this id, in the shell.
async function onWindow(s: Session, id: number, method: string): Promise<void> {
  await s.eval(`global.get_window_actors().map(a => a.meta_window)
    .find(w => Number(w.get_id()) === ${id}).${method}; 0`);
}

// A window moved into a monitor in focus mode by something other than our
// layout (here the window itself, through move_frame; GNOME's move-to-monitor
// takes the same path, but refuses a window taller than the target's work
// area, as these are): with focus it is centred (the user is looking at it),
// without it joins the strip. The mode stays on.
test("PR-57b: a window moved in is centred if focused, and a thumbnail if not", async (t) => {
  await withSession(t, { monitors: 2 }, async (s) => {
    s.spawn("5", "100", "1");
    const ws = await s.waitForWindows(5);
    await s.settled();
    const [a, b, c, d, e] = ws.sort((x, y) => x.id - y.id);
    for (const w of [d, e]) {
      await onWindow(s, w.id, "move_to_monitor(1)");
      await s.waitFor(() => s.window(w.title), (x) => x.monitor === 1, { what: `${w.title} on monitor 1` });
    }
    await s.settled();
    await s.focus(a.title);
    await toggle(s);
    await waitForMode(s, true);
    await assertFocusMode(s, a.id);

    // Unfocused: d joins as the last thumbnail, and a stays centred.
    await onWindow(s, d.id, "move_frame(true, 300, 300)");
    await s.waitFor(() => s.snapshot(), (sn) => sn.focusMode?.[0]?.thumbnails.some((x) => x.id === d.id) ?? false, {
      what: `${d.title} to join the strip`,
    });
    let mode = (await assertFocusModeSnap(s, a.id)).focusMode![0];
    assert.equal(mode.thumbnails[mode.thumbnails.length - 1].id, d.id, "an unfocused window joins at the end");

    // Focused: e is centred, and a takes the first slot.
    await s.focus(e.title);
    await onWindow(s, e.id, "move_frame(true, 300, 300)");
    await waitForCentred(s, e.id);
    mode = (await assertFocusModeSnap(s, e.id)).focusMode![0];
    assert.equal(mode.thumbnails[0].id, a.id, "the old centred window takes the first slot");
    assert.deepEqual(mode.thumbnails.map((x) => x.id).sort(), [a.id, b.id, c.id, d.id].sort(), "all four in the strip");
  });
});

// A thumbnail's window sent to another workspace leaves the strip, and is
// shown there; the mode stays on with the rest.
test("PR-57b: a thumbnail moved to another workspace leaves the strip and is shown there", async (t) => {
  await withSession(t, {}, async (s) => {
    s.spawn("3", "100", "1");
    const ws = await s.waitForWindows(3);
    await s.settled();
    const [a, b, c] = ws.sort((x, y) => x.id - y.id);
    await s.focus(a.title);
    await toggle(s);
    await waitForMode(s, true);
    await assertFocusMode(s, a.id);

    await onWindow(s, c.id, "change_workspace_by_index(1, false)");
    await s.waitFor(() => s.snapshot(), (sn) => {
      const m = sn.focusMode?.[0];
      return m !== undefined && m.thumbnails.length === 1 && m.thumbnails[0].id === b.id;
    }, { what: `${c.title} to leave the strip` });
    await assertFocusMode(s, a.id);

    await s.eval(`global.workspace_manager.get_workspace_by_index(1).activate(global.get_current_time()); 0`);
    const there = await s.waitFor(() => s.window(c.title), (w) => w.actor?.visible === true && w.actor.opacity === 255, {
      what: `${c.title} shown on workspace 2`,
    });
    assert.equal(there.workspace, 1, "on workspace 2");
    assert.deepEqual(await checkInvariants(s), [], "tiled on workspace 2");
  });
});

// The centred window sent to another workspace, with the view following it:
// the state it left, no longer laid out, gets a new centred window at once
// rather than keeping the one that left (review of PR-57b), and shows it on
// the way back.
test("PR-57b: the centred window sent to another workspace is replaced in the state it left", async (t) => {
  await withSession(t, {}, async (s) => {
    s.spawn("3", "100", "1");
    const ws = await s.waitForWindows(3);
    await s.settled();
    const [a, b, c] = ws.sort((x, y) => x.id - y.id);
    await s.focus(a.title);
    await toggle(s);
    await waitForMode(s, true);
    await assertFocusMode(s, a.id);

    // In one turn, as Super+Shift+PageDown does: no relayout of workspace 1
    // between the move and the switch.
    await s.eval(`const w = global.get_window_actors().map(a => a.meta_window)
      .find(w => Number(w.get_id()) === ${a.id});
      w.change_workspace_by_index(1, false);
      global.workspace_manager.get_workspace_by_index(1).activate_with_focus(w, global.get_current_time()); 0`);
    await s.waitFor(() => s.window(a.title), (w) => w.workspace === 1 && w.actor?.visible === true, {
      what: `${a.title} on workspace 2`,
    });
    await s.settled();
    const left = (await s.snapshot()).focusMode?.find((m) => m.workspace === 0);
    assert.ok(left, "the mode stays on on workspace 1");
    assert.ok([b.id, c.id].includes(left.centred.id), `a window still there is centred, not ${left.centred.id}`);
    assert.ok(!left.thumbnails.some((x) => x.id === a.id), "the window that left is not a thumbnail");

    await s.eval(`global.workspace_manager.get_workspace_by_index(0).activate(global.get_current_time()); 0`);
    await s.waitFor(() => s.window(b.title), (w) => w.workspace === 0, { what: "back on workspace 1" });
    await assertFocusMode(s, left.centred.id);
  });
});

// assertFocusMode, then the snapshot it checked.
async function assertFocusModeSnap(s: Session, centredId: number): Promise<Snapshot> {
  await assertFocusMode(s, centredId);
  return s.snapshot();
}

async function maximize(s: Session, id: number, title: string): Promise<void> {
  await onWindow(s, id, "maximize()");
  await s.waitFor(() => s.window(title), (w) => w.maximized, { what: `${title} to be maximized` });
}

// The toggle on a maximized window un-maximizes it into the centred frame
// (PR-57a refused it).
test("PR-57b: focus mode on a maximized window un-maximizes it into the centred frame", async (t) => {
  await withSession(t, {}, async (s) => {
    s.spawn("3", "100", "1");
    const ws = await s.waitForWindows(3);
    await s.settled();
    await s.focus(ws[0].title);
    await maximize(s, ws[0].id, ws[0].title);
    await s.settled();

    await toggle(s);
    await waitForMode(s, true);
    await s.waitFor(() => s.window(ws[0].title), (w) => !w.maximized, { what: "the window to un-maximize" });
    await assertFocusMode(s, ws[0].id);
  });
});

// The centred window may maximize as usual: it covers the monitor, the mode
// stays on, and un-maximizing puts it back on the centred frame. PR-57a
// already allowed this, so unlike the others this one passes there too: it
// guards the rule, it does not reproduce a bug.
test("PR-57b: the centred window maximizes and un-maximizes with the mode on", async (t) => {
  await withSession(t, {}, async (s) => {
    s.spawn("3", "100", "1");
    const ws = await s.waitForWindows(3);
    await s.settled();
    await s.focus(ws[0].title);
    await toggle(s);
    await waitForMode(s, true);
    const centred = (await assertFocusMode(s, ws[0].id)).find((w) => w.id === ws[0].id)!.frame;

    await maximize(s, ws[0].id, ws[0].title);
    await s.settled();
    const mode = (await s.snapshot()).focusMode?.[0];
    assert.equal(mode?.centred.id, ws[0].id, "still on, with the same window centred");
    assert.equal((await s.thumbnails()).length, 2, "the thumbnails are still there");

    await onWindow(s, ws[0].id, "unmaximize()");
    await s.waitFor(() => s.window(ws[0].title), (w) => !w.maximized, { what: "the window to un-maximize" });
    await assertFocusMode(s, ws[0].id);
    assert.deepEqual((await s.window(ws[0].title)).frame, centred, "back on the centred frame");
  });
});

// A thumbnail whose window maximizes (its app, or anything else asking) is
// promoted and stays maximized, with focus.
test("PR-57b: a thumbnail that maximizes is promoted and stays maximized", async (t) => {
  await withSession(t, {}, async (s) => {
    s.spawn("3", "100", "1");
    const ws = await s.waitForWindows(3);
    await s.settled();
    await s.focus(ws[0].title);
    await toggle(s);
    await waitForMode(s, true);
    await assertFocusMode(s, ws[0].id);

    const thumb = ws[1];
    await maximize(s, thumb.id, thumb.title);
    await waitForCentred(s, thumb.id);
    await s.settled();
    const now = await s.window(thumb.title);
    assert.ok(now.maximized, "still maximized");
    assert.ok(now.actor?.visible, "shown");
    assert.equal(await s.focusedId(), thumb.id, "it has focus");
    const mode = (await s.snapshot()).focusMode![0];
    assert.ok(mode.thumbnails.some((x) => x.id === ws[0].id), "the old centred window is a thumbnail");
  });
});

// The same for full screen: the thumbnail's window comes to the centre and
// stays full screen, covering the monitor, rather than being pulled back to
// the centred frame. Leaving full screen puts it on the centred frame, not
// back at the hidden square it went full screen from (review of PR-57b).
test("PR-57b: a thumbnail that goes full screen is promoted and stays full screen", async (t) => {
  await withSession(t, {}, async (s) => {
    s.spawn("3", "100", "1");
    const ws = await s.waitForWindows(3);
    await s.settled();
    await s.focus(ws[0].title);
    await toggle(s);
    await waitForMode(s, true);
    const centredFrame = (await assertFocusMode(s, ws[0].id)).find((w) => w.id === ws[0].id)!.frame;

    const thumb = ws[1];
    const fullscreen = (): Promise<boolean> => s.eval(`global.get_window_actors().map(a => a.meta_window)
      .find(w => Number(w.get_id()) === ${thumb.id}).is_fullscreen()`);
    await onWindow(s, thumb.id, "make_fullscreen()");
    await s.waitFor(fullscreen, (x) => x, { what: `${thumb.title} to be full screen` });
    await waitForCentred(s, thumb.id);
    await s.settled();
    assert.ok(await fullscreen(), "still full screen");
    const now = await s.window(thumb.title);
    const mon = (await s.monitors())[0];
    assert.deepEqual(now.frame, mon.geometry, "covers the monitor");
    assert.ok(now.actor?.visible, "shown");
    assert.equal(await s.focusedId(), thumb.id, "it has focus");

    await onWindow(s, thumb.id, "unmake_fullscreen()");
    await s.waitFor(fullscreen, (x) => !x, { what: `${thumb.title} to leave full screen` });
    await s.settled();
    assert.deepEqual((await s.window(thumb.title)).frame, centredFrame, "back on the centred frame");
    await assertFocusMode(s, thumb.id);
  });
});

// The workspace-switch slide draws windows from clones of their actors; the
// thumbnails, which are not window actors, were missing from it until it
// ended. Now each one is cloned into its workspace's layer, where the
// thumbnail is drawn (relative to the monitor), below the centred window.
test("PR-57b: thumbnails are drawn in the workspace-switch slide", async (t) => {
  await withSession(t, {}, async (s) => {
    s.spawn("3", "100", "1");
    const ws = await s.waitForWindows(3);
    await s.settled();
    await s.focus(ws[0].title);
    await toggle(s);
    await waitForMode(s, true);
    await assertFocusMode(s, ws[0].id);
    const thumbs = await s.thumbnails();

    // The shell builds the slide synchronously as the workspace is activated,
    // so it is read in the same turn.
    const slide = await s.eval<Array<{ name: string; x: number; y: number; belowCentred: boolean }> | null>(`
      global.workspace_manager.get_workspace_by_index(1).activate(global.get_current_time());
      const group = Main.uiGroup.get_children().find(c => c.has_style_class_name?.("workspace-animation"));
      if (!group) null; else {
        const layer = group._workspaceGroups.find(g => g.workspace?.index() === 0);
        const kids = layer.get_children();
        const centred = kids.findIndex(c => c.source?.meta_window && Number(c.source.meta_window.get_id()) === ${ws[0].id});
        kids.filter(c => (c.source?.name ?? "").startsWith("gnome-tiling-thumb:"))
          .map(c => ({ name: c.source.name, x: Math.round(c.x), y: Math.round(c.y),
            belowCentred: centred >= 0 && kids.indexOf(c) < centred }));
      }`);
    assert.ok(slide, "the slide ran (animations on)");
    const [mon] = await s.monitors();
    assert.deepEqual(
      slide.map((c) => c.name).sort(),
      thumbs.map((x) => `gnome-tiling-thumb:${x.id}`).sort(),
      "every thumbnail is in the slide",
    );
    for (const c of slide) {
      const thumb = thumbs.find((x) => `gnome-tiling-thumb:${x.id}` === c.name)!;
      assert.ok(Math.abs(c.x - (thumb.rect.x - mon.geometry.x)) <= 1 &&
        Math.abs(c.y - (thumb.rect.y - mon.geometry.y)) <= 1, `${c.name} drawn where its thumbnail is`);
      assert.ok(c.belowCentred, `${c.name} below the centred window`);
    }

    await s.eval(`global.workspace_manager.get_workspace_by_index(0).activate(global.get_current_time()); 0`);
    await s.waitFor(() => s.eval<number>("global.workspace_manager.get_active_workspace_index()"), (i) => i === 0, {
      what: "back on workspace 1",
    });
    await assertFocusMode(s, ws[0].id);
  });
});

// A monitor in focus mode goes away: the state follows its windows to the
// monitor they are merged into, where that monitor's own windows join the
// strip; then a scale change there re-fits the layout. The mode stays on
// throughout.
test("PR-57b: focus mode follows its windows when their monitor goes away, and re-fits to a new scale", async (t) => {
  await withSession(t, { monitors: 2 }, async (s) => {
    s.spawn("4", "100", "1");
    const ws = await s.waitForWindows(4);
    await s.settled();
    const [a, b, c, d] = ws.sort((x, y) => x.id - y.id);
    for (const w of [b, c, d]) {
      await onWindow(s, w.id, "move_to_monitor(1)");
      await s.waitFor(() => s.window(w.title), (x) => x.monitor === 1, { what: `${w.title} on monitor 1` });
    }
    await s.settled();
    await s.focus(b.title);
    await toggle(s);
    const on = await waitForMode(s, true);
    assert.equal(on.focusMode![0].monitor, 1, "on monitor 1");
    await assertFocusMode(s, b.id);

    await s.applyMonitors([{ x: 0, y: 0, primary: true, connector: "Meta-0" }]);
    await s.waitFor(() => s.monitorCount(), (n) => n === 1, { what: "one monitor" });
    const moved = await s.waitFor(() => s.snapshot(), (sn) => {
      const m = sn.focusMode?.[0];
      return m !== undefined && m.monitor === 0 && m.thumbnails.length === 3;
    }, { what: "focus mode on monitor 0, with every other window in its strip" });
    assert.equal(moved.focusMode![0].centred.id, b.id, "the same window centred");
    assert.ok(moved.focusMode![0].thumbnails.some((x) => x.id === a.id), "monitor 0's own window joined the strip");
    await assertFocusMode(s, b.id);

    // Scale 2: a 960x540 logical monitor. The thumbnails shrink to fit.
    await s.applyMonitors([{ x: 0, y: 0, scale: 2, primary: true, connector: "Meta-0" }]);
    await s.waitFor(() => s.monitors(), ([m]) => m.geometry.width === 960, { what: "monitor 0 at scale 2" });
    const thumbs = await s.waitFor(() => s.thumbnails(), (ts) => ts.length === 3 && ts.every((x) => x.rect.x + x.rect.width <= 960), {
      what: "the thumbnails re-fitted to the scaled monitor",
    });
    assert.equal(thumbs.length, 3, "three thumbnails");
    await assertFocusMode(s, b.id);
  });
});

// Locking shows every window (nothing hidden under the lock screen); unlock
// brings focus mode back as it was, minus a window closed meanwhile.
test("PR-57b: unlock restores focus mode, without a window closed during the lock", async (t) => {
  await withSession(t, {}, async (s) => {
    s.spawn("4", "100", "1");
    const ws = await s.waitForWindows(4);
    await s.settled();
    await s.focus(ws[0].title);
    await toggle(s);
    await waitForMode(s, true);
    await assertFocusMode(s, ws[0].id);
    const before = (await s.snapshot()).focusMode![0].thumbnails.map((x) => x.id);

    await s.lock();
    await s.waitFor(() => s.windows(), (all) => all.every((w) => w.actor?.visible), { what: "every window shown on lock" });
    const gone = before[1];
    await s.closeWindow(gone);
    await s.waitFor(() => s.windows(), (all) => !all.some((w) => w.id === gone), { what: "the window closed" });
    await s.unlock();

    await waitForMode(s, true);
    await assertFocusMode(s, ws[0].id);
    const after = (await s.snapshot()).focusMode![0].thumbnails.map((x) => x.id);
    assert.deepEqual(after, before.filter((id) => id !== gone), "the same order, without the closed window");
  });
});

// A dialog of a window hidden behind a thumbnail takes focus (the app opened
// it, or the user activated the thumbnail of a window with a modal open):
// its parent is centred, so the dialog is not over a window nobody can see.
test("PR-57b: a thumbnail's dialog taking focus centres its parent", async (t) => {
  await withSession(t, {}, async (s) => {
    s.spawn("2", "100", "1");
    await s.waitForWindows(2);
    s.spawn("--dialog", "modal", "--maximize-at", "0", "--dialog-at", "5000");
    const parent = (await s.waitForWindows(1, "test-dialog parent"))[0];
    await s.settled();
    const other = (await s.waitForWindows(2))[0];
    await s.focus(other.title);
    await toggle(s);
    await waitForMode(s, true);
    await assertFocusMode(s, other.id);
    assert.ok((await s.snapshot()).focusMode![0].thumbnails.some((x) => x.id === parent.id), "the parent is a thumbnail");

    const dialog = await s.waitFor(
      () => s.windows(),
      (list) => list.some((w) => w.title.startsWith("test-dialog ") && w.title !== "test-dialog parent"),
      { what: "the dialog", timeoutMs: 10000 },
    ).then((list) => list.find((w) => w.title.startsWith("test-dialog ") && w.title !== "test-dialog parent")!);
    await waitForCentred(s, parent.id);
    await s.settled();
    assert.equal(await s.focusedId(), dialog.id, "the dialog has focus");
    assert.ok((await s.window(parent.title)).actor?.visible, "the parent is shown");
    assert.ok((await s.snapshot()).focusMode![0].thumbnails.some((x) => x.id === other.id), "the old centred window is a thumbnail");

    // With its dialog still open, the parent goes back to the strip, and a
    // click on its thumbnail activates it: Mutter focuses the modal instead,
    // which brings the parent back to the centre by the same path.
    await s.focus(other.title);
    await waitForCentred(s, other.id);
    await s.settled();
    if (process.env.PR57B_SHOT) await s.screenshot("dialog-orphan.png");
    const thumb = (await s.thumbnails()).find((x) => x.id === parent.id);
    assert.ok(thumb?.visible, "the parent has a thumbnail again");
    await s.click(...centre(thumb.rect));
    await waitForCentred(s, parent.id);
    await s.settled();
    assert.equal(await s.focusedId(), dialog.id, "the dialog has focus again");
    assert.ok((await s.window(parent.title)).actor?.visible, "the parent is shown again");
  });
});
