// PR-57: focus mode. Shift+Super+F centres the focused window and shows every
// other tiled window on its workspace and monitor as a square, live thumbnail
// in a strip along one side (right by default); a thumbnail's window is
// hidden at a square frame, and drawn by a Clutter.Clone. Focusing a
// thumbnail's window (a click on it, or any other way) swaps it with the
// centred one, and toggling the mode off puts every window back on its tile.
//
// A new feature, so there is no parent for these to fail on: on main the
// chord does nothing and the first wait times out.

import assert from "node:assert/strict";
import { test } from "node:test";

import type { Snapshot } from "../src/DebugSnapshot.js";
import { checkInvariants } from "./lib/invariants.js";
import { UUID, withSession, type Rect, type Session, type WindowState } from "./lib/session.js";

const toggle = (s: Session): Promise<void> => s.keys("Shift_L", "Super_L", "f");

function overlaps(a: Rect, b: Rect): boolean {
  return a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;
}

function centre(r: Rect): [number, number] {
  return [r.x + r.width / 2, r.y + r.height / 2];
}

async function waitForMode(s: Session, on: boolean): Promise<Snapshot> {
  return s.waitFor(() => s.snapshot(), (sn) => (sn.focusMode?.length ?? 0) === (on ? 1 : 0), {
    what: `focus mode ${on ? "on" : "off"}`,
  });
}

async function waitForCentred(s: Session, id: number): Promise<Snapshot> {
  return s.waitFor(() => s.snapshot(), (sn) => sn.focusMode?.[0]?.centred.id === id, {
    what: `window ${id} to be centred`,
  });
}

// Waits for rest and checks what focus mode promises, beyond the invariants:
// the centred window is shown, every other one hidden behind a thumbnail,
// and the thumbnails sit around it, inside the monitor.
async function assertFocusMode(s: Session, centredId: number): Promise<WindowState[]> {
  assert.deepEqual(await checkInvariants(s), [], "invariants");
  const ws = await s.settled();
  const snap = await s.snapshot();
  const mode = snap.focusMode?.[0];
  assert.ok(mode, "focus mode is on");
  assert.equal(mode.centred.id, centredId, "the expected window is centred");
  const centred = ws.find((w) => w.id === centredId)!;
  assert.ok(centred.actor?.visible, "the centred window is shown");
  const [mon] = await s.monitors();
  const thumbs = await s.thumbnails();
  assert.deepEqual(
    thumbs.map((t) => t.id).sort(),
    mode.thumbnails.map((t) => t.id).sort(),
    "one thumbnail per hidden window",
  );
  for (const t of thumbs) {
    const w = ws.find((x) => x.id === t.id)!;
    assert.equal(w.actor?.visible, false, `${w.title} hidden`);
    assert.ok(t.visible, `${w.title}'s thumbnail shown`);
    const [cx, cy] = centre(t.rect);
    assert.ok(!overlaps({ x: cx, y: cy, width: 1, height: 1 }, centred.frame), `${w.title}'s thumbnail clear of the centred window`);
    assert.ok(overlaps(t.rect, mon.workArea), `${w.title}'s thumbnail on the monitor`);
    assert.ok(t.rect.width < centred.frame.width / 2, `${w.title}'s thumbnail is small`);
    assert.ok(Math.abs(t.rect.width - t.rect.height) <= 1, `${w.title}'s thumbnail is square`);
    assert.ok(Math.abs(w.frame.width - w.frame.height) <= 1, `${w.title} has a square frame`);
  }
  // Directly below the centred window in the stack, so whatever covers it
  // (a dialog, a floating window) covers the thumbnails too, and the window
  // itself covers them once it maximizes.
  const order = await s.eval<string[]>(`global.window_group.get_children()
    .map(c => c.meta_window ? "w" + Number(c.meta_window.get_id()) : (c.name ?? ""))`);
  const at = order.indexOf(`w${centredId}`);
  for (const t of thumbs) {
    const i = order.indexOf(`gnome-tiling-thumb:${t.id}`);
    assert.ok(i >= 0 && i < at, `thumbnail ${t.id} below the centred window (${i} vs ${at})`);
  }
  return ws;
}

test("PR-57: focus mode centres the focused window, thumbnails the rest, and restores the layout", async (t) => {
  await withSession(t, {}, async (s) => {
    s.spawn("3", "100", "1");
    await s.waitForWindows(3);
    const before = await s.settled();
    const treesBefore = (await s.snapshot()).trees;
    const focused = before.find((w) => w.title.endsWith("w2"))!;
    await s.focus(focused.title);

    await toggle(s);
    await waitForMode(s, true);
    const on = await assertFocusMode(s, focused.id);
    const centred = on.find((w) => w.id === focused.id)!;
    const [mon] = await s.monitors();
    assert.ok(centred.frame.width > mon.workArea.width / 2, "the centred window is large");
    // Centred in the room left of the strip (the right side, by default):
    // as far from the work area's left edge as from the thumbnails, give or
    // take the gap before the strip.
    const stripX = Math.min(...(await s.thumbnails()).map((x) => x.rect.x));
    const leftRoom = centred.frame.x - mon.workArea.x;
    const rightRoom = stripX - (centred.frame.x + centred.frame.width);
    assert.ok(rightRoom > 0 && Math.abs(leftRoom - rightRoom) <= 24, `centred beside the strip (${leftRoom} vs ${rightRoom})`);
    assert.deepEqual((await s.snapshot()).trees, treesBefore, "the tree is untouched");

    await toggle(s);
    await waitForMode(s, false);
    const after = await s.settled();
    for (const w of before) {
      const now = after.find((x) => x.id === w.id)!;
      assert.deepEqual(now.frame, w.frame, `${w.title} back on its tile`);
      assert.ok(now.actor?.visible, `${w.title} shown`);
    }
    assert.deepEqual(await s.thumbnails(), [], "no thumbnail left");
    assert.deepEqual((await s.snapshot()).trees, treesBefore, "the tree is as it was");
  });
});

test("PR-57: a clicked thumbnail swaps with the centred window, and so does focusing it", async (t) => {
  await withSession(t, {}, async (s) => {
    s.spawn("4", "100", "1");
    const ws = await s.waitForWindows(4);
    await s.settled();
    const first = ws.find((w) => w.title.endsWith("w1"))!;
    await s.focus(first.title);
    await toggle(s);
    await waitForMode(s, true);
    await assertFocusMode(s, first.id);

    // The middle one of three, so a swap is told apart from a re-sort.
    const before = (await s.thumbnails()).sort((a, b) => a.rect.y - b.rect.y);
    const thumb = before[1];
    await s.click(...centre(thumb.rect));
    await waitForCentred(s, thumb.id);
    await assertFocusMode(s, thumb.id);
    assert.equal(await s.focusedId(), thumb.id, "the clicked window has focus");
    // The old centred window takes the clicked thumbnail's slot, and the
    // others stay where they were.
    const after = await s.thumbnails();
    const slotOf = (id: number): Rect => after.find((x) => x.id === id)!.rect;
    assert.deepEqual(slotOf(first.id), thumb.rect, "the old centred window took the clicked one's slot");
    for (const other of [before[0], before[2]]) {
      assert.deepEqual(slotOf(other.id), other.rect, `thumbnail ${other.id} stayed put`);
    }

    // Focused another way (Alt+Tab, the dock, the app itself): the same swap,
    // so nobody types into a window they cannot see.
    const other = before[2];
    const otherWindow = ws.find((w) => w.id === other.id)!;
    await s.focus(otherWindow.title);
    await waitForCentred(s, other.id);
    await assertFocusMode(s, other.id);
    assert.deepEqual(
      (await s.thumbnails()).find((x) => x.id === thumb.id)!.rect,
      other.rect,
      "swapped into the focused one's slot",
    );
  });
});

// The centred window is held like a tile: a move or resize grab on it ends
// with the window back on its centred frame.
test("PR-57: the centred window snaps back after a move or resize drag", async (t) => {
  await withSession(t, {}, async (s) => {
    s.spawn("3", "100", "1");
    const ws = await s.waitForWindows(3);
    await s.settled();
    await s.focus(ws[0].title);
    await toggle(s);
    await waitForMode(s, true);
    await assertFocusMode(s, ws[0].id);
    const held = (await s.window(ws[0].title)).frame;

    let mark = s.logMark();
    await s.drag(ws[0].id, centre(held), [held.x + held.width / 2 - 300, held.y + held.height / 2 + 150]);
    await s.waitForLog(/drag end in focus mode/, mark);
    await assertFocusMode(s, ws[0].id);
    assert.deepEqual((await s.window(ws[0].title)).frame, held, "back on its frame after a move");

    mark = s.logMark();
    const edge = held.x + held.width - 2;
    const y = held.y + held.height / 2;
    await s.drag(ws[0].id, [edge, y], [edge - 300, y], { op: "RESIZING_E" });
    await s.waitForLog(/resize end \(snap-back\)/, mark);
    await assertFocusMode(s, ws[0].id);
    assert.deepEqual((await s.window(ws[0].title)).frame, held, "back on its frame after a resize");
  });
});

// Under the pointer a thumbnail shows its title and a close button, as the
// overview's previews do; the button closes the window, and the mode goes on
// with the rest.
test("PR-57: a hovered thumbnail shows a close button that closes its window", async (t) => {
  await withSession(t, {}, async (s) => {
    s.spawn("3", "100", "1");
    const ws = await s.waitForWindows(3);
    await s.settled();
    await s.focus(ws[0].title);
    await toggle(s);
    await waitForMode(s, true);
    await assertFocusMode(s, ws[0].id);

    const [thumb] = await s.thumbnails();
    const extras = (): Promise<{ close: Rect & { visible: boolean }; caption: { visible: boolean; text: string } }> =>
      s.eval(`const box = global.window_group.get_children().find(c => c.name === "gnome-tiling-thumb:${thumb.id}");
        const all = [];
        const walk = (a) => { for (const c of a.get_children()) { all.push(c); walk(c); } };
        walk(box);
        const close = all.find(c => c.has_style_class_name?.("window-close"));
        const caption = all.find(c => c.has_style_class_name?.("window-caption"));
        const [x, y] = close.get_transformed_position(), [w, h] = close.get_transformed_size();
        ({ close: { x: Math.round(x), y: Math.round(y), width: Math.round(w), height: Math.round(h),
            visible: close.visible && close.opacity > 0 },
          caption: { visible: caption.visible, text: caption.text } })`);
    assert.equal((await extras()).close.visible, false, "no close button before hovering");

    await s.pointTo(...centre(thumb.rect));
    const shown = await s.waitFor(extras, (e) => e.close.visible && e.caption.visible, {
      what: "the close button and caption on hover",
    });
    const title = ws.find((w) => w.id === thumb.id)!.title;
    assert.equal(shown.caption.text, title, "the caption is the window's title");

    await s.click(...centre(shown.close));
    await s.waitFor(() => s.windows(), (list) => !list.some((w) => w.id === thumb.id), {
      what: "the window to close",
    });
    const snap = await waitForCentred(s, ws[0].id);
    assert.equal(snap.focusMode![0].thumbnails.length, 1, "one thumbnail left");
    await assertFocusMode(s, ws[0].id);
  });
});

test("PR-57: closing the centred window centres another, and the mode ends with one window left", async (t) => {
  await withSession(t, {}, async (s) => {
    s.spawn("3", "100", "1");
    const ws = await s.waitForWindows(3);
    await s.settled();
    await s.focus(ws[0].title);
    await toggle(s);
    await waitForMode(s, true);

    await s.closeWindow(ws[0].id);
    const next = await s.waitFor(() => s.snapshot(), (sn) => {
      const m = sn.focusMode?.[0];
      return m !== undefined && m.centred.id !== ws[0].id && m.thumbnails.length === 1;
    }, { what: "another window centred" });
    await assertFocusMode(s, next.focusMode![0].centred.id);

    await s.closeWindow(next.focusMode![0].centred.id);
    await waitForMode(s, false);
    const [last] = await s.settled();
    assert.ok(last.actor?.visible, "the last window is shown");
    assert.deepEqual(await s.thumbnails(), [], "no thumbnail left");
    assert.deepEqual(await checkInvariants(s), [], "tiled again");
  });
});

test("PR-57: disabling or locking with focus mode on leaves no window hidden", async (t) => {
  await withSession(t, {}, async (s) => {
    s.spawn("3", "100", "1");
    await s.waitForWindows(3);
    await s.settled();
    await toggle(s);
    await waitForMode(s, true);
    await s.settled();

    await s.lock();
    await s.waitFor(() => s.windows(), (ws) => ws.every((w) => w.actor?.visible), { what: "every window shown on lock" });
    assert.deepEqual(await s.thumbnails(), [], "no thumbnail left on lock");
    assert.deepEqual((await s.snapshot()).focusMode, [], "focus mode ended on lock");
    await s.unlock();
    assert.deepEqual(await checkInvariants(s), [], "tiled again after unlock");

    await toggle(s);
    await waitForMode(s, true);
    await s.settled();
    const tiles = (await s.snapshot()).trees;
    await toggle(s);
    await waitForMode(s, false);
    const tiled = await s.settled();
    await s.eval(`Main.extensionManager.disableExtension("${UUID}")`);
    await s.waitFor(() => s.extensionState(), (st) => st !== 1, { what: "the extension disabled" });
    const off = await s.settled();
    for (const w of off) {
      assert.ok(w.actor?.visible, `${w.title} shown after disable`);
      // Not left overlapping at the centred frame they all shared.
      assert.deepEqual(w.frame, tiled.find((x) => x.id === w.id)!.frame, `${w.title} back on its tile`);
    }
    assert.ok(tiles.length > 0);
    assert.deepEqual(await s.thumbnails(), [], "no thumbnail left after disable");
  });
});

test("PR-57: thumbnails are live", async (t) => {
  await withSession(t, {}, async (s) => {
    // Each window repaints itself every 100ms through a colour wheel.
    s.spawn("2", "100", "1", "--animate");
    await s.waitForWindows(2);
    await s.settled();
    await toggle(s);
    await waitForMode(s, true);
    await s.settled();
    const [thumb] = await s.thumbnails();
    const [x, y] = centre(thumb.rect).map(Math.round);
    const pick = (): Promise<number[]> => s.evalAsync<number[]>(`
      const sc = new imports.gi.Shell.Screenshot();
      sc.pick_color(${x}, ${y}, (o, res) => {
        try { const [, c] = sc.pick_color_finish(res); done([c.red, c.green, c.blue]); } catch (e) { fail(e); }
      });`);
    const first = await pick();
    // A hidden window's clone that froze would keep this colour for good.
    await s.waitFor(pick, (c) => c.some((v, i) => Math.abs(v - first[i]) > 16), {
      what: "the thumbnail to repaint", timeoutMs: 3000,
    });
  });
});

// Until PR-57b's interaction rules: commands that would change the suspended
// layout do nothing, and a new window on that monitor ends the mode.
test("PR-57: layout commands do nothing in focus mode, and a new window ends it", async (t) => {
  await withSession(t, {}, async (s) => {
    s.spawn("2", "100", "1");
    await s.waitForWindows(2);
    await s.settled();
    await toggle(s);
    const on = await waitForMode(s, true);
    await s.settled();

    const mark = s.logMark();
    await s.keys("Super_L", "Shift_L", "l");
    await s.waitForLog(/swap: ignored, monitor 0 is in focus mode/, mark);
    await s.keys("Super_L", "Control_L", "l");
    await s.waitForLog(/resize: ignored, monitor 0 is in focus mode/, mark);
    assert.deepEqual((await s.snapshot()).trees, on.trees, "the tree is untouched");

    s.spawn("1", "0", "1");
    await s.waitForWindows(3);
    await waitForMode(s, false);
    const ws = await s.settled();
    for (const w of ws) assert.ok(w.actor?.visible, `${w.title} shown`);
    assert.deepEqual(await checkInvariants(s), [], "all three tiled");
  });
});

// A maximized window stays over the whole monitor, out of the relayout's
// reach: focus mode there would hide every other window under it, with
// nothing of the mode on screen and the tiling shortcuts blocked. The toggle
// is refused instead (review of PR-57a).
test("PR-57: focus mode does not start on a maximized window", async (t) => {
  await withSession(t, {}, async (s) => {
    s.spawn("3", "100", "1");
    const ws = await s.waitForWindows(3);
    await s.settled();
    await s.focus(ws[0].title);
    await s.eval(`global.get_window_actors().map(a => a.meta_window)
      .find(w => Number(w.get_id()) === ${ws[0].id}).maximize(); 0`);
    await s.waitFor(() => s.window(ws[0].title), (w) => w.maximized, { what: "the window to be maximized" });
    await s.settled();

    const mark = s.logMark();
    await toggle(s);
    await s.waitForLog(/keybinding toggle-focus-mode/, mark);
    const after = await s.settled();
    assert.equal((await s.snapshot()).focusMode?.length ?? 0, 0, "focus mode stays off");
    assert.deepEqual(await s.thumbnails(), [], "no thumbnail");
    for (const w of after) assert.ok(w.actor?.visible, `${w.title} shown`);
    assert.ok(s.logSince(mark).some((l) => /focus mode: .* is maximized or fullscreen/.test(l)), "refused, and said why");
  });
});

// Mutter shows window actors again when their workspace comes back, which
// would put every hidden window back on screen, full size, under the
// thumbnails: each is hidden again from its notify::visible. The overview
// draws windows itself and must leave them hidden too.
test("PR-57: thumbnail windows stay hidden across a workspace switch and the overview", async (t) => {
  await withSession(t, {}, async (s) => {
    s.spawn("3", "100", "1");
    const ws = await s.waitForWindows(3);
    await s.settled();
    await s.focus(ws[0].title);
    await toggle(s);
    await waitForMode(s, true);
    await assertFocusMode(s, ws[0].id);

    const activate = (i: number): Promise<unknown> => s.eval(
      `global.workspace_manager.get_workspace_by_index(${i}).activate(global.get_current_time()); 0`);
    await activate(1);
    await s.waitFor(() => s.thumbnails(), (th) => th.length === 2 && th.every((x) => !x.visible), {
      what: "the thumbnails hidden on another workspace",
    });
    await activate(0);
    await s.waitFor(() => s.thumbnails(), (th) => th.every((x) => x.visible), { what: "the thumbnails back" });
    await assertFocusMode(s, ws[0].id);

    await s.eval("Main.overview.show(); 0");
    await s.waitFor(() => s.eval<boolean>("Main.overview.visible && !Main.overview.animationInProgress"), (v) => v, {
      what: "the overview to open",
    });
    await s.eval("Main.overview.hide(); 0");
    await s.waitFor(() => s.eval<boolean>("Main.overview.visible || Main.overview.animationInProgress"), (v) => !v, {
      what: "the overview to close",
    });
    await assertFocusMode(s, ws[0].id);

    // Closing a thumbnail's window drops its thumbnail and leaves the rest.
    const [gone] = await s.thumbnails();
    await s.closeWindow(gone.id);
    await s.waitFor(() => s.snapshot(), (sn) => sn.focusMode?.[0]?.thumbnails.length === 1, {
      what: "one thumbnail left",
    });
    await assertFocusMode(s, ws[0].id);
  });
});

test("PR-57: the thumbnails go along the side chosen in the settings", async (t) => {
  await withSession(t, {}, async (s) => {
    s.spawn("3", "100", "1");
    await s.waitForWindows(3);
    await s.settled();
    await toggle(s);
    await waitForMode(s, true);
    await s.settled();
    const [mon] = await s.monitors();
    const area = mon.workArea;
    const checks: Record<string, (r: Rect, c: Rect) => boolean> = {
      right: (r, c) => r.x >= c.x + c.width,
      left: (r, c) => r.x + r.width <= c.x,
      top: (r, c) => r.y + r.height <= c.y,
      bottom: (r, c) => r.y >= c.y + c.height,
    };
    for (const side of ["right", "bottom", "left", "top"]) {
      await s.setSetting("focus-mode-side", "s", side);
      const centredId = (await s.snapshot()).focusMode![0].centred.id;
      const thumbs = await s.waitFor(async () => {
        await s.settled();
        const c = (await s.windows()).find((w) => w.id === centredId)!.frame;
        return { c, th: await s.thumbnails() };
      }, ({ c, th }) => th.length === 2 && th.every((x) => checks[side](x.rect, c)), {
        what: `the thumbnails on the ${side}`,
      });
      for (const x of thumbs.th) {
        assert.ok(
          x.rect.x >= area.x && x.rect.y >= area.y &&
          x.rect.x + x.rect.width <= area.x + area.width && x.rect.y + x.rect.height <= area.y + area.height,
          `${side}: thumbnail inside the work area`,
        );
      }
    }
  });
});
