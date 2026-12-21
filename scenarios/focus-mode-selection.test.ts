// SPDX-License-Identifier: GPL-3.0-or-later

// In focus mode, the focus key pointing at the strip selects the thumbnail
// nearest the centered window; the keys along the strip walk it, and the key
// pointing back ends it. Return, or the swap key aimed at the centered window,
// promotes it. The extension holds the keyboard while one is selected and
// lets it go on every way out. Without the selection the focus keys do nothing
// in focus mode, so nothing is selected or promoted.

import assert from "node:assert/strict";
import { test } from "node:test";

import {
  assertFocusMode,
  center,
  modalState,
  selectedId,
  toggle,
  waitForCentered,
  waitForMode,
} from "./lib/focus.js";
import { type Session, UUID, type WindowState, withSession } from "./lib/session.js";
import { openInTurn } from "./lib/steps.js";

type Side = "left" | "right" | "top" | "bottom";
const KEY = { left: "h", down: "j", up: "k", right: "l" } as const;
const TOWARD = { left: "left", right: "right", top: "up", bottom: "down" } as const;
const BACK = { left: "right", right: "left", top: "down", bottom: "up" } as const;
const PREV = { left: "up", right: "up", top: "left", bottom: "left" } as const;
const NEXT = { left: "down", right: "down", top: "right", bottom: "right" } as const;

const focusKey = (s: Session, dir: keyof typeof KEY): Promise<void> => s.keys("Super_L", KEY[dir]);

async function waitForSelected(s: Session, id: number | null): Promise<void> {
  await s.waitFor(
    () => selectedId(s),
    (x) => x === id,
    { what: id === null ? "no selection" : `window ${id} selected` },
  );
}

async function assertReleased(s: Session, before: { count: number }): Promise<void> {
  const now = await s.waitFor(
    () => modalState(s),
    (m) => m.count === before.count,
    { what: "the keyboard released" },
  );
  assert.equal(now.grab, null, "no grab left");
}

// The strip's windows, first slot first.
async function strip(s: Session): Promise<number[]> {
  return (await s.snapshot()).focusMode![0].thumbnails.map((t) => t.id);
}

// Four windows, the first one centered, the mode on with the strip on `side`.
async function enter(s: Session, ws: WindowState[], side: Side = "right"): Promise<number[]> {
  await s.setSetting("focus-mode-side", "s", side);
  await s.focus(ws[0].title);
  await toggle(s);
  await waitForMode(s, true);
  await assertFocusMode(s, ws[0].id);
  return strip(s);
}

async function open(s: Session, n: number): Promise<WindowState[]> {
  const ws = await openInTurn(s, n);
  await s.clearMinimizeBinding();
  return ws;
}

test("focus mode: the focus keys walk the strip on each side, and stop at its ends", async (t) => {
  await withSession(t, {}, async (s) => {
    const ws = await open(s, 4);
    const before = await modalState(s);
    for (const side of ["right", "left", "top", "bottom"] as const) {
      const order = await enter(s, ws, side);
      assert.equal(order.length, 3);

      // The key pointing at the strip selects the middle one, nearest the
      // centered window, and takes the keyboard.
      await focusKey(s, TOWARD[side]);
      await waitForSelected(s, order[1]);
      assert.ok((await modalState(s)).count > before.count, `${side}: the keyboard is held`);
      const scale = await s.waitFor(
        () =>
          s.eval<number>(`global.window_group.get_children()
          .find(c => c.name === "parquet-thumb:${order[1]}").get_first_child().scale_x`),
        (x) => x > 1,
        { what: "the selected thumbnail enlarged" },
      );
      assert.ok(scale > 1, `${side}: enlarged`);

      await focusKey(s, NEXT[side]);
      await waitForSelected(s, order[2]);
      await focusKey(s, NEXT[side]);
      await focusKey(s, PREV[side]);
      await waitForSelected(s, order[1]);
      await focusKey(s, PREV[side]);
      await waitForSelected(s, order[0]);
      await focusKey(s, PREV[side]);
      // Pointing further into the strip does nothing either.
      await focusKey(s, TOWARD[side]);
      await focusKey(s, NEXT[side]);
      await waitForSelected(s, order[1]);

      // The key pointing back ends it, with nothing swapped.
      await focusKey(s, BACK[side]);
      await waitForSelected(s, null);
      await assertReleased(s, before);
      assert.deepEqual(await strip(s), order, `${side}: the strip is unchanged`);
      assert.equal(
        (await s.snapshot()).focusMode![0].centered.id,
        ws[0].id,
        `${side}: the same window centered`,
      );

      await toggle(s);
      await waitForMode(s, false);
      await s.settled();
    }
  });
});

test("focus mode: Return, or the swap key aimed at the centered window, promotes the selection", async (t) => {
  await withSession(t, {}, async (s) => {
    const ws = await open(s, 4);
    const before = await modalState(s);
    const order = await enter(s, ws);

    await focusKey(s, "right");
    await focusKey(s, "down");
    await waitForSelected(s, order[2]);
    await s.keys("Return");
    await waitForCentered(s, order[2]);
    await assertReleased(s, before);
    await assertFocusMode(s, order[2]);
    assert.equal(await s.focusedId(), order[2], "the promoted window has focus");
    assert.deepEqual(
      await strip(s),
      [order[0], order[1], ws[0].id],
      "the old centered window takes its slot",
    );

    await focusKey(s, "right");
    await waitForSelected(s, order[1]);
    await s.keys("Super_L", "Shift_L", "h");
    await waitForCentered(s, order[1]);
    await assertReleased(s, before);
    await assertFocusMode(s, order[1]);
    assert.equal(await s.focusedId(), order[1], "the promoted window has focus");
  });
});

test("focus mode: Escape leaves everything as it was", async (t) => {
  await withSession(t, {}, async (s) => {
    const ws = await open(s, 4);
    const before = await modalState(s);
    const order = await enter(s, ws);
    const frames = (await s.windows()).map((w) => [w.id, w.frame]);

    await focusKey(s, "right");
    await waitForSelected(s, order[1]);
    await s.keys("Escape");
    await waitForSelected(s, null);
    await assertReleased(s, before);
    await assertFocusMode(s, ws[0].id);
    assert.deepEqual(await strip(s), order, "the strip is unchanged");
    assert.equal(await s.focusedId(), ws[0].id, "focus is where it was");
    assert.deepEqual(
      (await s.windows()).map((w) => [w.id, w.frame]),
      frames,
      "nothing moved",
    );
  });
});

test("focus mode: a click ends the selection, and a click on a thumbnail promotes it", async (t) => {
  await withSession(t, {}, async (s) => {
    const ws = await open(s, 4);
    const before = await modalState(s);
    const order = await enter(s, ws);

    // On the centered window: the selection ends, nothing is swapped.
    await focusKey(s, "right");
    await waitForSelected(s, order[1]);
    await s.click(...center((await s.window(ws[0].title)).frame));
    await waitForSelected(s, null);
    await assertReleased(s, before);
    await assertFocusMode(s, ws[0].id);
    assert.deepEqual(await strip(s), order, "the strip is unchanged");

    // On another thumbnail: that one is promoted, as without a selection.
    await focusKey(s, "right");
    await waitForSelected(s, order[1]);
    const other = (await s.thumbnails()).find((x) => x.id === order[0])!;
    await s.click(...center(other.rect));
    await waitForCentered(s, order[0]);
    await assertReleased(s, before);
    await assertFocusMode(s, order[0]);
  });
});

// The close button of window `id`'s thumbnail, while it is shown.
async function closeButton(s: Session, id: number): Promise<{ x: number; y: number } | null> {
  return s.eval(`(() => {
    const box = global.window_group.get_children().find(c => c.name === "parquet-thumb:${id}");
    const find = (a) => a.style_class === "window-close" ? a : a.get_children().map(find).find(Boolean);
    const close = box && find(box);
    if (!close || !close.visible) return null;
    const [x, y] = close.get_transformed_position(), [w, h] = close.get_transformed_size();
    return { x: Math.round(x + w / 2), y: Math.round(y + h / 2) };
  })()`);
}

test("focus mode: the pointer on another thumbnail takes the selection over, close button included", async (t) => {
  await withSession(t, {}, async (s) => {
    const ws = await open(s, 4);
    const before = await modalState(s);
    const order = await enter(s, ws);

    await focusKey(s, "right");
    await waitForSelected(s, order[1]);
    const other = (await s.thumbnails()).find((x) => x.id === order[2])!;
    await s.pointTo(...center(other.rect));
    await waitForSelected(s, order[2]);
    // Still the keyboard's: it walks on from where the pointer left it.
    await focusKey(s, "up");
    await waitForSelected(s, order[1]);

    // Back on it, its close button shows, and closes it.
    await s.pointTo(...center(other.rect));
    await waitForSelected(s, order[2]);
    const close = await s.waitFor(
      () => closeButton(s, order[2]),
      (c) => c !== null,
      { what: "the close button" },
    );
    await s.click(close!.x, close!.y);
    await s.waitFor(
      () => strip(s),
      (ids) => !ids.includes(order[2]),
      { what: "the thumbnail closed" },
    );
    await waitForSelected(s, null);
    await assertReleased(s, before);
    await assertFocusMode(s, ws[0].id);
  });
});

test("focus mode: the toggle during a selection ends it and focus mode", async (t) => {
  await withSession(t, {}, async (s) => {
    const ws = await open(s, 4);
    const before = await modalState(s);
    const order = await enter(s, ws);

    await focusKey(s, "right");
    await waitForSelected(s, order[1]);
    await toggle(s);
    await waitForMode(s, false);
    await assertReleased(s, before);
    const after = await s.settled();
    for (const w of after) assert.ok(w.actor?.visible, `${w.title} shown`);
  });
});

test("focus mode: the keyboard is let go when the selection's thumbnail, its mode or the extension goes", async (t) => {
  await withSession(t, {}, async (s) => {
    const ws = await open(s, 4);
    const before = await modalState(s);
    let order = await enter(s, ws);

    // The selected window closes.
    await focusKey(s, "right");
    await waitForSelected(s, order[1]);
    await s.closeWindow(order[1]);
    await s.waitForWindows(3);
    await waitForSelected(s, null);
    await assertReleased(s, before);

    // Locking. (Which of the two is nearest depends on the icons hanging
    // under the squares; any selection will do.)
    await focusKey(s, "right");
    await s.waitFor(
      () => selectedId(s),
      (x) => typeof x === "number",
      { what: "a selection" },
    );
    await s.lock();
    await assertReleased(s, before);
    await s.unlock();
    await waitForMode(s, true);
    await s.settled();

    // The last thumbnail closing ends the mode.
    order = await strip(s);
    await s.closeWindow(order[0]);
    await s.waitForWindows(2);
    await focusKey(s, "right");
    const last = (await strip(s))[0];
    await waitForSelected(s, last);
    await s.closeWindow(last);
    await waitForMode(s, false);
    await assertReleased(s, before);
    await s.settled();

    // Disabling.
    s.spawn("1", "0", "1");
    await s.waitForWindows(2);
    // Read at rest: the new window has the first client's title, and enter()
    // focuses by title, so it needs the windows in their final stacking order.
    await enter(s, await s.settled());
    await focusKey(s, "right");
    await s.waitFor(
      () => selectedId(s),
      (x) => typeof x === "number",
      { what: "a selection" },
    );
    await s.eval(`Main.extensionManager.disableExtension("${UUID}")`);
    await s.waitFor(
      () => s.extensionState(),
      (st) => st !== 1,
      { what: "the extension disabled" },
    );
    await assertReleased(s, before);
  });
});
