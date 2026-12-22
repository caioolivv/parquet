// SPDX-License-Identifier: GPL-3.0-or-later

// The focused window has a ring in the accent color just outside its frame
// (#82). It moves with the focus and with the window, and is not drawn
// around a maximized or full-screen window, on a screen with tiling off,
// around a window Parquet does not manage, on the lock screen, with the
// setting off, or once the extension is disabled. Closing the focused window
// leaves the border on the next one after the close animation (#196).

import assert from "node:assert/strict";
import { test } from "node:test";

import type { Snapshot } from "../src/model/DebugSnapshot.js";
import { toggle, waitForMode } from "./lib/focus.js";
import { type Rect, type Session, UUID, withSession } from "./lib/session.js";
import { closeAndSettle, openInTurn } from "./lib/steps.js";

// The ring's width, in logical pixels, at the sandbox's scale of 1.
const BORDER_PX = 3;

type Border = NonNullable<Snapshot["focusBorder"]>;

async function border(s: Session): Promise<Border | null> {
  return (await s.snapshot()).focusBorder ?? null;
}

function ringAround(frame: Rect): Rect {
  return {
    x: frame.x - BORDER_PX,
    y: frame.y - BORDER_PX,
    width: frame.width + 2 * BORDER_PX,
    height: frame.height + 2 * BORDER_PX,
  };
}

// Waits for the ring to be drawn just outside `id`'s frame, and returns it.
async function waitForBorderOn(s: Session, id: number, what: string): Promise<Border> {
  const read = async (): Promise<{ b: Border | null; frame: Rect | null }> => ({
    b: await border(s),
    frame: (await s.windows()).find((w) => w.id === id)?.frame ?? null,
  });
  const { b, frame } = await s.waitFor(
    read,
    ({ b, frame }) =>
      b !== null && b.windowId === id && b.mapped && frame !== null && sameRect(b.rect, ringAround(frame)),
    { what },
  );
  assert.deepEqual(b!.rect, ringAround(frame!), what);
  return b!;
}

async function waitForNoBorder(s: Session, what: string): Promise<void> {
  await s.waitFor(
    () => border(s),
    (b) => b === null,
    { what },
  );
}

function sameRect(a: Rect, b: Rect): boolean {
  return a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height;
}

function onWindow(s: Session, id: number, call: string): Promise<unknown> {
  return s.eval(`global.get_window_actors().map(a => a.meta_window)
    .find(w => Number(w.get_id()) === ${id}).${call}; 0`);
}

// How many of the border's actors are in the window group.
function borderActors(s: Session): Promise<number> {
  return s.eval<number>(
    `global.window_group.get_children().filter(a => a.name === "parquet-focus-border").length`,
  );
}

test("focus border: drawn around the focused tiled window, and moves with the focus", async (t) => {
  await withSession(t, {}, async (s) => {
    const ws = await openInTurn(s, 2);
    const [first, second] = ws.sort((a, b) => a.title.localeCompare(b.title));
    // The window opened last has the focus.
    await waitForBorderOn(s, second.id, "around the window opened last");
    assert.equal(await borderActors(s), 1, "one border");

    await s.focus(first.title);
    await waitForBorderOn(s, first.id, "around the window focused next");
    assert.equal(await borderActors(s), 1, "still one border");
  });
});

for (const { name, focusMode, flags } of [
  { name: "in focus mode", focusMode: true, flags: [] },
  { name: "in tiling mode", focusMode: false, flags: [] },
  { name: "with slow clients", focusMode: false, flags: ["--slow-commit", "250"] },
]) {
  test(`focus border: survives closing the focused window ${name}`, async (t) => {
    await withSession(t, {}, async (s) => {
      await s.setAnimations(true);
      const ws = (await openInTurn(s, 3, flags)).sort((a, b) => a.title.localeCompare(b.title));
      const closing = ws[2];
      await s.focus(closing.title);
      if (focusMode) {
        await toggle(s);
        await waitForMode(s, true);
        await s.settled();
      }
      await waitForBorderOn(s, closing.id, "border before closing");

      const remaining = await closeAndSettle(s, closing.id);
      assert.equal(remaining.length, 2, "two windows left");
      const focusedId = await s.focusedId();
      const focused = remaining.find((w) => w.id === focusedId);
      assert.ok(focused?.actor?.visible, "another window has focus and is shown");
      const after = await border(s);
      assert.equal(
        after?.windowId,
        focused.id,
        "border on the newly focused window after the close animation",
      );
      assert.ok(after);
      assert.ok(after.mapped, "the border is drawn");
      assert.deepEqual(after.rect, ringAround(focused.frame), "around the new focused frame");
    });
  });
}

test("focus border: follows its window through a swap and a move", async (t) => {
  await withSession(t, {}, async (s) => {
    const ws = await openInTurn(s, 3);
    const left = ws.sort((a, b) => a.frame.x - b.frame.x)[0];
    await s.focus(left.title);
    await waitForBorderOn(s, left.id, "around the left window");

    await s.keys("Super_L", "Shift_L", "l");
    const swapped = (await s.settled()).find((w) => w.id === left.id)!;
    assert.notDeepEqual(swapped.frame, left.frame, "the swap moved the window");
    await waitForBorderOn(s, left.id, "around the window on its new tile after the swap");

    await s.keys("Super_L", "Alt_L", "h");
    const moved = (await s.settled()).find((w) => w.id === left.id)!;
    assert.notDeepEqual(moved.frame, swapped.frame, "the move moved the window");
    await waitForBorderOn(s, left.id, "around the window on its new tile after the move");
  });
});

test("focus border: none on a maximized or full-screen window", async (t) => {
  await withSession(t, {}, async (s) => {
    const ws = await openInTurn(s, 2);
    const window = ws.sort((a, b) => a.title.localeCompare(b.title))[1];
    await waitForBorderOn(s, window.id, "around the focused window");

    await onWindow(s, window.id, "maximize()");
    await s.waitFor(
      () => s.window(window.title),
      (w) => w.maximized,
      { what: "the window maximized" },
    );
    await waitForNoBorder(s, "no border on the maximized window");
    await onWindow(s, window.id, "unmaximize()");
    await waitForBorderOn(s, window.id, "the border back once un-maximized");

    const fullscreen = (): Promise<boolean> =>
      s.eval<boolean>(`global.get_window_actors().map(a => a.meta_window)
        .find(w => Number(w.get_id()) === ${window.id}).is_fullscreen()`);
    await onWindow(s, window.id, "make_fullscreen()");
    await s.waitFor(fullscreen, (x) => x, { what: "the window full screen" });
    await waitForNoBorder(s, "no border on the full-screen window");
    await onWindow(s, window.id, "unmake_fullscreen()");
    await waitForBorderOn(s, window.id, "the border back once out of full screen");
  });
});

test("focus border: none on a screen with tiling off", async (t) => {
  await withSession(t, {}, async (s) => {
    const [window] = await openInTurn(s, 1);
    await waitForBorderOn(s, window.id, "around the window");

    await s.keys("Shift_L", "Super_L", "t");
    await s.waitFor(
      () => s.snapshot(),
      (snap) => (snap.noTiling?.length ?? 0) === 1,
      { what: "tiling off" },
    );
    await waitForNoBorder(s, "no border with tiling off");

    await s.keys("Shift_L", "Super_L", "t");
    await waitForBorderOn(s, window.id, "the border back with tiling on");
  });
});

test("focus border: none while a window Parquet does not manage has the focus", async (t) => {
  await withSession(t, {}, async (s) => {
    const ws = await openInTurn(s, 2);
    const [first, second] = ws.sort((a, b) => a.title.localeCompare(b.title));
    await waitForBorderOn(s, second.id, "around the focused window");

    // A rule that matches the focused window lets it go.
    await s.setSetting("blacklist-wm-classes", "as", [`:${second.title}`]);
    await s.waitFor(
      () => s.snapshot(),
      (snap) => snap.tiles.length === 1,
      { what: "the window no longer tiled" },
    );
    await waitForNoBorder(s, "no border on a window Parquet lets go of");

    await s.focus(first.title);
    await waitForBorderOn(s, first.id, "around the managed window once it has the focus");
  });
});

test("focus border: hidden on the lock screen", async (t) => {
  await withSession(t, {}, async (s) => {
    const [window] = await openInTurn(s, 1);
    await waitForBorderOn(s, window.id, "around the window");
    await s.lock();
    await waitForNoBorder(s, "no border while locked");
    await s.unlock();
    await waitForBorderOn(s, window.id, "the border back after unlocking");
  });
});

test("focus border: the setting turns it off and on", async (t) => {
  await withSession(t, {}, async (s) => {
    const [window] = await openInTurn(s, 1);
    await waitForBorderOn(s, window.id, "on by default");

    await s.setSetting("show-focus-border", "b", false);
    await waitForNoBorder(s, "no border with the setting off");
    assert.equal(await borderActors(s), 0, "its actor destroyed");

    await s.setSetting("show-focus-border", "b", true);
    await waitForBorderOn(s, window.id, "the border back with the setting on");
  });
});

test("focus border: nothing is left after disable", async (t) => {
  await withSession(t, {}, async (s) => {
    const [window] = await openInTurn(s, 1);
    await waitForBorderOn(s, window.id, "around the window");

    await s.eval(`Main.extensionManager.disableExtension("${UUID}")`);
    await s.waitFor(
      () => s.extensionState(),
      (st) => st !== 1,
      { what: "the extension disabled" },
    );
    assert.equal(await borderActors(s), 0, "no border actor left");

    await s.eval(`Main.extensionManager.enableExtension("${UUID}")`);
    await s.waitFor(
      () => s.extensionState(),
      (st) => st === 1,
      { what: "the extension enabled" },
    );
    await waitForBorderOn(s, window.id, "the border back after enabling");
  });
});
