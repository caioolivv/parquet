// SPDX-License-Identifier: GPL-3.0-or-later

// Focus mode: Shift+Super+F centers the focused window and shows every other
// tiled window as a live thumbnail in a square slot, keeping its frame (#104).
// Focusing a thumbnail's
// window swaps it with the centered one; toggling off puts every window back
// on its tile.

import assert from "node:assert/strict";
import { test } from "node:test";

import { assertFocusMode, center, toggle, waitForCentered, waitForMode } from "./lib/focus.js";
import { checkInvariants } from "./lib/invariants.js";
import { type Rect, UUID, withSession } from "./lib/session.js";
import { openInTurn } from "./lib/steps.js";

test("focus mode: focus mode centers the focused window, thumbnails the rest, and restores the layout", async (t) => {
  await withSession(t, {}, async (s) => {
    const before = await openInTurn(s, 3);
    const treesBefore = (await s.snapshot()).trees;
    const focused = before.find((w) => w.title.endsWith("w2"))!;
    await s.focus(focused.title);

    await toggle(s);
    await waitForMode(s, true);
    const on = await assertFocusMode(s, focused.id);
    for (const w of on.filter((w) => w.id !== focused.id))
      assert.deepEqual(
        w.frame,
        before.find((x) => x.id === w.id)!.frame,
        `${w.title} keeps its frame entering the strip`,
      );
    const centered = on.find((w) => w.id === focused.id)!;
    const [mon] = await s.monitors();
    assert.ok(centered.frame.width > mon.workArea.width / 2, "the centered window is large");
    // Centered in the room left of the strip (the right side, by default):
    // as far from the work area's left edge as from the thumbnails, give or
    // take the gap before the strip.
    const stripX = Math.min(...(await s.thumbnails()).map((x) => x.rect.x));
    const leftRoom = centered.frame.x - mon.workArea.x;
    const rightRoom = stripX - (centered.frame.x + centered.frame.width);
    assert.ok(
      rightRoom > 0 && Math.abs(leftRoom - rightRoom) <= 24,
      `centered beside the strip (${leftRoom} vs ${rightRoom})`,
    );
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

test("focus mode: a clicked thumbnail swaps with the centered window, and so does focusing it", async (t) => {
  await withSession(t, {}, async (s) => {
    const ws = await openInTurn(s, 4);
    const first = ws.find((w) => w.title.endsWith("w1"))!;
    await s.focus(first.title);
    await toggle(s);
    await waitForMode(s, true);
    const on = await assertFocusMode(s, first.id);

    // The middle one of three, so a swap is told apart from a re-sort.
    const before = (await s.thumbnails()).sort((a, b) => a.rect.y - b.rect.y);
    const thumb = before[1];
    await s.click(...center(thumb.rect));
    await waitForCentered(s, thumb.id);
    const swapped = await assertFocusMode(s, thumb.id);
    assert.deepEqual(
      swapped.find((w) => w.id === first.id)!.frame,
      on.find((w) => w.id === first.id)!.frame,
      "demoted window keeps its centered frame",
    );
    assert.deepEqual(
      swapped.find((w) => w.id === thumb.id)!.frame,
      on.find((w) => w.id === first.id)!.frame,
      "promoted window fills the center",
    );
    assert.equal(await s.focusedId(), thumb.id, "the clicked window has focus");
    // The old centered window takes the clicked thumbnail's slot, and the
    // others stay where they were.
    const after = await s.thumbnails();
    const slotOf = (id: number): Rect => after.find((x) => x.id === id)!.rect;
    assert.deepEqual(slotOf(first.id), thumb.rect, "the old centered window took the clicked one's slot");
    for (const other of [before[0], before[2]]) {
      assert.deepEqual(slotOf(other.id), other.rect, `thumbnail ${other.id} stayed put`);
    }

    // Focused another way (Alt+Tab, the dock, the app itself): the same swap,
    // so nobody types into a window they cannot see.
    const other = before[2];
    const otherWindow = ws.find((w) => w.id === other.id)!;
    await s.focus(otherWindow.title);
    await waitForCentered(s, other.id);
    await assertFocusMode(s, other.id);
    assert.deepEqual(
      (await s.thumbnails()).find((x) => x.id === thumb.id)!.rect,
      other.rect,
      "swapped into the focused one's slot",
    );
  });
});

// The centered window is held like a tile: a move or resize grab on it ends
// with the window back on its centered frame.
test("focus mode: the centered window snaps back after a move or resize drag", async (t) => {
  await withSession(t, {}, async (s) => {
    const ws = await openInTurn(s, 3);
    await s.focus(ws[0].title);
    await toggle(s);
    await waitForMode(s, true);
    await assertFocusMode(s, ws[0].id);
    const held = (await s.window(ws[0].title)).frame;

    let mark = s.logMark();
    const [cx, cy] = center(held);
    await s.drag(ws[0].id, [cx, cy], [cx - 300, cy + 150]);
    await s.waitForLog(/drag end in focus mode/, mark);
    await assertFocusMode(s, ws[0].id);
    assert.deepEqual((await s.window(ws[0].title)).frame, held, "back on its frame after a move");

    mark = s.logMark();
    const edge = held.x + held.width - 2;
    const y = Math.round(held.y + held.height / 2);
    await s.drag(ws[0].id, [edge, y], [edge - 300, y], { op: "RESIZING_E" });
    await s.waitForLog(/resize end \(snap-back\)/, mark);
    await assertFocusMode(s, ws[0].id);
    assert.deepEqual((await s.window(ws[0].title)).frame, held, "back on its frame after a resize");
  });
});

// Under the pointer a thumbnail shows its title and a close button, as the
// overview's previews do; the button closes the window, and the mode goes on
// with the rest.
test("focus mode: a hovered thumbnail shows a close button that closes its window", async (t) => {
  await withSession(t, {}, async (s) => {
    const ws = await openInTurn(s, 3);
    await s.focus(ws[0].title);
    await toggle(s);
    await waitForMode(s, true);
    await assertFocusMode(s, ws[0].id);

    const [thumb] = await s.thumbnails();
    const extras = (): Promise<{
      close: Rect & { visible: boolean };
      caption: { visible: boolean; text: string; bottom: number; top: number };
    }> =>
      s.eval(`const box = global.window_group.get_children().find(c => c.name === "parquet-thumb:${thumb.id}");
        const all = [];
        const walk = (a) => { for (const c of a.get_children()) { all.push(c); walk(c); } };
        walk(box);
        const close = all.find(c => c.has_style_class_name?.("window-close"));
        const caption = all.find(c => c.has_style_class_name?.("window-caption"));
        const [x, y] = close.get_transformed_position(), [w, h] = close.get_transformed_size();
        ({ close: { x: Math.round(x), y: Math.round(y), width: Math.round(w), height: Math.round(h),
            visible: close.visible && close.opacity > 0 },
          caption: { visible: caption.visible, text: caption.text,
            top: caption.get_transformed_position()[1],
            bottom: caption.get_transformed_position()[1] + caption.get_transformed_size()[1] } })`);
    assert.equal((await extras()).close.visible, false, "no close button before hovering");

    await s.pointTo(...center(thumb.rect));
    const shown = await s.waitFor(extras, (e) => e.close.visible && e.caption.visible, {
      what: "the close button and caption on hover",
    });
    const title = ws.find((w) => w.id === thumb.id)!.title;
    assert.equal(shown.caption.text, title, "the caption is the window's title");
    // The thumbnail is wide, too short for the button above the caption's
    // usual place. A pixel for the hover scale's rounding.
    assert.ok(shown.caption.top >= shown.close.y + shown.close.height - 1, "the caption clear of the button");

    await s.click(...center(shown.close));
    await s.waitFor(
      () => s.windows(),
      (list) => !list.some((w) => w.id === thumb.id),
      {
        what: "the window to close",
      },
    );
    const snap = await waitForCentered(s, ws[0].id);
    assert.equal(snap.focusMode![0].thumbnails.length, 1, "one thumbnail left");
    await assertFocusMode(s, ws[0].id);
  });
});

test("focus mode: closing the centered window centers another, and the mode ends with one window left", async (t) => {
  await withSession(t, {}, async (s) => {
    const ws = await openInTurn(s, 3);
    await s.focus(ws[0].title);
    await toggle(s);
    await waitForMode(s, true);

    await s.closeWindow(ws[0].id);
    const next = await s.waitFor(
      () => s.snapshot(),
      (sn) => {
        const m = sn.focusMode?.[0];
        return m !== undefined && m.centered.id !== ws[0].id && m.thumbnails.length === 1;
      },
      { what: "another window centered" },
    );
    await assertFocusMode(s, next.focusMode![0].centered.id);

    await s.closeWindow(next.focusMode![0].centered.id);
    await waitForMode(s, false);
    const [last] = await s.settled();
    assert.ok(last.actor?.visible, "the last window is shown");
    assert.deepEqual(await s.thumbnails(), [], "no thumbnail left");
    assert.deepEqual(await checkInvariants(s), [], "tiled again");
  });
});

test("focus mode: disabling or locking with focus mode on leaves no window hidden", async (t) => {
  await withSession(t, {}, async (s) => {
    await openInTurn(s, 3);
    await toggle(s);
    await waitForMode(s, true);
    await s.settled();

    await s.lock();
    await s.waitFor(
      () => s.windows(),
      (ws) => ws.every((w) => w.actor?.visible),
      { what: "every window shown on lock" },
    );
    assert.deepEqual(await s.thumbnails(), [], "no thumbnail left on lock");
    assert.deepEqual((await s.snapshot()).focusMode, [], "focus mode ended on lock");
    await s.unlock();
    // Restored on unlock: the next scenario file checks how.
    await waitForMode(s, true);

    // Disable with the mode on, after reading where the tiles are.
    await toggle(s);
    await waitForMode(s, false);
    const tiled = await s.settled();
    const tiles = (await s.snapshot()).trees;
    await toggle(s);
    await waitForMode(s, true);
    await s.settled();
    await s.eval(`Main.extensionManager.disableExtension("${UUID}")`);
    await s.waitFor(
      () => s.extensionState(),
      (st) => st !== 1,
      { what: "the extension disabled" },
    );
    const off = await s.settled();
    for (const w of off) {
      assert.ok(w.actor?.visible, `${w.title} shown after disable`);
      // Not left overlapping at the centered frame they all shared.
      assert.deepEqual(w.frame, tiled.find((x) => x.id === w.id)!.frame, `${w.title} back on its tile`);
    }
    assert.ok(tiles.length > 0);
    assert.deepEqual(await s.thumbnails(), [], "no thumbnail left after disable");
  });
});

test("focus mode: thumbnails are live", async (t) => {
  await withSession(t, {}, async (s) => {
    // Each window repaints itself every 100ms through a color wheel.
    s.spawn("2", "100", "1", "--animate");
    await s.waitForWindows(2);
    await s.settled();
    await toggle(s);
    await waitForMode(s, true);
    await s.settled();
    const [thumb] = await s.thumbnails();
    const [x, y] = center(thumb.rect).map(Math.round);
    const pick = (): Promise<number[]> =>
      s.evalAsync<number[]>(`
      const sc = new imports.gi.Shell.Screenshot();
      sc.pick_color(${x}, ${y}, (o, res) => {
        try { const [, c] = sc.pick_color_finish(res); done([c.red, c.green, c.blue]); } catch (e) { fail(e); }
      });`);
    const first = await pick();
    // A hidden window's clone that froze would keep this color for good.
    await s.waitFor(pick, (c) => c.some((v, i) => Math.abs(v - first[i]) > 16), {
      what: "the thumbnail to repaint",
      timeoutMs: 3000,
    });
  });
});

// Commands that would change the suspended layout do nothing.
test("focus mode: layout commands do nothing in focus mode", async (t) => {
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
  });
});

// Hidden windows must stay hidden when their workspace comes back and when
// the overview shows (see docs/mutter.md, "Window actors and visibility"):
// otherwise every one is on screen, full size, under the thumbnails.
test("focus mode: thumbnail windows stay hidden across a workspace switch and the overview", async (t) => {
  await withSession(t, {}, async (s) => {
    const ws = await openInTurn(s, 3);
    await s.focus(ws[0].title);
    await toggle(s);
    await waitForMode(s, true);
    const entered = await assertFocusMode(s, ws[0].id);

    const activate = (i: number): Promise<unknown> =>
      s.eval(`global.workspace_manager.get_workspace_by_index(${i}).activate(global.get_current_time()); 0`);
    await activate(1);
    await s.waitFor(
      () => s.thumbnails(),
      (th) => th.length === 2 && th.every((x) => !x.visible),
      {
        what: "the thumbnails hidden on another workspace",
      },
    );
    await activate(0);
    await s.waitFor(
      () => s.thumbnails(),
      (th) => th.every((x) => x.visible),
      { what: "the thumbnails back" },
    );
    const returned = await assertFocusMode(s, ws[0].id);
    for (const w of returned)
      assert.deepEqual(
        w.frame,
        entered.find((x) => x.id === w.id)!.frame,
        `${w.title} keeps its frame across workspaces`,
      );

    await s.eval("Main.overview.show(); 0");
    await s.waitFor(
      () => s.eval<boolean>("Main.overview.visible && !Main.overview.animationInProgress"),
      (v) => v,
      {
        what: "the overview to open",
      },
    );
    await s.eval("Main.overview.hide(); 0");
    await s.waitFor(
      () => s.eval<boolean>("Main.overview.visible || Main.overview.animationInProgress"),
      (v) => !v,
      {
        what: "the overview to close",
      },
    );
    await assertFocusMode(s, ws[0].id);

    // Closing a thumbnail's window drops its thumbnail and leaves the rest.
    const [gone] = await s.thumbnails();
    await s.closeWindow(gone.id);
    await s.waitFor(
      () => s.snapshot(),
      (sn) => sn.focusMode?.[0]?.thumbnails.length === 1,
      {
        what: "one thumbnail left",
      },
    );
    await assertFocusMode(s, ws[0].id);
  });
});

test("focus mode: changing the gap between windows moves only the centered window", async (t) => {
  await withSession(t, {}, async (s) => {
    await openInTurn(s, 4);
    await s.setSetting("gap-inner", "i", 8);
    await toggle(s);
    await waitForMode(s, true);
    await s.settled();
    const centeredId = (await s.snapshot()).focusMode![0].centered.id;
    const centeredFrame = async (): Promise<Rect> =>
      (await s.windows()).find((w) => w.id === centeredId)!.frame;
    const thumbnails = async (): Promise<Rect[]> =>
      (await s.thumbnails()).map((x) => x.rect).sort((a, b) => a.y - b.y);
    const start = await centeredFrame();
    const strip = await thumbnails();
    assert.equal(strip.length, 3, "three thumbnails");

    // The strip is on the right, so the window gives up the added gap.
    for (const gap of [48, 0]) {
      await s.setSetting("gap-inner", "i", gap);
      const width = start.width - (gap - 8);
      await s.waitFor(centeredFrame, (f) => f.width === width, { what: `gap ${gap} to apply` });
      await s.settled();
      assert.deepEqual(await centeredFrame(), { ...start, width }, `gap ${gap}: the centered window`);
      assert.deepEqual(await thumbnails(), strip, `gap ${gap}: the thumbnails stay put`);
    }
  });
});

test("focus mode: the thumbnails go along the side chosen in the settings", async (t) => {
  await withSession(t, {}, async (s) => {
    await openInTurn(s, 3);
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
      const centeredId = (await s.snapshot()).focusMode![0].centered.id;
      const thumbs = await s.waitFor(
        async () => {
          await s.settled();
          const c = (await s.windows()).find((w) => w.id === centeredId)!.frame;
          return { c, th: await s.thumbnails() };
        },
        ({ c, th }) => th.length === 2 && th.every((x) => checks[side](x.rect, c)),
        {
          what: `the thumbnails on the ${side}`,
        },
      );
      for (const x of thumbs.th) {
        assert.ok(
          x.rect.x >= area.x &&
            x.rect.y >= area.y &&
            x.rect.x + x.rect.width <= area.x + area.width &&
            x.rect.y + x.rect.height <= area.y + area.height,
          `${side}: thumbnail inside the work area`,
        );
      }
    }
  });
});
