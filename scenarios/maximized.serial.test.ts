// SPDX-License-Identifier: GPL-3.0-or-later

// Windows maximized at their first frame, and windows kept maximized. Between
// unmaximize() and the move the extension waits for the client's commit
// (capped); every settle must land at the commit, and one that reaches the cap
// means the commit was missed. A guard only. A window kept maximized on one
// workspace must stay so when a window on another one is maximized.

import assert from "node:assert/strict";
import { test } from "node:test";

import { assertFramesMatchTiles, assertNoOverlap } from "./lib/assert.js";
import { type WindowState, withSession } from "./lib/session.js";

const CAP = /deferred resize for .* (landed \(cap|did not land by the cap)/;

test("maximized: windows spawned maximized are placed at their client's commit", async (t) => {
  await withSession(t, {}, async (s) => {
    const mark = s.logMark();
    // Four rounds of three windows, each maximized at its first frame; each
    // round open for 1.5s. The last round stays.
    s.spawn("3", "100", "4", "1500", "--maximized");
    await s.waitForWindows(3, "test-window r4 ", { timeoutMs: 30000 });
    const ws = await s.settled();
    const snap = await s.snapshotOrNull();
    if (snap) assertFramesMatchTiles(snap, ws);
    assertNoOverlap(ws.filter((w) => !w.maximized));
    assert.deepEqual(
      s.logSince(mark).filter((l) => CAP.test(l)),
      [],
      "settles that reached the cap",
    );
  });
});

// A window maximized at its first frame is tiled, so the maximize
// here comes after mapping, from the client: the --dialog parent, with its
// child pushed far past the end of the test.
test("maximized: maximizing on one workspace keeps another workspace's window maximized", async (t) => {
  await withSession(t, {}, async (s) => {
    const maximizedLater = ["--dialog", "toplevel", "--maximize-at", "300", "--dialog-at", "600000"];
    const byId = async (id: number): Promise<WindowState> => {
      const w = (await s.windows()).find((x) => x.id === id);
      if (!w) throw new Error(`window ${id} gone`);
      return w;
    };
    s.spawn(...maximizedLater);
    const [first] = await s.waitForWindows(1, "test-dialog parent");
    await s.waitFor(
      () => byId(first.id),
      (w) => w.maximized,
      { what: "the first window maximized" },
    );
    await s.settled();

    // Workspace 2 (index 1), and a second window maximized there.
    const activate = async (index: number): Promise<void> => {
      await s.eval(
        `global.workspace_manager.get_workspace_by_index(${index}).activate(global.get_current_time()); 0`,
      );
      await s.waitFor(
        () => s.eval<number>("global.workspace_manager.get_active_workspace_index()"),
        (i) => i === index,
        {
          what: `workspace ${index + 1} to be active`,
        },
      );
    };
    await activate(1);
    s.spawn(...maximizedLater);
    const both = await s.waitForWindows(2, "test-dialog parent");
    const other = both.find((w) => w.id !== first.id)!;
    await s.waitFor(
      () => byId(other.id),
      (w) => w.maximized && w.workspace === 1,
      {
        what: "the second window maximized on workspace 2",
      },
    );
    await s.settled();
    assert.ok((await byId(first.id)).maximized, "the window on workspace 1 is still maximized");

    // And back on workspace 1 it still is.
    await activate(0);
    await s.settled();
    assert.ok((await byId(first.id)).maximized, "still maximized after switching back");
  });
});
