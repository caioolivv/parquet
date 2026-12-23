// SPDX-License-Identifier: GPL-3.0-or-later

// The focused window has a ring in the accent color just outside its frame
// (#82). It moves with the focus and with the window, and is not drawn
// around a maximized or full-screen window, on a screen with tiling off,
// around a window Parquet does not manage, on the lock screen, with the
// setting off, or once the extension is disabled. A window a float rule floats
// as it opens has it at once (#234); of those scenarios, the ones without the
// focus, with tiling off and full screen pass without that fix, and guard what
// it must not change. Closing the focused window is covered paint by paint in
// focus-border-motion*.test.ts (#196, #218).

import assert from "node:assert/strict";
import { test } from "node:test";

import type { Snapshot } from "../src/model/DebugSnapshot.js";
import { toggle, waitForMode } from "./lib/focus.js";
import { type Rect, type Session, UUID, withSession } from "./lib/session.js";
import { openInTurn } from "./lib/steps.js";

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
    const [first] = await openInTurn(s, 1);
    await waitForBorderOn(s, first.id, "around the focused window");

    // The built-in list is left alone.
    s.spawn("1", "0", "1", "--app-id", "xdg-desktop-portal", "--first-index", "2");
    await s.waitForWindows(2);
    await s.settled();
    await s.focus("test-window r1 w2");
    await waitForNoBorder(s, "no border on a window Parquet does not manage");

    await s.focus(first.title);
    await waitForBorderOn(s, first.id, "around the managed window once it has the focus");
  });
});

const APP_ID = "org.example.FloatsOnOpen";

async function setFloatRule(s: Session, rule: string): Promise<void> {
  await s.setSetting("float-list-wm-classes", "as", [rule]);
}

async function waitForFloating(s: Session, id: number): Promise<void> {
  await s.waitFor(
    () => s.snapshot(),
    (snap) => snap.floating.some((f) => f.id === id),
    { what: "the new window floating" },
  );
}

test("focus border: a window an app rule floats as it opens has it at once", async (t) => {
  await withSession(t, {}, async (s) => {
    await setFloatRule(s, APP_ID);
    s.spawn("1", "0", "1", "--app-id", APP_ID);
    const [added] = await s.waitForWindows(1);
    await s.settled();
    await waitForBorderOn(s, added.id, "around the window as it opened");
    await waitForFloating(s, added.id);
  });
});

test("focus border: a window a title rule floats as it opens has it at once", async (t) => {
  await withSession(t, {}, async (s) => {
    await setFloatRule(s, ":test-window r1 w2");
    const [first] = await openInTurn(s, 1);
    await waitForBorderOn(s, first.id, "around the tiled window");
    s.spawn("1", "0", "1", "--first-index", "2");
    const added = (await s.waitForWindows(2)).find((w) => w.id !== first.id)!;
    await s.settled();
    await waitForBorderOn(s, added.id, "around the window as it opened");
    await waitForFloating(s, added.id);
  });
});

test("focus border: a window floated as it opens without the focus does not take it", async (t) => {
  await withSession(t, {}, async (s) => {
    await setFloatRule(s, ":test-window r1 w2");
    const [first] = await openInTurn(s, 1);
    await waitForBorderOn(s, first.id, "around the focused window");
    await s.eval(`const Gio = imports.gi.Gio;
      new Gio.Settings({ schema_id: "org.gnome.desktop.wm.preferences" })
        .set_string("focus-new-windows", "strict"); 0`);
    s.spawn("1", "0", "1", "--first-index", "2");
    const added = (await s.waitForWindows(2)).find((w) => w.id !== first.id)!;
    await waitForFloating(s, added.id);
    await s.settled();
    assert.equal(await s.focusedId(), first.id, "the focus stayed");
    await waitForBorderOn(s, first.id, "still around the focused window");
  });
});

test("focus border: a window floated as it opens in focus mode has it", async (t) => {
  await withSession(t, {}, async (s) => {
    await setFloatRule(s, ":test-window r1 w3");
    await openInTurn(s, 2);
    await toggle(s);
    await waitForMode(s, true);
    await s.settled();
    s.spawn("1", "0", "1", "--first-index", "3");
    const added = (await s.waitForWindows(3)).find((w) => w.title === "test-window r1 w3")!;
    await waitForFloating(s, added.id);
    await s.settled();
    await waitForBorderOn(s, added.id, "around the floating window in focus mode");
  });
});

test("focus border: none on a window floated as it opens with tiling off", async (t) => {
  await withSession(t, {}, async (s) => {
    await setFloatRule(s, ":test-window r1 w2");
    const [first] = await openInTurn(s, 1);
    await s.keys("Shift_L", "Super_L", "t");
    await waitForNoBorder(s, "no border with tiling off");
    s.spawn("1", "0", "1", "--first-index", "2");
    const added = (await s.waitForWindows(2)).find((w) => w.id !== first.id)!;
    await waitForFloating(s, added.id);
    await s.settled();
    assert.equal(await s.focusedId(), added.id);
    assert.equal(await border(s), null, "no border on a screen with tiling off");
  });
});

test("focus border: a window floated as it opens full screen has it once out", async (t) => {
  await withSession(t, {}, async (s) => {
    await setFloatRule(s, APP_ID);
    s.spawn("1", "0", "1", "--app-id", APP_ID, "--fullscreen");
    const [added] = await s.waitForWindows(1);
    await waitForFloating(s, added.id);
    await s.settled();
    assert.equal(await border(s), null, "no border on the full-screen window");
    await onWindow(s, added.id, "unmake_fullscreen()");
    await waitForBorderOn(s, added.id, "the border once out of full screen");
  });
});

test("focus border: a window floated as it opens maximized has it", async (t) => {
  await withSession(t, {}, async (s) => {
    await setFloatRule(s, APP_ID);
    // Over 80% of the work area: Mutter maximizes it before its first frame.
    s.spawn("1", "0", "1", "--app-id", APP_ID, "--size", "1800x1000");
    const [added] = await s.waitForWindows(1);
    await waitForFloating(s, added.id);
    await s.settled();
    await waitForBorderOn(s, added.id, "around the window once it is floating");
  });
});

test("focus border: a window floated as it opens in the overview has it after", async (t) => {
  await withSession(t, {}, async (s) => {
    await setFloatRule(s, APP_ID);
    await s.eval("Main.overview.show(); 0");
    await s.waitFor(
      () => s.eval<boolean>("Main.overview.visible && !Main.overview.animationInProgress"),
      (shown) => shown,
      { what: "overview shown" },
    );
    s.spawn("1", "0", "1", "--app-id", APP_ID);
    const [added] = await s.waitForWindows(1);
    assert.ok(!(await border(s))?.mapped, "the border is not drawn in the overview");
    // It has its first frame, and so is added, once the overview closes.
    await s.eval("Main.overview.hide(); 0");
    await waitForFloating(s, added.id);
    await s.settled();
    await waitForBorderOn(s, added.id, "the border after the overview");
  });
});

test("focus border: hidden in the overview", async (t) => {
  await withSession(t, {}, async (s) => {
    const [window] = await openInTurn(s, 1);
    await waitForBorderOn(s, window.id, "around the window");

    await s.eval("Main.overview.show(); 0");
    await s.waitFor(
      () => s.eval<boolean>("Main.overview.visible && !Main.overview.animationInProgress"),
      (shown) => shown,
      { what: "overview shown" },
    );
    assert.ok(!(await border(s))?.mapped, "the border is not drawn in the overview");

    await s.eval("Main.overview.hide(); 0");
    await waitForBorderOn(s, window.id, "the border back after the overview");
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
