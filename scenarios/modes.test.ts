// SPDX-License-Identifier: GPL-3.0-or-later

// Each workspace and monitor is tiled, in focus mode, or has tiling
// turned off, which scatters its windows around the center and leaves them to
// the user until tiling comes back.

import assert from "node:assert/strict";
import { test } from "node:test";

import { rect } from "./lib/assert.js";
import { checkInvariants } from "./lib/invariants.js";
import { type Rect, type Session, type WindowState, withSession } from "./lib/session.js";
import { openInTurn } from "./lib/steps.js";

const toggleOff = (s: Session): Promise<void> => s.keys("Shift_L", "Super_L", "t");
const toggleFocus = (s: Session): Promise<void> => s.keys("Shift_L", "Super_L", "f");

const meta = (id: number): string =>
  `global.get_window_actors().map(a => a.meta_window).find(w => w.get_id() === ${id})`;

const frames = (ws: WindowState[]): string =>
  [...ws]
    .sort((a, b) => a.id - b.id)
    .map((w) => `${w.id}:${rect(w.frame)}`)
    .join(" ");

const centered = (r: Rect, area: Rect): boolean =>
  Math.abs(r.x + r.width / 2 - (area.x + area.width / 2)) <= 2 &&
  Math.abs(r.y + r.height / 2 - (area.y + area.height / 2)) <= 2;

const inside = (a: Rect, b: Rect): boolean =>
  a.x >= b.x && a.y >= b.y && a.x + a.width <= b.x + b.width && a.y + a.height <= b.y + b.height;

const shown = (w: WindowState): boolean => w.actor !== null && w.actor.visible && w.actor.opacity === 255;

async function modeIs(s: Session, mode: "tiling" | "none" | "focus"): Promise<void> {
  await s.waitFor(
    () => s.snapshot(),
    (snap) =>
      (snap.noTiling?.length ?? 0) === (mode === "none" ? 1 : 0) &&
      (snap.focusMode?.length ?? 0) === (mode === "focus" ? 1 : 0),
    { what: `the mode to be ${mode}` },
  );
}

test("modes: turning tiling off scatters the windows, and back on restores the layout", async (t) => {
  await withSession(t, {}, async (s) => {
    const [first] = (await openInTurn(s, 3)).sort((a, b) => a.frame.x - b.frame.x);
    await s.focus(first.title);
    // A stack, whose hidden member has to come out with the rest.
    await s.keys("Shift_L", "Alt_L", "Super_L", "l");
    await s.waitFor(
      () => s.settled(),
      (ws) => ws.some((w) => !w.actor?.visible),
      { what: "a stack" },
    );
    const tiled = await s.settled();
    const tree = JSON.stringify((await s.snapshot()).trees);

    await toggleOff(s);
    await modeIs(s, "none");
    const [{ workArea }] = await s.monitors();
    const scattered = await s.waitFor(
      () => s.settled(),
      (ws) => ws.every(shown) && centered(ws.find((w) => w.id === first.id)!.frame, workArea),
      { what: "every window shown, the focused one in the middle" },
    );
    assert.ok(
      scattered.every((w) => inside(w.frame, workArea)),
      frames(scattered),
    );
    assert.equal(new Set(scattered.map((w) => `${w.frame.x},${w.frame.y}`)).size, 3, frames(scattered));
    assert.equal(JSON.stringify((await s.snapshot()).trees), tree);

    // A new window opens where Mutter puts it, and layout commands do nothing.
    s.spawn("1", "0", "1");
    const opened = await s.waitFor(
      () => s.settled(),
      (ws) => ws.length === 4 && ws.every(shown),
      { what: "the new window on screen" },
    );
    const mark = s.logMark();
    await s.keys("Super_L", "Alt_L", "h");
    await s.waitForLog(/move: ignored, tiling is off/, mark);
    assert.equal(frames(await s.settled()), frames(opened));
    assert.deepEqual(await checkInvariants(s), []);

    // Un-maximizing by hand goes back where the window was, not to a tile.
    const before = opened.find((w) => w.id === first.id)!;
    await s.eval(`${meta(first.id)}.maximize(); 0`);
    await s.waitFor(
      () => s.settled(),
      (ws) => ws.find((w) => w.id === first.id)!.maximized,
      { what: "maximized" },
    );
    const unmaximized = s.logMark();
    await s.eval(`${meta(first.id)}.unmaximize(); 0`);
    // Not taken over for a tile.
    await s.waitForLog(/shell effect kept \(not tiled\)/, unmaximized);
    await s.waitFor(
      () => s.settled(),
      (ws) => rect(ws.find((w) => w.id === first.id)!.frame) === rect(before.frame),
      { what: "the window back where it was" },
    );

    // Dragged by hand, a window stays where it is left.
    await s.focus(before.title);
    const grab: [number, number] = [before.frame.x + before.frame.width / 2, before.frame.y + 10];
    const untouched = JSON.stringify((await s.snapshot()).trees);
    await s.drag(first.id, grab, [grab[0] - 200, grab[1] + 100]);
    const dragged = await s.waitFor(
      () => s.settled(),
      (ws) => ws.find((w) => w.id === first.id)!.frame.x < before.frame.x - 100,
      { what: "the window moved" },
    );
    assert.equal(frames(await s.settled()), frames(dragged));
    assert.equal(JSON.stringify((await s.snapshot()).trees), untouched);

    await toggleOff(s);
    await modeIs(s, "tiling");
    const back = await s.settled();
    assert.deepEqual(await checkInvariants(s), []);
    // The stack is one again, and the window opened meanwhile has a tile.
    assert.equal(back.filter((w) => !w.actor?.visible).length, tiled.filter((w) => !w.actor?.visible).length);
  });
});

test("modes: each mode's shortcut switches from the other, and back to tiling", async (t) => {
  await withSession(t, {}, async (s) => {
    const tiled = frames(await openInTurn(s, 3));

    for (const [toggle, mode] of [
      [toggleFocus, "focus"],
      [toggleOff, "none"],
      [toggleFocus, "focus"],
      [toggleFocus, "tiling"],
    ] as const) {
      await toggle(s);
      await modeIs(s, mode);
      assert.deepEqual(await checkInvariants(s), []);
      if (mode === "none") assert.ok((await s.settled()).every(shown));
    }
    assert.equal(frames(await s.settled()), tiled);
  });
});

test("modes: drags onto and off a monitor with tiling off", async (t) => {
  await withSession(t, { monitors: 2 }, async (s) => {
    s.spawn("2", "100", "1");
    await s.waitForWindows(2);
    const [a, b] = (await s.settled()).sort((x, y) => x.frame.x - y.frame.x);
    const monitors = await s.monitors();
    // b goes to the other monitor, which then stops tiling.
    await s.focus(b.title);
    await s.keys("Super_L", "Alt_L", "l");
    await s.waitFor(
      () => s.settled(),
      (ws) => ws.find((w) => w.id === b.id)!.monitor !== b.monitor,
      { what: "b moved" },
    );
    await toggleOff(s);
    await modeIs(s, "none");

    await s.focus(a.title);
    const from = (await s.settled()).find((w) => w.id === a.id)!;
    const other = monitors[1 - from.monitor].geometry;
    await s.drag(
      a.id,
      [from.frame.x + from.frame.width / 2, from.frame.y + 10],
      [other.x + 500, other.y + 200],
    );
    const dropped = await s.waitFor(
      () => s.settled(),
      (ws) => ws.find((w) => w.id === a.id)!.monitor !== from.monitor,
      { what: "a on the other monitor" },
    );
    const landed = dropped.find((w) => w.id === a.id)!;
    // Where it was dropped, at the size it had: not on a tile of that monitor.
    assert.equal(`${landed.frame.width}x${landed.frame.height}`, `${from.frame.width}x${from.frame.height}`);
    assert.ok(landed.frame.x > from.frame.x + 1000, rect(landed.frame));
    assert.deepEqual(await checkInvariants(s), []);

    // Dragged back to the tiled monitor, it is floating, where it was dropped.
    const home = monitors[from.monitor].geometry;
    const drag = async (id: number, opts: { ctrl?: boolean } = {}): Promise<WindowState> => {
      const w = (await s.settled()).find((x) => x.id === id)!;
      await s.focus(w.title);
      await s.drag(id, [w.frame.x + w.frame.width / 2, w.frame.y + 10], [home.x + 960, home.y + 200], opts);
      return (
        await s.waitFor(
          () => s.settled(),
          (ws) => ws.find((x) => x.id === id)!.monitor === from.monitor,
          { what: "the window back on the tiled monitor" },
        )
      ).find((x) => x.id === id)!;
    };
    const floated = await drag(a.id);
    await s.waitFor(
      () => s.snapshot(),
      (snap) => snap.floating.some((f) => f.id === a.id),
      { what: "a floating" },
    );
    assert.equal(
      `${floated.frame.width}x${floated.frame.height}`,
      `${from.frame.width}x${from.frame.height}`,
    );
    assert.deepEqual(await checkInvariants(s), []);

    // With Ctrl it is tiled, as a floating window is.
    await drag(b.id, { ctrl: true });
    await s.waitFor(
      () => s.snapshot(),
      (snap) => snap.tiles.some((t) => t.id === b.id && t.monitor === from.monitor),
      { what: "b tiled" },
    );
    assert.deepEqual(await checkInvariants(s), []);
  });
});

const toSecondWorkspace = (s: Session, title: string): Promise<unknown> =>
  s.eval(`const wm = global.workspace_manager, t = global.get_current_time();
    if (wm.get_n_workspaces() < 2) wm.append_new_workspace(false, t);
    const w = global.get_window_actors().map(a => a.meta_window).find(w => w.get_title() === ${JSON.stringify(title)});
    w.change_workspace_by_index(1, false);
    wm.get_workspace_by_index(1).activate(t); 0`);

test("modes: a mode and its layout follow their workspace when an earlier one is removed", async (t) => {
  await withSession(t, {}, async (s) => {
    const [, b, c] = (await openInTurn(s, 3)).sort((x, y) => x.id - y.id);
    await toSecondWorkspace(s, b.title);
    await s.eval(`${meta(c.id)}.change_workspace_by_index(1, false); 0`);
    await s.waitFor(
      () => s.snapshot(),
      (snap) => snap.tiles.filter((x) => x.workspace === 1).length === 2,
      { what: "two windows on the second workspace" },
    );
    await s.focus(b.title);

    for (const [toggle, mode] of [
      [toggleOff, "none"],
      [toggleFocus, "focus"],
    ] as const) {
      await toggle(s);
      await modeIs(s, mode);
      // The first workspace goes, and Mutter moves its window to the next one.
      await s.eval(`const wm = global.workspace_manager;
        wm.remove_workspace(wm.get_workspace_by_index(0), global.get_current_time()); 0`);
      await s.waitFor(
        () => s.snapshot(),
        (snap) => (mode === "none" ? snap.noTiling : snap.focusMode)?.[0]?.workspace === 0,
        { what: `${mode} to follow its workspace` },
      );
      await toggle(s);
      await modeIs(s, "tiling");
      const snap = await s.snapshot();
      assert.equal(snap.tiles.filter((x) => x.workspace === 0).length, 3, JSON.stringify(snap.trees));
      assert.deepEqual(await checkInvariants(s), []);

      // Set up again for the next mode: one window alone on an earlier workspace.
      await s.eval(`const wm = global.workspace_manager, t = global.get_current_time();
        wm.append_new_workspace(false, t);
        for (const id of [${b.id}, ${c.id}]) {
          global.get_window_actors().map(a => a.meta_window).find(w => w.get_id() === id)
            .change_workspace_by_index(1, false);
        }
        wm.get_workspace_by_index(1).activate(t); 0`);
      await s.waitFor(
        () => s.snapshot(),
        (next) => next.tiles.filter((x) => x.workspace === 1).length === 2,
        { what: "two windows on the second workspace again" },
      );
      await s.focus(b.title);
    }
  });
});

test("modes: turning tiling off with nothing tiled leaves the next window where it opens", async (t) => {
  await withSession(t, {}, async (s) => {
    s.spawn("1", "0", "1");
    await s.waitForWindows(1);
    await s.settled();
    await s.keys("Super_L", "BackSpace");
    await s.waitFor(
      () => s.snapshot(),
      (snap) => snap.floating.length === 1,
      { what: "floating" },
    );
    const mark = s.logMark();
    await toggleOff(s);
    await modeIs(s, "none");
    s.spawn("1", "0", "1");
    const ws = await s.waitFor(
      () => s.settled(),
      (w) => w.length === 2 && w.every(shown),
      { what: "both shown" },
    );
    const opened = ws.sort((x, y) => x.id - y.id)[1];
    const [{ workArea }] = await s.monitors();
    assert.ok(!centered(opened.frame, workArea), `moved to the middle: ${rect(opened.frame)}`);
    assert.ok(!s.logSince(mark).some((l) => l.includes(`apply: 1 frames`)), "the new window was placed");
  });
});

test("modes: Ctrl tiles a window dragged off a monitor with tiling off, onto a tile", async (t) => {
  await withSession(t, { monitors: 2 }, async (s) => {
    const all = (await openInTurn(s, 3)).sort((x, y) => x.id - y.id);
    const home = all[0].monitor;
    const [target, edge, middle] = all;
    // Two go to the other monitor, which then stops tiling.
    for (const w of [edge, middle]) {
      await s.focus(w.title);
      await s.keys("Super_L", "Alt_L", "l");
      await s.waitFor(
        () => s.settled(),
        (ws) => ws.find((x) => x.id === w.id)!.monitor !== home,
        { what: `${w.title} moved` },
      );
    }
    await toggleOff(s);
    await modeIs(s, "none");

    const dragOnto = async (id: number, at: (r: Rect) => [number, number]): Promise<void> => {
      const ws = await s.settled();
      const w = ws.find((x) => x.id === id)!;
      await s.focus(w.title);
      await s.drag(
        id,
        [w.frame.x + w.frame.width / 2, w.frame.y + 10],
        at(ws.find((x) => x.id === target.id)!.frame),
        {
          ctrl: true,
        },
      );
      await s.waitFor(
        () => s.snapshot(),
        (snap) => snap.tiles.some((x) => x.id === id && x.monitor === home),
        { what: "the dragged window tiled" },
      );
      assert.deepEqual(await checkInvariants(s), []);
    };
    // Onto the right edge of the tile: beside it.
    await dragOnto(edge.id, (r) => [r.x + r.width - 40, r.y + r.height / 2]);
    // Onto the middle of the tile: into its stack.
    await dragOnto(middle.id, (r) => [r.x + r.width / 2, r.y + r.height / 2]);
    assert.ok(
      (await s.settled()).some((w) => !w.actor?.visible),
      "no stack",
    );
  });
});
