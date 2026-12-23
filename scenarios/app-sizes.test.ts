// SPDX-License-Identifier: GPL-3.0-or-later

// Which windows are pre-sized, and what becomes of the size their apps
// picked. Each case says whether it also passes without pre-sizing, which
// opens every window at its own size.

import assert from "node:assert/strict";
import { test } from "node:test";

import { assertFramesMatchTiles, rect } from "./lib/assert.js";
import { type Rect, type Session, UUID, type WindowState, withSession } from "./lib/session.js";
import { openInTurn } from "./lib/steps.js";

const size = (r: Rect): string => `${r.width}x${r.height}`;

async function openOne(s: Session, ...args: string[]): Promise<WindowState> {
  const before = new Set((await s.windows()).map((w) => w.id));
  s.spawn("1", "0", "1", ...args);
  await s.waitFor(
    () => s.windows(),
    (ws) => ws.length > before.size,
    { what: "the new window" },
  );
  return (await s.settled()).find((w) => !before.has(w.id))!;
}

async function float(s: Session, win: WindowState): Promise<Rect> {
  await s.eval(`global.get_window_actors().map(a => a.meta_window)
    .find(w => w.get_id() === ${win.id}).activate(global.get_current_time()); 0`);
  await s.waitFor(
    () => s.focusedId(),
    (id) => id === win.id,
    { what: "the window to have focus" },
  );
  await s.keys("Super_L", "BackSpace");
  await s.waitFor(
    () => s.snapshot(),
    (sn) => sn.floating.some((f) => f.id === win.id),
    { what: "it to float" },
  );
  return (await s.settled()).find((w) => w.id === win.id)!.frame;
}

const presized = (app: string): RegExp => new RegExp(`\\bpre-sized ${app.replaceAll(".", "\\.")} to`);

const savedSizes = (s: Session): Promise<string> =>
  s.eval<string>(`const GLib = imports.gi.GLib;
    const path = GLib.build_filenamev([GLib.get_user_state_dir(), "parquet", "app-sizes.json"]);
    GLib.file_test(path, GLib.FileTest.EXISTS)
      ? new TextDecoder().decode(GLib.file_get_contents(path)[1]) : ""`);

async function isPresized(s: Session, app: string): Promise<boolean> {
  const mark = s.logMark();
  await openOne(s, "--app-id", app);
  return s.logSince(mark).some((l) => presized(app).test(l));
}

// Teaches an app its size and waits until that is on disk.
async function teachSaved(s: Session, app: string): Promise<void> {
  await openOne(s, "--app-id", app);
  await s.waitFor(
    () => savedSizes(s),
    (text) => text.includes(app),
    { what: "the size to be saved" },
  );
  assert.ok(await isPresized(s, app), "the next window is pre-sized");
}

// The key is unset once the file no longer holds the sizes.
async function assertForgotten(s: Session, app: string): Promise<void> {
  await s.waitFor(
    () =>
      s.eval<boolean>(`Main.extensionManager.lookup("${UUID}").stateObj.getSettings()
        .get_boolean("reset-app-sizes")`),
    (asked) => !asked,
    { what: "the reset to be done" },
  );
  assert.equal(await savedSizes(s), "{}");
  assert.ok(!(await isPresized(s, app)), "the next window opens at its own size");
  assert.ok(await isPresized(s, app), "and teaches it again");
}

// Without pre-sizing it fails only for want of the log line: the window's own
// size is seen at its first frame, and floating it uses that.
test("app sizes: a pre-sized window floats at the size its app picks, after disable and enable too", async (t) => {
  await withSession(t, {}, async (s) => {
    const app = ["--app-id", "org.parquet.Sized", "--size", "700x500"];
    const first = await openOne(s, ...app);
    let mark = s.logMark();
    const second = await openOne(s, ...app);
    assert.equal(size(await float(s, second)), "700x500");
    assert.ok(
      s.logSince(mark).some((l) => presized("org.parquet.Sized").test(l)),
      "the second was pre-sized",
    );
    await s.closeWindow(second.id);
    await s.closeWindow(first.id);
    await s.settled();

    // What it knows is written down, and read back.
    await setEnabled(s, false);
    await setEnabled(s, true);
    mark = s.logMark();
    const third = await openOne(s, ...app);
    assert.equal(size(await float(s, third)), "700x500");
    assert.ok(
      s.logSince(mark).some((l) => presized("org.parquet.Sized").test(l)),
      "the third was pre-sized",
    );
  });
});

async function setEnabled(s: Session, on: boolean): Promise<void> {
  await s.eval(`Main.extensionManager.${on ? "enable" : "disable"}Extension("${UUID}"); 0`);
  await s.waitFor(
    () => s.extensionState(),
    (v) => (v === 1) === on,
    { what: `the extension to ${on ? "start" : "stop"}` },
  );
}

test("app sizes: a reset forgets every saved size", async (t) => {
  await withSession(t, {}, async (s) => {
    await teachSaved(s, "org.parquet.Forgotten");
    await s.setSetting("reset-app-sizes", "b", true);
    await assertForgotten(s, "org.parquet.Forgotten");
  });
});

// The reset comes before the file has been read, which must not bring the old
// sizes back.
test("app sizes: a reset asked while the extension is off happens as it starts", async (t) => {
  await withSession(t, {}, async (s) => {
    await teachSaved(s, "org.parquet.Off");
    await setEnabled(s, false);
    await s.setSetting("reset-app-sizes", "b", true);
    await setEnabled(s, true);
    await assertForgotten(s, "org.parquet.Off");
  });
});

// The frame of a window that opens full screen is its monitor's, not a size its
// app picks. Passes without pre-sizing, which remembers nothing between windows.
test("app sizes: a window that opens full screen does not change the size its app is known by", async (t) => {
  await withSession(t, {}, async (s) => {
    const app = ["--app-id", "org.parquet.Full", "--size", "700x500"];
    await openOne(s, ...app);
    const full = await openOne(s, ...app, "--fullscreen");
    const [{ geometry }] = await s.monitors();
    assert.equal(size(full.frame), size(geometry), "it opened full screen");
    await s.closeWindow(full.id);
    await s.settled();
    assert.equal(size(await float(s, await openOne(s, ...app))), "700x500");
  });
});

// A dialog that names its parent after its first configure is taken for a
// window, once: then its app is known to do that. Without pre-sizing it keeps
// the size it picked, 480x300; a pre-sizing that ignores this leaves it at a tile.
test("app sizes: a dialog whose parent is set late is not left at a tile", async (t) => {
  await withSession(t, {}, async (s) => {
    const args = [
      "--dialog",
      "late",
      "--maximize-at",
      "0",
      "--dialog-at",
      "900",
      "--app-id",
      "org.parquet.Late",
    ];
    const client = s.spawn(...args);
    const [parent] = await s.waitForWindows(1, "test-dialog parent");
    await s.waitForWindows(1, "test-dialog child");
    const [child] = (await s.settled()).filter((w) => w.title.includes("child"));
    const [{ workArea }] = await s.monitors();
    assert.equal(child.transientFor, parent.id, "it is a dialog by now");
    assert.ok(
      child.frame.width <= workArea.width * 0.45 && child.frame.height <= workArea.height * 0.45,
      `left at ${rect(child.frame)}`,
    );
    await client.close();
    await s.waitFor(
      () => s.windows(),
      (ws) => ws.length === 0,
      { what: "the app to close" },
    );

    const mark = s.logMark();
    s.spawn(...args);
    await s.waitForWindows(1, "test-dialog child");
    const again = (await s.settled()).find((w) => w.title.includes("child"))!;
    assert.equal(size(again.frame), "480x300", "the next one opens at its own size");
    assert.equal(
      s.logSince(mark).filter((l) => presized("org.parquet.Late").test(l)).length,
      1,
      "only the main window is pre-sized",
    );
  });
});

// Mutter says monitor 0 for a window it has not placed yet.
test("app sizes: a window is pre-sized on the monitor it opens on", async (t) => {
  await withSession(t, { monitors: 2 }, async (s) => {
    await openOne(s, "--app-id", "org.parquet.Mon");
    const monitors = await s.monitors();
    for (const index of [1, 0]) {
      const g = monitors[index].geometry;
      await s.pointTo(g.x + g.width / 2, g.y + g.height / 2);
      const mark = s.logMark();
      const win = await openOne(s, "--app-id", "org.parquet.Mon");
      assert.equal(win.monitor, index, "it opens where the pointer is");
      const line = s.logSince(mark).find((l) => presized("org.parquet.Mon").test(l));
      const f = win.frame;
      assert.ok(
        line?.includes(`${f.width}x${f.height}+${f.x}+${f.y}`),
        `given its final tile: ${line}, now ${rect(f)}`,
      );
      assertFramesMatchTiles(await s.snapshot(), await s.settled());
    }
  });
});

// Its tile is 476px wide, at the right edge of monitor 0, and it takes 1200:
// as it opens, most of it is over monitor 1. Passes without pre-sizing; with
// it, the window must not be tiled on monitor 1 before the tile decides.
test("app sizes: a window wider than its tile stays on the tile's monitor", async (t) => {
  await withSession(t, { monitors: 2 }, async (s) => {
    await openInTurn(s, 3, ["--app-id", "org.parquet.Wide"]);
    const win = await openOne(s, "--app-id", "org.parquet.Wide", "--min-width", "1200");
    assert.equal(win.monitor, 0, rect(win.frame));
    assert.equal((await s.snapshot()).tiles.find((x) => x.id === win.id)?.monitor, 0);
  });
});

// Guards: these pass without pre-sizing and fail without the check each names.
test("app sizes: games open as they like", async (t) => {
  await withSession(t, {}, async (s) => {
    for (const app of ["steam_app_570", "gamescope"]) {
      const mark = s.logMark();
      await openOne(s, "--app-id", app);
      await openOne(s, "--app-id", app);
      assert.deepEqual(
        s.logSince(mark).filter((l) => presized(app).test(l)),
        [],
      );
    }
    assertFramesMatchTiles(await s.snapshot(), await s.settled());
  });
});

test("app sizes: a window a title rule floats keeps its own size", async (t) => {
  await withSession(t, {}, async (s) => {
    await openOne(s, "--app-id", "org.parquet.Ruled");
    await s.setSetting("float-list-wm-classes", "as", ["org.parquet.Ruled:test-window r1 w1 size500x350"]);
    const win = await openOne(s, "--app-id", "org.parquet.Ruled", "--size", "500x350");
    assert.equal(size(win.frame), "500x350");
  });
});
