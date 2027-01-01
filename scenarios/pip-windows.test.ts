// SPDX-License-Identifier: GPL-3.0-or-later

// Picture-in-picture windows are kept on top and on every workspace while the
// options ask for it, and only what Parquet set is ever unset (#297).

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { checkInvariants } from "./lib/invariants.js";
import { type Session, UUID, type WindowState, withSession } from "./lib/session.js";

const PIP = "Picture-in-Picture";
const OTHER = "test-window r1 w1";

type Flags = { above: boolean; sticky: boolean };

const meta = (title: string): string =>
  `global.display.list_all_windows().find(w => w.get_title() === ${JSON.stringify(title)})`;

const flags = (s: Session, title = PIP): Promise<Flags> =>
  s.eval<Flags>(`((w) => ({ above: w.above, sticky: w.is_on_all_workspaces() }))(${meta(title)})`);

async function expectFlags(s: Session, above: boolean, sticky: boolean, title = PIP): Promise<void> {
  await s.waitFor(
    () => flags(s, title),
    (f) => f.above === above && f.sticky === sticky,
    { what: `${title}: above ${above}, on all workspaces ${sticky}` },
  );
}

const act = (s: Session, call: string, title = PIP): Promise<unknown> => s.eval(`${meta(title)}.${call}; 0`);

async function enable(s: Session, onAll = true): Promise<void> {
  await s.setSetting("pip-on-top", "b", true);
  await s.setSetting("pip-on-all-workspaces", "b", onAll);
}

// A plain window, then one titled `title`, which F9 retitles to `next`.
async function openPip(s: Session, args: string[] = [], title = PIP, next = "a video"): Promise<void> {
  s.spawn("1", "0", "1", ...args);
  await s.waitForWindows(1, "");
  await s.settled();
  s.spawn("1", "0", "1", "--first-index", "2", "--title", title, "--next-title", next, ...args);
  await s.waitForWindows(2, "");
  await s.settled();
}

// Presses the key that swaps the PiP window's title.
async function swapTitle(s: Session, from: string, to: string): Promise<void> {
  await s.focus(from);
  await s.keys("F9");
  await s.waitFor(
    () => s.windows(),
    (ws) => ws.some((w) => w.title === to),
    { what: `the window titled ${to}` },
  );
}

async function activate(s: Session, index: number): Promise<void> {
  await s.eval(`global.workspace_manager.get_workspace_by_index(${index})
    .activate(global.get_current_time()); 0`);
  await s.waitFor(
    () => s.eval<number>("global.workspace_manager.get_active_workspace_index()"),
    (i) => i === index,
    { what: `workspace ${index}` },
  );
  await s.settled();
}

// Titles from the bottom of the stack to the top.
const stacking = (s: Session): Promise<string[]> =>
  s.eval<string[]>(`global.display.sort_windows_by_stacking(global.display.list_all_windows())
    .map(w => w.get_title())`);

const byTitle = async (s: Session, title: string): Promise<WindowState> => {
  const w = (await s.windows()).find((x) => x.title === title);
  assert.ok(w, `${title} is open`);
  return w;
};

test("pip: both options off leave a picture-in-picture window alone", async (t) => {
  await withSession(t, {}, async (s) => {
    await openPip(s);
    await s.setSetting("pip-on-all-workspaces", "b", true);
    await s.settled();
    assert.deepEqual(await flags(s), { above: false, sticky: false }, "the second has no effect alone");
  });
});

// A real app commits late, while its window is being made and stuck.
for (const [client, args] of [
  ["", []],
  [", slow client", ["--slow-commit", "100"]],
] as const) {
  test(`pip: a window opens on top of a focused one and follows a workspace switch${client}`, async (t) => {
    await withSession(t, {}, async (s) => {
      await s.setSetting("float-list-wm-classes", "as", [`gjs:${PIP}`]);
      await enable(s);
      await openPip(s, [...args]);
      await expectFlags(s, true, true);
      // Mutter's own complaint about a window raised before it is in the stack.
      assert.doesNotMatch(readFileSync(join(s.dir, "session.log"), "utf8"), /stack_position/);
      assert.deepEqual(await flags(s, OTHER + (args.length ? " slow100" : "")), {
        above: false,
        sticky: false,
      });
      const other = OTHER + (args.length ? " slow100" : "");
      await s.focus(other);
      assert.equal((await stacking(s)).at(-1), PIP, "above the focused window");

      const before = await byTitle(s, PIP);
      await activate(s, 1);
      const after = await byTitle(s, PIP);
      assert.deepEqual(after.frame, before.frame, "where it was");
      assert.equal(after.workspace, 1, "on the workspace switched to");
      await activate(s, 0);
      assert.deepEqual((await byTitle(s, PIP)).frame, before.frame);
      assert.deepEqual(await checkInvariants(s), []);

      await s.closeWindow(after.id);
      assert.deepEqual(await checkInvariants(s), [], "closed");
    });
  });
}

test("pip: a title that changes is checked again", async (t) => {
  await withSession(t, {}, async (s) => {
    await enable(s);
    await openPip(s, [], "a video", "a video - PiP");
    assert.deepEqual(await flags(s, "a video"), { above: false, sticky: false });
    await swapTitle(s, "a video", "a video - PiP");
    await expectFlags(s, true, true, "a video - PiP");
    await swapTitle(s, "a video - PiP", "a video");
    await expectFlags(s, false, false, "a video");
    assert.deepEqual(await checkInvariants(s), []);
  });
});

test("pip: a window Parquet does not manage is kept on top too", async (t) => {
  await withSession(t, {}, async (s) => {
    await enable(s);
    s.spawn("--dialog", "nonmodal", "--maximize-at", "0", "--dialog-at", "600", "--title", PIP);
    await s.waitForWindows(2, "");
    await expectFlags(s, true, true);
  });
});

test("pip: each switch acts on an open window", async (t) => {
  await withSession(t, {}, async (s) => {
    await openPip(s);
    await s.setSetting("pip-on-top", "b", true);
    await expectFlags(s, true, false);
    await s.setSetting("pip-on-all-workspaces", "b", true);
    await expectFlags(s, true, true);
    await s.setSetting("pip-on-all-workspaces", "b", false);
    await expectFlags(s, true, false);
    await s.setSetting("pip-on-all-workspaces", "b", true);
    await expectFlags(s, true, true);
    await s.setSetting("pip-on-top", "b", false);
    await expectFlags(s, false, false);
    await s.setSetting("pip-on-top", "b", true);
    await expectFlags(s, true, true);
    await s.settled();
    assert.deepEqual(await checkInvariants(s), []);
  });
});

test("pip: a window the user put on top is left on top", async (t) => {
  await withSession(t, {}, async (s) => {
    await openPip(s);
    await act(s, "make_above()");
    await act(s, "stick()");
    await enable(s);
    await s.setSetting("pip-on-top", "b", false);
    await s.settled();
    assert.deepEqual(await flags(s), { above: true, sticky: true });
  });
});

test("pip: what the user turns off stays off", async (t) => {
  await withSession(t, {}, async (s) => {
    await enable(s);
    await openPip(s);
    await expectFlags(s, true, true);
    await act(s, "unmake_above()");
    await act(s, "unstick()");
    await expectFlags(s, false, false);
    await swapTitle(s, PIP, "a video");
    await swapTitle(s, "a video", PIP);
    await s.setSetting("pip-on-all-workspaces", "b", false);
    await s.setSetting("pip-on-all-workspaces", "b", true);
    assert.deepEqual(await flags(s), { above: false, sticky: false });

    // Turned on again by the user, it is theirs: the switch leaves it.
    await act(s, "make_above()");
    await s.setSetting("pip-on-top", "b", false);
    assert.deepEqual(await flags(s), { above: true, sticky: false });
  });
});

test("pip: a second monitor neither loses the window nor leaves it stuck", async (t) => {
  await withSession(t, { monitors: 2 }, async (s) => {
    await s.eval(`new imports.gi.Gio.Settings({ schema_id: "org.gnome.mutter" })
      .set_boolean("workspaces-only-on-primary", true); 0`);
    await enable(s);
    await openPip(s);
    await expectFlags(s, true, true);
    const [first, second] = await s.monitors();
    const moveTo = async (area: { x: number; y: number }, monitor: number): Promise<void> => {
      await act(s, `move_frame(true, ${area.x + 100}, ${area.y + 100})`);
      await s.waitFor(
        () => byTitle(s, PIP),
        (w) => w.monitor === monitor,
        { what: `on monitor ${monitor}` },
      );
      await s.settled();
    };
    const home = (await byTitle(s, PIP)).monitor;
    assert.equal(home, 0, "opened on the primary");

    await moveTo(second!.workArea, 1);
    await expectFlags(s, true, true);
    await moveTo(first!.workArea, 0);
    await expectFlags(s, true, true);

    // Turned off while away: Mutter's own sticking is all that is left, and
    // goes as the window comes back.
    await moveTo(second!.workArea, 1);
    await s.setSetting("pip-on-top", "b", false);
    await expectFlags(s, false, true);
    await moveTo(first!.workArea, 0);
    await expectFlags(s, false, false);

    // Turned on while away: taken on arrival, and undone after.
    await moveTo(second!.workArea, 1);
    await s.setSetting("pip-on-top", "b", true);
    await expectFlags(s, true, true);
    await moveTo(first!.workArea, 0);
    await expectFlags(s, true, true);

    await moveTo(second!.workArea, 1);
    await s.eval(`Main.extensionManager.disableExtension("${UUID}")`);
    await expectFlags(s, false, true);
    await moveTo(first!.workArea, 0);
    await expectFlags(s, false, false);
  });
});

// A PiP window is tiled like any other unless a rule or the user floats it.
test("pip: a tiled window keeps its tile, floats and tiles again", async (t) => {
  await withSession(t, {}, async (s) => {
    await enable(s);
    await openPip(s);
    await expectFlags(s, true, true);
    const tiled = await byTitle(s, PIP);
    assert.deepEqual(await checkInvariants(s), []);

    await activate(s, 1);
    assert.deepEqual((await byTitle(s, PIP)).frame, tiled.frame, "on the other workspace");
    await activate(s, 0);
    assert.deepEqual((await byTitle(s, PIP)).frame, tiled.frame, "back");
    assert.deepEqual(await checkInvariants(s), []);

    await s.focus(PIP);
    await s.keys("Super_L", "BackSpace");
    await s.waitFor(
      () => s.snapshot(),
      (sn) => sn.floating.length === 1,
      { what: "floating" },
    );
    await s.settled();
    await expectFlags(s, true, true);
    const floated = await byTitle(s, PIP);
    await activate(s, 1);
    await activate(s, 0);
    assert.deepEqual((await byTitle(s, PIP)).frame, floated.frame, "floating, over the switches");
    await s.focus(PIP);
    await s.keys("Super_L", "BackSpace");
    await s.waitFor(
      () => s.snapshot(),
      (sn) => sn.floating.length === 0,
      { what: "tiled again" },
    );
    await s.settled();
    await expectFlags(s, true, true);
    assert.deepEqual(await checkInvariants(s), []);
  });
});

test("pip: focus mode, a stack and the overview leave it on top", async (t) => {
  await withSession(t, {}, async (s) => {
    await s.clearMinimizeBinding();
    await enable(s);
    await openPip(s);
    await s.focus(PIP);
    await s.keys("Shift_L", "Super_L", "f");
    await s.waitFor(
      () => s.snapshot(),
      (sn) => (sn.focusMode?.length ?? 0) === 1,
      { what: "focus mode" },
    );
    await s.settled();
    await s.focus(OTHER);
    await s.settled();
    await expectFlags(s, true, true);
    await s.keys("Shift_L", "Super_L", "f");
    await s.waitFor(
      () => s.snapshot(),
      (sn) => (sn.focusMode?.length ?? 0) === 0,
      { what: "tiling again" },
    );
    await s.settled();

    const key = (await byTitle(s, PIP)).frame.x > (await byTitle(s, OTHER)).frame.x ? "h" : "l";
    await s.focus(PIP);
    await s.keys("Shift_L", "Alt_L", "Super_L", key);
    await s.waitFor(
      async () => [await byTitle(s, PIP), await byTitle(s, OTHER)],
      ([a, b]) => a!.frame.x === b!.frame.x && a!.frame.width === b!.frame.width,
      { what: "the two stacked" },
    );
    await s.settled();
    await expectFlags(s, true, true);

    await s.eval("Main.overview.show(); 0");
    await s.waitFor(
      () => s.eval<boolean>("Main.overview.visible && !Main.overview.animationInProgress"),
      (v) => v,
    );
    await s.eval("Main.overview.hide(); 0");
    await s.waitFor(
      () => s.eval<boolean>("!Main.overview.visible && !Main.overview.animationInProgress"),
      (v) => v,
    );
    await s.settled();
    await expectFlags(s, true, true);
  });
});

async function withPip(t: TestContext, body: (s: Session) => Promise<void>): Promise<void> {
  await withSession(t, {}, async (s) => {
    await enable(s);
    await openPip(s);
    await expectFlags(s, true, true);
    await body(s);
    await s.settled();
  });
}

const extensionReaches = (s: Session, state: number): Promise<number> =>
  s.waitFor(
    () => s.extensionState(),
    (now) => now === state,
  );

test("pip: turning Parquet off puts the window back, and on takes it again", async (t) => {
  await withPip(t, async (s) => {
    await s.eval(`Main.extensionManager.disableExtension("${UUID}")`);
    await expectFlags(s, false, false);
    await s.eval(`Main.extensionManager.enableExtension("${UUID}")`);
    await extensionReaches(s, 1);
    await expectFlags(s, true, true);
    await s.setSetting("pip-on-top", "b", false);
    await expectFlags(s, false, false);
  });
});

test("pip: a lock leaves it as it is", async (t) => {
  await withPip(t, async (s) => {
    await s.lock();
    await expectFlags(s, true, true);
    await s.unlock();
    await expectFlags(s, true, true);
  });
});

// The shell turns Parquet off and on around the disable of an extension
// enabled before it, which unsets what it had set in between.
test("pip: takes over from an extension turned off with Parquet's rebase", async (t) => {
  await withSession(t, {}, async (s) => {
    await openPip(s);
    await act(s, "make_above()");
    await act(s, "stick()");
    await enable(s);
    await s.eval(`const ext = Main.extensionManager.lookup("${UUID}").stateObj;
      const w = ${meta(PIP)};
      ext.disable(); w.unmake_above(); w.unstick(); ext.enable(); 0`);
    await expectFlags(s, true, true);
    await s.setSetting("pip-on-top", "b", false);
    await expectFlags(s, false, false);
  });
});

// An extension enabled after Parquet is turned off with Parquet left on.
test("pip: takes over from an extension turned off while Parquet stays on", async (t) => {
  await withSession(t, {}, async (s) => {
    await openPip(s);
    await act(s, "make_above()");
    await act(s, "stick()");
    await enable(s);
    await s.eval(`const w = ${meta(PIP)};
      w.unmake_above(); w.unstick();
      Main.extensionManager.emit("extension-state-changed", { uuid: "other@test", state: 2 }); 0`);
    await expectFlags(s, true, true);
    await s.setSetting("pip-on-top", "b", false);
    await expectFlags(s, false, false);
  });
});
