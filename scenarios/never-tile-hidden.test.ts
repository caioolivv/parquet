// PR-74 (issue #77): a never-tile rule releases windows that focus mode or a
// stack has hidden, and they must be shown again.
import assert from "node:assert/strict";
import { test } from "node:test";

import { withSession, type Session } from "./lib/session.js";

const todo = "known failure, tracked by #77";

const invisible = (s: Session): Promise<number> =>
  s.eval(`global.get_window_actors().filter(a => !a.visible).length`);

const neverTile = async (s: Session): Promise<void> => {
  const wmClass = await s.eval<string>(`global.get_window_actors()[0].meta_window.get_wm_class()`);
  await s.setSetting("blacklist-wm-classes", "as", [wmClass]);
  await s.waitFor(() => s.snapshot(), (snap) => snap.tiles.length === 0);
  await s.settled();
};

test("rules: a never-tile rule shows focus mode's thumbnail windows", { todo }, async (t) => {
  await withSession(t, {}, async (s) => {
    s.spawn("3", "100", "1");
    await s.waitForWindows(3);
    await s.settled();
    await s.keys("Super_L", "Shift_L", "f");
    await s.waitFor(() => s.thumbnails(), (l) => l.length === 2);

    await neverTile(s);
    assert.equal(await invisible(s), 0, "released windows left invisible");
  });
});

test("rules: a never-tile rule shows a stack's covered window", { todo }, async (t) => {
  await withSession(t, {}, async (s) => {
    s.spawn("3", "100", "1");
    const windows = (await s.waitForWindows(3)).sort((a, b) => a.title.localeCompare(b.title));
    await s.settled();
    await s.focus(windows[2].title);
    await s.keys("Super_L", "Shift_L", "Alt_L", "k");
    await s.waitFor(() => invisible(s), (n) => n === 1);

    await neverTile(s);
    assert.equal(await invisible(s), 0, "released windows left invisible");
  });
});
