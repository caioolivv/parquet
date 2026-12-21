// SPDX-License-Identifier: GPL-3.0-or-later

// Cross-monitor moves are read from the window's current monitor, not from
// position-changed (see docs/mutter.md, "Window signals"), or a
// monitor coming back can start a window flip-flopping between monitors. An
// XWayland client that places itself on another monitor before its first
// frame must get one leaf, not two.

import assert from "node:assert/strict";
import { test } from "node:test";

import { assertNoOverlap, leafCounts, rect } from "./lib/assert.js";
import { needs, type Rect, type Session, type WindowState, withSession } from "./lib/session.js";

// "<title> monitor A -> B" for every cross-monitor move the tracker logged
// since `mark`.
function movesOf(s: Session, mark: number): string[] {
  return s
    .logSince(mark)
    .map((l) => /\[WindowTracker\] moved: (.*? monitor \d+ -> \d+)/.exec(l)?.[1])
    .filter((m): m is string => m !== undefined);
}

async function monitorsBecome(s: Session, n: number): Promise<void> {
  await s.waitFor(
    () => s.monitorCount(),
    (c) => c === n,
    { what: `${n} monitors` },
  );
}

// The windows stay merged on monitor 0 when monitor 1 comes back (see
// docs/mutter.md, "Workspaces and monitors"). What must hold is that each
// window is re-homed once, and that nothing moves again afterwards.
test("monitor hot-plug: a monitor dropped and restored re-homes each window once", async (t) => {
  await withSession(t, { monitors: 2 }, async (s) => {
    // Two windows on monitor 0, then the right one moved to monitor 1.
    s.spawn("2", "100", "1");
    await s.waitForWindows(2);
    const [, right] = (await s.settled()).sort((a, b) => a.frame.x - b.frame.x);
    await s.focus(right.title);
    await s.keys("Super_L", "Alt_L", "l");
    await s.waitFor(
      () => s.window(right.title),
      (w) => w.monitor === 1,
      { what: "a window on monitor 1" },
    );
    await s.settled();

    // Monitor 1 goes away: its window is re-homed onto monitor 0, once.
    let mark = s.logMark();
    await s.applyMonitors([{ x: 0, y: 0, primary: true, connector: "Meta-0" }]);
    await monitorsBecome(s, 1);
    await s.waitFor(
      () => s.windows(),
      (ws) => ws.every((w) => w.monitor === 0),
      {
        what: "every window on monitor 0",
      },
    );
    // At rest means no window still bouncing between monitors (a loop changes
    // frames on every relayout).
    const merged = await s.settled();
    assertNoOverlap(merged);
    assert.deepEqual(movesOf(s, mark), [`${right.title} monitor 1 -> 0`], "moves on unplug");

    // It comes back: nothing has to move, and nothing does.
    mark = s.logMark();
    await s.applyMonitors([
      { x: 0, y: 0, primary: true, connector: "Meta-0" },
      { x: 1920, y: 0, primary: false, connector: "Meta-1" },
    ]);
    await monitorsBecome(s, 2);
    await s.waitForLog(/monitors-changed: 2 monitors/, mark);
    const after = await s.settled();
    assert.deepEqual(movesOf(s, mark), [], "moves on replug");
    // To the pixel: Mutter nudges a window by one as the monitor returns, and
    // the relayout puts it back.
    for (const w of merged) {
      const now = after.find((x) => x.id === w.id)!;
      assert.equal(now.monitor, w.monitor, `${w.title} monitor`);
      assert.equal(rect(now.frame), rect(w.frame), `${w.title} moved`);
    }
    const snap = await s.snapshotOrNull();
    if (snap) {
      assert.ok(
        [...leafCounts(snap).values()].every((n) => n === 1),
        "one leaf per window",
      );
    }
  });
});

// The duplicate leaf needs a client that places itself on another monitor
// before its first frame. Spotify does once it has a saved position, which a
// fresh profile lacks: so it is moved to monitor 1, closed (saving that
// position in the sandbox's home, kept for the session), and launched again.
test("monitor hot-plug: Spotify reopening on monitor 1 gets one leaf and its own tile", async (t) => {
  await withSession(
    t,
    { monitors: 2, flags: ["flatpak"], requires: [needs.flatpakApp("com.spotify.Client")] },
    async (s) => {
      const spotify = async (): Promise<WindowState[]> =>
        (await s.windows()).filter((w) => w.title === "Spotify");
      await s.app("spotify");
      await s.waitFor(spotify, (ws) => ws.length === 1, { what: "a Spotify window", timeoutMs: 60000 });
      await s.settled({ timeoutMs: 30000 });
      await s.focus("Spotify");
      await s.keys("Super_L", "Alt_L", "l");
      await s.waitFor(spotify, (ws) => ws[0]?.monitor === 1, { what: "Spotify on monitor 1" });
      await s.settled();
      await s.eval(`global.get_window_actors().map(a => a.meta_window)
        .find(w => w.get_title() === "Spotify").delete(global.get_current_time()); 0`);
      await s.waitFor(spotify, (ws) => ws.length === 0, { what: "Spotify to close", timeoutMs: 20000 });

      const mark = s.logMark();
      await s.app("spotify");
      const [again] = await s.waitFor(spotify, (ws) => ws.length === 1, {
        what: "Spotify to reopen",
        timeoutMs: 60000,
      });
      const ws = await s.settled({ timeoutMs: 30000 });
      const now = ws.find((w) => w.id === again.id)!;
      assert.equal(now.monitor, 1);
      const snap = await s.snapshotOrNull();
      if (snap) assert.equal(leafCounts(snap).get(now.id), 1, "Spotify has exactly one leaf");
      // Alone on its monitor, it fills the work area: no phantom twin.
      const area = await s.eval<Rect>(
        `const a = global.workspace_manager.get_active_workspace().get_work_area_for_monitor(1);
         ({ x: a.x, y: a.y, width: a.width, height: a.height })`,
      );
      const gap = 8;
      assert.equal(
        rect(now.frame),
        rect({
          x: area.x + gap,
          y: area.y + gap,
          width: area.width - 2 * gap,
          height: area.height - 2 * gap,
        }),
        "Spotify fills monitor 1",
      );
      // Last, so that a failure of the layout above shows first: this checks
      // that the run did exercise the case, Spotify moving itself before it
      // was added.
      assert.ok(
        s.logSince(mark).some((l) => /moved: Spotify monitor 0 -> 1 .*added=false/.test(l)),
        "Spotify did not place itself before its first frame; the scenario no longer tests this case",
      );
    },
  );
});
