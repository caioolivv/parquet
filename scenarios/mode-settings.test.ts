// SPDX-License-Identifier: GPL-3.0-or-later

// Each screen starts in the mode the configuration gives it, the
// default or an override for its workspace and monitor connector, and takes
// it again when that configuration changes. A mode set by shortcut on a
// screen whose configuration did not change stays.

import assert from "node:assert/strict";
import { test } from "node:test";

import { rect } from "./lib/assert.js";
import { type Session, type WindowState, withSession } from "./lib/session.js";
import { openInTurn } from "./lib/steps.js";

type Key = { workspace: number; monitor: number };

const frames = (ws: WindowState[]): string =>
  [...ws]
    .sort((a, b) => a.id - b.id)
    .map((w) => `${w.id}:${rect(w.frame)}`)
    .join(" ");

const keys = (list: Key[] | undefined): string =>
  (list ?? [])
    .map((k) => `${k.workspace}:${k.monitor}`)
    .sort()
    .join(" ");

async function noTilingIs(s: Session, expected: string): Promise<void> {
  await s.waitFor(
    () => s.snapshot(),
    (snap) => keys(snap.noTiling) === expected,
    {
      what: `tiling off on [${expected}]`,
    },
  );
}

const overrides = (s: Session, value: Array<[number, string, string]>): Promise<void> =>
  s.setSetting("layout-mode-overrides", "a(iss)", value);

test("mode settings: a new workspace takes the mode configured for it", async (t) => {
  await withSession(t, {}, async (s) => {
    const count = await s.eval<number>("global.workspace_manager.get_n_workspaces()");
    await overrides(s, [[count, "", "none"]]);
    s.spawn("1", "0", "1");
    await s.waitForWindows(1);
    await s.settled();
    await noTilingIs(s, "");
    await s.eval("global.workspace_manager.append_new_workspace(false, global.get_current_time()); 0");
    await noTilingIs(s, `${count}:0`);
  });
});

test("mode settings: changing an override switches only the screens it names", async (t) => {
  await withSession(t, { monitors: 2 }, async (s) => {
    s.spawn("2", "100", "1");
    await s.waitForWindows(2);
    const tiled = await s.settled();

    // Monitor 1 (Meta-1): its windows, none, are left alone, and monitor 0
    // keeps its tiles.
    await overrides(s, [[0, "Meta-1", "none"]]);
    await noTilingIs(s, "0:1");
    assert.equal(frames(await s.settled()), frames(tiled));

    // Moved to Meta-0: monitor 0 scatters, and monitor 1 tiles again.
    await overrides(s, [[0, "Meta-0", "none"]]);
    await noTilingIs(s, "0:0");
    await s.waitFor(
      () => s.settled(),
      (ws) => frames(ws) !== frames(tiled),
      { what: "the windows scattered" },
    );

    // Tiling back on by shortcut stays, through a change that does not
    // concern this screen.
    await s.keys("Shift_L", "Super_L", "t");
    await noTilingIs(s, "");
    await overrides(s, [
      [0, "Meta-0", "none"],
      [1, "", "focus"],
    ]);
    const mark = s.logMark();
    await s.setSetting("gap-inner", "i", 9);
    await s.waitForLog(/relayout/, mark);
    await noTilingIs(s, "");
  });
});

test("mode settings: a screen configured for focus mode enters it once it has two windows", async (t) => {
  await withSession(t, {}, async (s) => {
    s.spawn("1", "0", "1");
    await s.waitForWindows(1);
    await s.settled();
    const mark = s.logMark();
    await s.setSetting("default-layout-mode", "s", "focus");
    await s.waitForLog(/focus mode wanted: workspace 0 monitor 0/, mark);
    assert.equal((await s.snapshot()).focusMode?.length ?? 0, 0);

    s.spawn("1", "0", "1");
    await s.waitFor(
      () => s.snapshot(),
      (snap) => (snap.focusMode ?? []).some((f) => f.workspace === 0),
      {
        what: "focus mode on workspace 0",
      },
    );
  });
});

const focusScreens = async (s: Session): Promise<string> =>
  (await s.snapshot()).focusMode?.map((f) => `${f.workspace}:${f.monitor}`).join(" ") ?? "";

async function focusIs(s: Session, expected: string): Promise<void> {
  await s.waitFor(
    () => focusScreens(s),
    (screens) => screens === expected,
    {
      what: `focus mode on [${expected}]`,
    },
  );
}

test("mode settings: a mode changed while locked is applied over the focus mode restored on unlock", async (t) => {
  await withSession(t, {}, async (s) => {
    s.spawn("2", "100", "1");
    await s.waitForWindows(2);
    await s.settled();
    await overrides(s, [[0, "", "focus"]]);
    await focusIs(s, "0:0");

    await s.lock();
    await overrides(s, [[0, "", "none"]]);
    await s.unlock();
    await noTilingIs(s, "0:0");
    await focusIs(s, "");

    await overrides(s, [[0, "", "focus"]]);
    await focusIs(s, "0:0");
    await s.lock();
    await overrides(s, [[0, "", "tiling"]]);
    const mark = s.logMark();
    await s.unlock();
    await s.waitForLog(/mode focus -> tiling/, mark);
    await focusIs(s, "");
  });
});

test("mode settings: a monitor that moves to another index keeps its configured mode", async (t) => {
  await withSession(t, { monitors: 2 }, async (s) => {
    await overrides(s, [[0, "Meta-1", "none"]]);
    await noTilingIs(s, "0:1");

    await s.applyMonitors([{ x: 0, y: 0, primary: true, connector: "Meta-1" }]);
    await s.waitFor(
      () => s.monitorCount(),
      (n) => n === 1,
      { what: "one monitor" },
    );
    await noTilingIs(s, "0:0");

    await s.applyMonitors([
      { x: 0, y: 0, primary: true, connector: "Meta-0" },
      { x: 1920, y: 0, primary: false, connector: "Meta-1" },
    ]);
    await s.waitFor(
      () => s.monitorCount(),
      (n) => n === 2,
      { what: "both monitors" },
    );
    await noTilingIs(s, "0:1");
  });
});

test("mode settings: a screen set to focus mode goes back into it when it has two windows again", async (t) => {
  await withSession(t, {}, async (s) => {
    await s.setSetting("default-layout-mode", "s", "focus");
    s.spawn("2", "100", "1");
    const [first] = await s.waitForWindows(2);
    await focusIs(s, "0:0");

    await s.closeWindow(first.id);
    await focusIs(s, "");
    s.spawn("1", "0", "1");
    await focusIs(s, "0:0");

    // Turned off by hand, it stays off.
    await s.keys("Shift_L", "Super_L", "f");
    await focusIs(s, "");
    const mark = s.logMark();
    s.spawn("1", "0", "1");
    await s.waitForWindows(3);
    await s.settled();
    await s.waitForLog(/relayout/, mark);
    assert.equal(await focusScreens(s), "");
  });
});

test("mode settings: unplugging a monitor keeps the focus mode turned on by shortcut on the other", async (t) => {
  await withSession(t, { monitors: 2 }, async (s) => {
    s.spawn("2", "100", "1");
    await s.waitForWindows(2);
    // One at a time, each once the last relayout has landed: a resize still in
    // flight would pull a window just moved back to the first monitor.
    let moved = await s.settled();
    for (const { id } of moved) {
      await s.eval(`global.get_window_actors().map(a => a.meta_window)
        .find(w => Number(w.get_id()) === ${id}).move_to_monitor(1); 0`);
      moved = await s.waitFor(
        () => s.settled(),
        (ws) => ws.find((w) => w.id === id)!.monitor === 1,
        {
          what: `window ${id} on monitor 1`,
        },
      );
    }
    await s.focus(moved[0].title);
    await s.keys("Shift_L", "Super_L", "f");
    await focusIs(s, "0:1");

    // Meta-0 goes away, so Meta-1 moves to index 0. Its configured mode is
    // the default, tiling, which nobody chose for it.
    await s.applyMonitors([{ x: 0, y: 0, primary: true, connector: "Meta-1" }]);
    await s.waitFor(
      () => s.monitorCount(),
      (n) => n === 1,
      { what: "one monitor" },
    );
    await s.settled();
    await focusIs(s, "0:0");

    // Plugged back, it does not stay behind on the other monitor.
    await s.applyMonitors([
      { x: 0, y: 0, primary: true, connector: "Meta-0" },
      { x: 1920, y: 0, primary: false, connector: "Meta-1" },
    ]);
    await s.waitFor(
      () => s.monitorCount(),
      (n) => n === 2,
      { what: "both monitors" },
    );
    await s.settled();
    await focusIs(s, "");
  });
});

// The press on the title bar focuses the window, which enters the wanted
// focus mode before the drag begins.
test(
  "mode settings: a title bar drag on a screen waiting for focus mode completes",
  { todo: "known failure, tracked by #83" },
  async (t) => {
    await withSession(t, { monitors: 2 }, async (s) => {
      const spawned = await openInTurn(s, 4);
      for (const w of spawned.slice(2)) {
        await s.eval(`global.get_window_actors().map(a => a.meta_window)
          .find(w => Number(w.get_id()) === ${w.id}).move_to_monitor(1); 0`);
      }
      const all = await s.waitFor(
        () => s.settled(),
        (ws) => ws.filter((w) => w.monitor === 1).length === 2,
        {
          what: "two windows on monitor 1",
        },
      );
      await s.focus(all.find((w) => w.monitor === 0)!.title);
      await s.setSetting("default-layout-mode", "s", "focus");
      await focusIs(s, "0:0");

      const [left, right] = (await s.settled())
        .filter((w) => w.monitor === 1)
        .sort((a, b) => a.frame.x - b.frame.x);
      // The drag's pointer starts at (0, 0): take it below the top bar first.
      // See docs/mutter.md, "Workspaces and monitors".
      await s.eval(`const C = imports.gi.Clutter, G = imports.gi.GLib;
        global._testPtr ??= global.stage.context.get_backend().get_default_seat()
          .create_virtual_device(C.InputDeviceType.POINTER_DEVICE);
        global._testPtr.notify_absolute_motion(G.get_monotonic_time(), 100, 500);
        global._testPtr.notify_absolute_motion(G.get_monotonic_time(), 2880, 500); 0`);
      await s.waitFor(
        () => s.eval<number[]>("global.get_pointer()"),
        ([x]) => x >= 1920,
        {
          what: "the pointer on monitor 1",
        },
      );
      const mark = s.logMark();
      await s.drag(
        right.id,
        [right.frame.x + right.frame.width / 2, right.frame.y + 20],
        [left.frame.x + left.frame.width / 2, left.frame.y + left.frame.height / 2],
      );
      await s.waitForLog(/drag end: .* -> swap/, mark);
    });
  },
);
