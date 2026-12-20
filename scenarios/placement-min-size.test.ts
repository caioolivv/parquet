// SPDX-License-Identifier: GPL-3.0-or-later

// PR-35: (a) a window whose minimum size is larger than the tile it opens
// into was drawn at that minimum from the tile's corner. In the right half of
// monitor 0 a 1200px-minimum window reached x=2164, onto monitor 1. Now the
// splits above a new window are refit so it fits, its split is flipped when
// only stacking fits, and when nothing fits its frame is kept inside its
// monitor. (b) a window moved to another monitor by something other than our
// layout (GNOME's move-to-monitor, an app restoring its position) was
// re-homed by splitting the focused tile, whatever side it landed on. It now
// goes beside the tile nearest to where it landed.

import assert from "node:assert/strict";
import { test } from "node:test";

import { assertNoOverlap, rect } from "./lib/assert.js";
import { checkInvariants } from "./lib/invariants.js";
import { type Rect, type Session, type WindowState, withSession } from "./lib/session.js";

const inside = (a: Rect, b: Rect): boolean =>
  a.x >= b.x && a.y >= b.y && a.x + a.width <= b.x + b.width && a.y + a.height <= b.y + b.height;

function assertOnMonitor(windows: WindowState[], monitor: number, area: Rect): void {
  for (const w of windows) {
    assert.equal(w.monitor, monitor, `${w.title} moved to monitor ${w.monitor}`);
    assert.ok(inside(w.frame, area), `${w.title} at ${rect(w.frame)} leaves monitor ${monitor}'s work area ${rect(area)}`);
  }
}

test("min-size placement: a window opened into a tile narrower than its minimum gets room", async (t) => {
  await withSession(t, { monitors: 2 }, async (s) => {
    s.spawn("2", "300", "1", "--min-width", "1200");
    await s.waitForWindows(2);
    const after = await s.settled();
    const wide = after.find((w) => w.title.endsWith("min1200"))!;
    assert.ok(wide.frame.width >= 1200, `the 1200px-minimum window got ${rect(wide.frame)}`);
    const [mon0] = await s.monitors();
    assertOnMonitor(after, 0, mon0.workArea);
    assertNoOverlap(after);
    assert.deepEqual(await checkInvariants(s), []);
  });
});

test("min-size placement: stacks a pair that cannot sit side by side, contains what cannot fit", async (t) => {
  await withSession(t, { monitors: 2 }, async (s) => {
    s.spawn("2", "300", "1", "--min-width", "1200");
    await s.waitForWindows(2);
    await s.settled();

    // 1200 + 1200 never fits 1904px side by side; stacked, it does.
    s.spawn("1", "0", "1", "--min-width", "1200", "--min-height", "600");
    await s.waitForWindows(3);
    const stacked = await s.settled();
    const [mon0] = await s.monitors();
    assertOnMonitor(stacked, 0, mon0.workArea);
    assertNoOverlap(stacked);
    assert.deepEqual(await checkInvariants(s), []);

    // Nothing fits this one beside or below that window. Overlap is the
    // accepted outcome; leaving the monitor is not.
    s.spawn("1", "0", "1", "--min-width", "1250", "--min-height", "650");
    await s.waitForWindows(4);
    const crowded = await s.settled();
    assertOnMonitor(crowded, 0, mon0.workArea);
  });
});

test("min-size placement: a window moved to another monitor by Mutter goes where it landed", async (t) => {
  await withSession(t, { monitors: 2 }, async (s) => {
    s.spawn("3", "300", "1");
    await s.waitForWindows(3);
    const start = await s.settled();
    // The last window opened is focused: send it to the empty monitor 1.
    const last = start.find((w) => w.title.endsWith("w3"))!;
    await s.focus(last.title);
    await s.keys("Super_L", "Alt_L", "l");
    await s.waitFor(() => s.window(last.title), (w) => w.monitor === 1, { what: `${last.title} on monitor 1` });
    const before = await s.settled();
    const left = before.filter((w) => w.monitor === 0).sort((a, b) => a.frame.x - b.frame.x)[0];

    // Mutter keeps the window's relative position: it lands on the left of
    // monitor 1, while the focus is on the window already there.
    await s.eval(`global.get_window_actors().map(a => a.meta_window)
      .find(w => Number(w.get_id()) === ${left.id}).move_to_monitor(1); "ok"`);
    await s.waitFor(() => s.window(left.title), (w) => w.monitor === 1, { what: `${left.title} on monitor 1` });
    const after = await s.settled();
    const moved = after.find((w) => w.id === left.id)!;
    const host = after.find((w) => w.id === last.id)!;
    assert.ok(
      moved.frame.x < host.frame.x,
      `${left.title} landed on the left but was placed at ${rect(moved.frame)}, right of ${rect(host.frame)}`,
    );
    assert.equal(moved.frame.y, host.frame.y, "side by side, not stacked");
    assertNoOverlap(after);
    assert.deepEqual(await checkInvariants(s), []);
  });
});

// Review of PR-35: the insert-time fit was first also applied to drops and
// keyboard moves, and its flip stacked a window the user had put beside
// another, unlike what the drop preview showed. A drop or move onto a side
// where the window cannot fit is now refused, like PR-55's swaps and flips.
// The drag drop shares the path but cannot be driven in the sandbox.
test("min-size placement: a move beside a window it cannot fit next to is refused, not stacked", async (t) => {
  await withSession(t, { monitors: 2 }, async (s) => {
    s.spawn("1", "0", "1", "--min-width", "1200");
    const [first] = await s.waitForWindows(1);
    await s.focus(first.title);
    await s.keys("Super_L", "Alt_L", "l");
    await s.waitFor(() => s.window(first.title), (w) => w.monitor === 1, { what: `${first.title} on monitor 1` });
    await s.settled();

    s.spawn("1", "0", "1", "--min-width", "1200");
    await s.waitForWindows(2);
    const before = await s.settled();

    // Both fill their monitor, so the move would put them side by side on
    // monitor 0: 1200 + 1200 never fits 1904px.
    const mark = s.logMark();
    await s.focus(first.title);
    await s.keys("Super_L", "Alt_L", "h");
    // Logged by every version as the move picks its split, before acting.
    await s.waitForLog(/move left .*: insert next to/, mark);
    const after = await s.settled();
    for (const w of before) {
      const now = after.find((x) => x.id === w.id)!;
      assert.equal(rect(now.frame), rect(w.frame), `${w.title} did not move`);
      assert.equal(now.monitor, w.monitor, `${w.title} stayed on its monitor`);
    }
    assert.ok(s.logSince(mark).some((l) => /refused move left/.test(l)), "the move was refused");
    assert.deepEqual(await checkInvariants(s), []);
  });
});

// The drag drop shares tryInsertNextTo with the keyboard move. Two windows
// with a 1200px minimum, one per monitor: any drop of one beside the other
// cannot fit on 1904px.
async function oneWidePerMonitor(s: Session): Promise<[WindowState, WindowState]> {
  s.spawn("1", "0", "1", "--min-width", "1200");
  const [first] = await s.waitForWindows(1);
  await s.settled();
  // Moved by Mutter rather than Super+Alt+L: the move is not under test.
  await s.eval(`global.get_window_actors().map(a => a.meta_window)
    .find(w => Number(w.get_id()) === ${first.id}).move_to_monitor(1); 0`);
  await s.waitFor(() => s.window(first.title), (w) => w.monitor === 1, { what: `${first.title} on monitor 1` });
  await s.settled();
  s.spawn("1", "0", "1", "--min-width", "1200");
  await s.waitForWindows(2);
  const all = await s.settled();
  return [all.find((w) => w.monitor === 0)!, all.find((w) => w.monitor === 1)!];
}

const centre = (r: Rect): [number, number] => [r.x + Math.floor(r.width / 2), r.y + Math.floor(r.height / 2)];
// Inside the right-hand drop zone of a tile (the last quarter of its width).
const rightZone = (r: Rect): [number, number] => [r.x + Math.floor(r.width * 0.9), r.y + Math.floor(r.height / 2)];

test("min-size placement: a drop beside a window it cannot fit next to snaps back", async (t) => {
  await withSession(t, { monitors: 2 }, async (s) => {
    const [host, dragged] = await oneWidePerMonitor(s);
    const mark = s.logMark();
    await s.drag(dragged.id, centre(dragged.frame), rightZone(host.frame));
    await s.waitForLog(/drag end: .* -> split-insert/, mark);
    const after = await s.settled();
    for (const w of [host, dragged]) {
      const now = after.find((x) => x.id === w.id)!;
      assert.equal(rect(now.frame), rect(w.frame), `${w.title} on monitor ${w.monitor} did not move`);
      assert.equal(now.monitor, w.monitor, `${w.title} stayed on its monitor`);
    }
    assert.ok(s.logSince(mark).some((l) => /refused drop/.test(l)), "the drop was refused");
    assert.deepEqual(await checkInvariants(s), []);
  });
});

test("min-size placement: a floating window dropped where it cannot fit stays floating", async (t) => {
  await withSession(t, { monitors: 2 }, async (s) => {
    const [host, dragged] = await oneWidePerMonitor(s);
    await s.focus(dragged.title);
    await s.keys("Super_L", "BackSpace");
    await s.waitFor(() => s.snapshot(), (snap) => snap.floating.some((f) => f.id === dragged.id), {
      what: `${dragged.title} to float`,
    });
    const floated = await s.window(dragged.title);

    const mark = s.logMark();
    // A floating window tiles on drop only with Ctrl held.
    await s.drag(dragged.id, centre(floated.frame), rightZone(host.frame), { ctrl: true });
    await s.waitForLog(/drag end: .* -> split-insert/, mark);
    await s.settled();
    const snap = await s.snapshot();
    assert.ok(snap.floating.some((f) => f.id === dragged.id), `${dragged.title} is still floating`);
    assert.ok(!snap.tiles.some((t) => t.id === dragged.id), `${dragged.title} has no tile`);
    assert.equal(rect((await s.window(host.title)).frame), rect(host.frame), `${host.title} did not move`);
    assert.ok(s.logSince(mark).some((l) => /refused drop/.test(l)), "the drop was refused");
  });
});

// The control: a drop that fits still goes where the preview showed. Passes
// on main as well; it guards against refusing drops that fit.
test("min-size placement: a drop that fits is still placed where it was dropped", async (t) => {
  await withSession(t, { monitors: 2 }, async (s) => {
    s.spawn("2", "300", "1");
    await s.waitForWindows(2);
    const [left, right] = (await s.settled()).sort((a, b) => a.frame.x - b.frame.x);
    const mark = s.logMark();
    // Onto the bottom zone of the left window: the pair stacks there.
    const bottom: [number, number] = [left.frame.x + Math.floor(left.frame.width / 2), left.frame.y + Math.floor(left.frame.height * 0.9)];
    await s.drag(right.id, centre(right.frame), bottom);
    await s.waitForLog(/drag end: .* -> split-insert/, mark);
    const after = await s.waitFor(() => s.settled(), (ws) => {
      const a = ws.find((w) => w.id === left.id)!, b = ws.find((w) => w.id === right.id)!;
      return a.frame.x === b.frame.x && b.frame.y > a.frame.y;
    }, { what: `${right.title} stacked below ${left.title}` });
    assertNoOverlap(after);
    assert.ok(!s.logSince(mark).some((l) => /refused drop/.test(l)), "the drop was accepted");
    assert.deepEqual(await checkInvariants(s), []);
  });
});
