// SPDX-License-Identifier: GPL-3.0-or-later

// A window kept maximized on a workspace must stay so when a window
// on another workspace is maximized.

import assert from "node:assert/strict";
import { test } from "node:test";

import { type WindowState, withSession } from "./lib/session.js";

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
