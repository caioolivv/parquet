// SPDX-License-Identifier: GPL-3.0-or-later

// The focused window has a ring in the accent color just outside its frame
// (#82). It moves with the focus and with the window, and is not drawn
// around a maximized or full-screen window, on a screen with tiling off,
// around a window Parquet does not manage (other than a dialog or a child with
// a frame of its own, #264), on the lock screen, with the setting off, or once the
// extension is disabled. A window a float rule floats
// as it opens has it at once (#234); of those scenarios, the ones without the
// focus, with tiling off and full screen pass without that fix, and guard what
// it must not change. Closing the focused window is covered paint by paint in
// focus-border-motion*.test.ts (#196, #218). At a fractional scale the ring's
// inner edge also covers one screen pixel of the window (#271).

import assert from "node:assert/strict";
import { test } from "node:test";

import type { Snapshot } from "../src/model/DebugSnapshot.js";
import { leafCounts } from "./lib/assert.js";
import { center, toggle, waitForCentered, waitForMode } from "./lib/focus.js";
import { setMutterSetting } from "./lib/mutter-settings.js";
import { frames } from "./lib/pick.js";
import { type Rect, type Session, UUID, withSession } from "./lib/session.js";
import { openInTurn } from "./lib/steps.js";

// The ring's width, in logical pixels.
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

// Whether the ring's inner edge is `overlap` logical pixels inside the frame on
// every side. The drawn extents are floats.
function covers(inner: Rect, frame: Rect, overlap: number): boolean {
  const close = (a: number, b: number): boolean => Math.abs(a - b) < 0.01;
  return (
    close(inner.x, frame.x + overlap) &&
    close(inner.y, frame.y + overlap) &&
    close(inner.width, frame.width - 2 * overlap) &&
    close(inner.height, frame.height - 2 * overlap)
  );
}

// Waits for the ring to be drawn just outside `id`'s frame, and returns it.
// At a scale of 1 or 2 its inner edge is the frame's.
async function waitForBorderOn(s: Session, id: number, what: string, overlap = 0): Promise<Border> {
  const read = async (): Promise<{ b: Border | null; frame: Rect | null }> => ({
    b: await border(s),
    frame: (await s.windows()).find((w) => w.id === id)?.frame ?? null,
  });
  const { b, frame } = await s.waitFor(
    read,
    ({ b, frame }) =>
      b !== null &&
      b.windowId === id &&
      b.mapped &&
      frame !== null &&
      sameRect(b.rect, ringAround(frame)) &&
      covers(b.inner, frame, overlap),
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

// Monitor 0 at `scales[0]`, and any further ones beside it.
async function setScales(s: Session, ...scales: number[]): Promise<void> {
  let x = 0;
  const logical = scales.map((scale, i) => {
    const monitor = { x, y: 0, scale, primary: i === 0, connector: `Meta-${i}` };
    x += Math.round(1920 / scale);
    return monitor;
  });
  await s.applyMonitors(logical);
  await s.waitFor(
    () => s.monitors(),
    (ms) => ms.every((m, i) => m.geometry.width === Math.round(1920 / scales[i])),
    { what: `the monitors at ${scales.join(" and ")}` },
  );
  await s.settled();
}

async function moveTo(s: Session, id: number, x: number, y: number): Promise<void> {
  await onWindow(s, id, `move_frame(true, ${x}, ${y})`);
  await s.waitFor(
    async () => (await s.windows()).find((w) => w.id === id)!.frame,
    (f) => f.x === x && f.y === y,
    { what: `the window at ${x},${y}` },
  );
}

for (const { client, flags } of [
  { client: "a client", flags: [] },
  { client: "a slow client", flags: ["--slow-commit", "200"] },
]) {
  test(`focus border: covers one screen pixel of ${client}'s window at a fractional scale`, async (t) => {
    await withSession(t, {}, async (s) => {
      await setScales(s, 5 / 3);
      const ws = await openInTurn(s, 2, flags);
      const [first, second] = ws.sort((a, b) => a.title.localeCompare(b.title));
      await waitForBorderOn(s, second.id, "over the tiled window's edge", 3 / 5);
      await s.focus(first.title);
      await waitForBorderOn(s, first.id, "over the edge of the window focused next", 3 / 5);
      await s.keys("Super_L", "Shift_L", "l");
      await s.settled();
      await waitForBorderOn(s, first.id, "over its edge after a swap", 3 / 5);

      await s.keys("Super_L", "BackSpace");
      await s.settled();
      // Each axis rounds by itself and repeats every three logical pixels.
      for (const offset of [0, 1, 2]) {
        await moveTo(s, first.id, 300 + offset, 100 + offset);
        await waitForBorderOn(s, first.id, `over the floating window's edge at +${offset}`, 3 / 5);
      }

      // The window keeps its size, so only the monitor says the scale changed.
      await setScales(s, 1);
      await waitForBorderOn(s, first.id, "outside the window at 100%");
      await setScales(s, 1.5);
      await waitForBorderOn(s, first.id, "over the window's edge at 150%", 2 / 3);
    });
  });
}

test("focus border: takes the scale of the monitor its window moves to", async (t) => {
  await withSession(t, { monitors: 2 }, async (s) => {
    await setScales(s, 1, 5 / 3);
    const [window] = await openInTurn(s, 1);
    await s.keys("Super_L", "BackSpace");
    await s.settled();
    const monitors = await s.monitors();
    for (const [monitor, overlap] of [
      [0, 0],
      [1, 3 / 5],
      [0, 0],
    ]) {
      const { x, y } = monitors[monitor].workArea;
      await moveTo(s, window.id, x + 100, y + 100);
      await waitForBorderOn(s, window.id, `on monitor ${monitor}`, overlap);
    }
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

test("focus border: none on an unmanaged window with no parent", async (t) => {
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
    // Parquet turns it off; a user can turn it back on.
    await setMutterSetting(s, "auto-maximize", true);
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

const PARENT = "test-dialog parent";
const CHILD = "test-dialog child";
const LATE_CHILD = "test-dialog child (late parent)";

// A parent window and, `at` ms later, its child (see spawn-windows.js).
function spawnChild(s: Session, mode = "nonmodal", at = 1000, ...more: string[]): void {
  s.spawn("--dialog", mode, "--maximize-at", "0", "--dialog-at", String(at), ...more);
}

async function waitForChild(s: Session, title = CHILD): Promise<{ parent: number; child: number }> {
  const [child] = await s.waitForWindows(1, title);
  const linked = await s.waitFor(
    () => s.window(child.title),
    (w) => w.transientFor !== null,
    { what: "the child to have its parent" },
  );
  return { parent: linked.transientFor!, child: child.id };
}

// The child, open with the focus and its border.
async function openChild(s: Session, mode = "nonmodal"): Promise<{ parent: number; child: number }> {
  spawnChild(s, mode);
  const ids = await waitForChild(s);
  await s.settled();
  await waitForBorderOn(s, ids.child, "around the child window");
  return ids;
}

async function setAttachDialogs(s: Session, on: boolean): Promise<void> {
  await s.eval(`new imports.gi.Gio.Settings({ schema_id: "org.gnome.mutter" })
    .set_boolean("attach-modal-dialogs", ${on}); 0`);
}

test("focus border: a child window has it, and its parent again once it closes", async (t) => {
  await withSession(t, {}, async (s) => {
    const { parent, child } = await openChild(s);
    assert.equal(await borderActors(s), 1, "one border");
    const snap = await s.snapshot();
    assert.ok(!leafCounts(snap).get(child), "the child is not tiled");

    await s.focus(PARENT);
    await waitForBorderOn(s, parent, "around the parent");
    await s.focus(CHILD);
    await waitForBorderOn(s, child, "around the child again");

    await s.closeWindow(child);
    await waitForBorderOn(s, parent, "around the parent once the child closed");
    assert.equal(await borderActors(s), 1, "still one border");
  });
});

test("focus border: follows a child window moved and resized by hand", async (t) => {
  await withSession(t, {}, async (s) => {
    const { child } = await openChild(s);
    const frame = async (): Promise<Rect> => (await s.window(CHILD)).frame;

    const before = await frame();
    const from = center(before);
    await s.drag(child, from, [from[0] + 200, from[1] + 120]);
    await s.waitFor(frame, (f) => f.x !== before.x && f.y !== before.y, { what: "the child moved" });
    await waitForBorderOn(s, child, "around the child where it was dropped");

    const moved = await frame();
    const corner: [number, number] = [moved.x + moved.width - 1, moved.y + moved.height - 1];
    await s.drag(child, corner, [corner[0] + 160, corner[1] + 90], { op: "RESIZING_SE" });
    await s.waitFor(frame, (f) => f.width > moved.width && f.height > moved.height, {
      what: "the child resized",
    });
    await waitForBorderOn(s, child, "around the child at its new size");
  });
});

test("focus border: none on a maximized or full-screen child window", async (t) => {
  await withSession(t, {}, async (s) => {
    const { child } = await openChild(s);
    await onWindow(s, child, "maximize()");
    await waitForNoBorder(s, "no border on the maximized child");
    await onWindow(s, child, "unmaximize()");
    await waitForBorderOn(s, child, "the border back once un-maximized");
    await onWindow(s, child, "make_fullscreen()");
    await waitForNoBorder(s, "no border on the full-screen child");
    await onWindow(s, child, "unmake_fullscreen()");
    await waitForBorderOn(s, child, "the border back once out of full screen");
  });
});

test("focus border: none on an attached dialog, and one on it detached", async (t) => {
  await withSession(t, {}, async (s) => {
    await setAttachDialogs(s, true);
    spawnChild(s, "modal", 1000, "--close-after", "3000");
    const { child } = await waitForChild(s);
    await s.settled();
    assert.equal(await s.focusedId(), child, "the dialog has the focus");
    await waitForNoBorder(s, "no border on an attached dialog");
  });
  await withSession(t, {}, async (s) => {
    await setAttachDialogs(s, false);
    await openChild(s, "modal");
  });
});

// Its parent comes after window-created, so it is tracked until its first
// frame finds the parent, which may be after it has the focus.
test("focus border: a child given its parent before its first frame has it", async (t) => {
  await withSession(t, {}, async (s) => {
    await setAttachDialogs(s, false);
    const mark = s.logMark();
    spawnChild(s, "late");
    const { child } = await waitForChild(s, LATE_CHILD);
    await s.waitForLog(/no longer tileable at first-frame/, mark);
    await s.settled();
    await waitForBorderOn(s, child, "around the child");
  });
});

test("focus border: a child of the portal has it, its parentless window does not", async (t) => {
  await withSession(t, {}, async (s) => {
    spawnChild(s, "nonmodal", 2000, "--app-id", "xdg-desktop-portal");
    const [parent] = await s.waitForWindows(1, PARENT);
    await s.settled();
    await s.focus(PARENT);
    assert.equal(await border(s), null, "no border on the portal's parentless window");
    const ids = await waitForChild(s);
    assert.equal(ids.parent, parent.id);
    await s.settled();
    await waitForBorderOn(s, ids.child, "around the portal's child");
  });
});

test("focus border: none on a child window on a screen with tiling off", async (t) => {
  await withSession(t, {}, async (s) => {
    spawnChild(s, "nonmodal", 4000);
    await s.waitForWindows(1, PARENT);
    await s.settled();
    await s.keys("Shift_L", "Super_L", "t");
    await waitForNoBorder(s, "no border with tiling off");
    const { child } = await waitForChild(s);
    await s.settled();
    assert.equal(await s.focusedId(), child);
    assert.equal(await border(s), null, "no border on the child with tiling off");

    // The shortcut needs a managed window focused.
    await s.focus(PARENT);
    await s.keys("Shift_L", "Super_L", "t");
    await s.waitFor(
      () => s.snapshot(),
      (snap) => (snap.noTiling?.length ?? 0) === 0,
      { what: "tiling on" },
    );
    await s.focus(CHILD);
    await waitForBorderOn(s, child, "around the child with tiling on");
  });
});

test("focus border: a child window moved to a screen with tiling off loses it", async (t) => {
  await withSession(t, { monitors: 2 }, async (s) => {
    const { child } = await openChild(s);
    const monitors = await s.monitors();
    const from = await s.eval<number>("global.display.focus_window.get_monitor()");
    await s.eval(`global.display.focus_window.move_to_monitor(${1 - from}); 0`);
    await waitForBorderOn(s, child, "around the child on the other screen");
    // The shortcut needs a managed window focused: the parent, moved to that screen.
    await s.focus(PARENT);
    await s.eval(`global.display.focus_window.move_to_monitor(${1 - from}); 0`);
    await s.settled();
    await s.keys("Shift_L", "Super_L", "t");
    await s.focus(CHILD);
    await waitForNoBorder(s, "no border with that screen's tiling off");

    const there = (await s.window(CHILD)).frame;
    const home = monitors[from].workArea;
    await s.eval(`global.display.focus_window.move_frame(true, ${home.x + 50}, ${home.y + 50}); 0`);
    await waitForBorderOn(s, child, "the border back on the tiled screen");
    await s.eval(`global.display.focus_window.move_frame(true, ${there.x}, ${there.y}); 0`);
    await waitForNoBorder(s, "no border moved back onto the screen with tiling off");
  });
});

test("focus border: a child window's is hidden in the overview and on the lock screen", async (t) => {
  await withSession(t, {}, async (s) => {
    const { child } = await openChild(s);
    await s.eval("Main.overview.show(); 0");
    await s.waitFor(
      () => s.eval<boolean>("Main.overview.visible && !Main.overview.animationInProgress"),
      (shown) => shown,
      { what: "overview shown" },
    );
    assert.ok(!(await border(s))?.mapped, "the border is not drawn in the overview");
    await s.eval("Main.overview.hide(); 0");
    await waitForBorderOn(s, child, "the border back after the overview");

    await s.lock();
    await waitForNoBorder(s, "no border while locked");
    await s.unlock();
    await waitForBorderOn(s, child, "the border back after unlocking");
  });
});

test("focus border: a child window keeps it through a workspace switch", async (t) => {
  await withSession(t, {}, async (s) => {
    const { child } = await openChild(s);
    const activate = (index: number): Promise<unknown> =>
      s.eval(`global.workspace_manager.get_workspace_by_index(${index})
        .activate(global.get_current_time()); 0`);
    await activate(1);
    await waitForNoBorder(s, "no border on the empty workspace");
    await activate(0);
    await waitForBorderOn(s, child, "around the child back on its workspace");
  });
});

test("focus border: a child of a stacked window has it, then the parent", async (t) => {
  await withSession(t, {}, async (s) => {
    const [, member] = (await openInTurn(s, 2)).sort((a, b) => a.title.localeCompare(b.title));
    spawnChild(s, "nonmodal", 5000);
    const [parent] = await s.waitForWindows(1, PARENT);
    await s.settled();
    await s.focus(PARENT);
    await s.keys("Super_L", "Shift_L", "Alt_L", "k");
    await s.waitFor(
      () => s.stackThumbnails(),
      (tabs) => tabs.length === 2,
      { what: "the parent stacked" },
    );
    const { child } = await waitForChild(s);
    await s.settled();
    await waitForBorderOn(s, child, "around the child over the stack");
    await s.focus(member.title);
    await waitForBorderOn(s, member.id, "around the other member");
    // Focusing the dialog of a hidden member shows that member.
    await s.focus(CHILD);
    await waitForBorderOn(s, child, "around the child of the member shown again");
    await s.closeWindow(child);
    await waitForBorderOn(s, parent.id, "around the parent in its stack");
  });
});

test("focus border: a child of a thumbnail's window has it, then the parent", async (t) => {
  await withSession(t, {}, async (s) => {
    const [other] = await openInTurn(s, 1);
    const { parent, child } = await openChild(s);
    // The shortcut needs a managed window focused.
    await s.focus(PARENT);
    await toggle(s);
    await waitForMode(s, true);
    await s.focus(other.title);
    await waitForCentered(s, other.id);
    await waitForBorderOn(s, other.id, "around the centered window");
    await s.focus(CHILD);
    await waitForCentered(s, parent);
    await s.settled();
    await waitForBorderOn(s, child, "around the child over its centered parent");
    await s.closeWindow(child);
    await s.settled();
    await waitForBorderOn(s, parent, "around the centered parent");
  });
});

test("focus border: nothing is left after disable with a child window focused", async (t) => {
  await withSession(t, {}, async (s) => {
    const { parent, child } = await openChild(s);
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
    await waitForBorderOn(s, child, "around the child after enabling");
    await s.closeWindow(child);
    await waitForBorderOn(s, parent, "around the parent");
  });
});

// An extension's preferences opened from Extension Manager: a modal dialog with
// no parent, so it is not managed.
test("focus border: preferences opened with no parent have it", async (t) => {
  await withSession(t, {}, async (s) => {
    await openInTurn(s, 2);
    await s.eval(`Main.extensionManager.openExtensionPrefs("${UUID}", "", {}); 0`);
    const id = await s.waitFor(
      () =>
        s.eval<number | null>(`(() => {
          const w = global.display.focus_window;
          return w?.get_wm_class() === "org.gnome.Shell.Extensions" && !w.get_transient_for()
            ? Number(w.get_id()) : null;
        })()`),
      (w) => w !== null,
      { what: "the preferences, with no parent, to have the focus", timeoutMs: 15_000 },
    );
    assert.ok(id !== null);
    await s.settled();
    await waitForBorderOn(s, id, "around the preferences");
    assert.equal(await borderActors(s), 1, "one border");
    assert.ok(!leafCounts(await s.snapshot()).get(id), "the preferences are not tiled");

    const frame = async (): Promise<Rect> => (await s.windows()).find((w) => w.id === id)!.frame;
    const before = await frame();
    const from = center(before);
    await s.drag(id, from, [from[0] + 200, from[1] + 120]);
    await s.waitFor(frame, (f) => f.x !== before.x && f.y !== before.y, {
      what: "the preferences moved",
    });
    await waitForBorderOn(s, id, "around the preferences where they were dropped");

    // The shortcut acts on a focused window Parquet manages.
    const toggleTiling = async (): Promise<void> => {
      await s.focus("test-window r1 w1");
      await s.keys("Shift_L", "Super_L", "t");
      await s.settled();
      await onWindow(s, id, "activate(global.get_current_time())");
      await s.waitFor(
        () => s.focusedId(),
        (focused) => focused === id,
        { what: "the preferences to have the focus again" },
      );
      await s.settled();
    };
    await toggleTiling();
    assert.equal((await s.snapshot()).noTiling?.length, 1, "tiling off");
    assert.equal(await border(s), null, "no border on the preferences with tiling off");
    await toggleTiling();
    await waitForBorderOn(s, id, "the border back with tiling on");

    // The welcome slides, up by now, would take the close request.
    await s.keys("Escape");
    await frames(s, 30);
    await s.closeWindow(id);
    await s.settled();
    const focused = await s.focusedId();
    assert.ok(focused !== null && leafCounts(await s.snapshot()).get(focused), "a tiled window");
    await waitForBorderOn(s, focused, "around the tiled window once the preferences closed");
  });
});
