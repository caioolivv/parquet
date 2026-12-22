// SPDX-License-Identifier: GPL-3.0-or-later

// (a) A window whose minimum size exceeds its tile must not be drawn onto the
// next monitor: the splits above it are refit, its split flipped when only
// stacking fits, else its frame kept inside its monitor. (b) A window moved to
// another monitor by something other than our layout goes beside the tile
// nearest to where it landed, not into a split of the focused tile.

import assert from "node:assert/strict";
import { test } from "node:test";

import { assertNoOverlap, rect, shapeOf, short, treeOn } from "./lib/assert.js";
import { checkInvariants } from "./lib/invariants.js";
import { type Rect, type Session, type WindowState, withSession } from "./lib/session.js";
import { openInTurn } from "./lib/steps.js";

const inside = (a: Rect, b: Rect): boolean =>
  a.x >= b.x && a.y >= b.y && a.x + a.width <= b.x + b.width && a.y + a.height <= b.y + b.height;

function assertOnMonitor(windows: WindowState[], monitor: number, area: Rect): void {
  for (const w of windows) {
    assert.equal(w.monitor, monitor, `${w.title} moved to monitor ${w.monitor}`);
    assert.ok(
      inside(w.frame, area),
      `${w.title} at ${rect(w.frame)} leaves monitor ${monitor}'s work area ${rect(area)}`,
    );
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
    const start = await openInTurn(s, 3);
    // The last window opened is focused: send it to the empty monitor 1.
    const last = start.find((w) => w.title.endsWith("w3"))!;
    await s.focus(last.title);
    await s.keys("Super_L", "Alt_L", "l");
    await s.waitFor(
      () => s.window(last.title),
      (w) => w.monitor === 1,
      { what: `${last.title} on monitor 1` },
    );
    const before = await s.settled();
    const left = before.filter((w) => w.monitor === 0).sort((a, b) => a.frame.x - b.frame.x)[0];

    // Mutter keeps the window's relative position (see docs/mutter.md,
    // "Workspaces and monitors"): it lands on the left of monitor 1, while the
    // focus is on the window already there.
    await s.eval(`global.get_window_actors().map(a => a.meta_window)
      .find(w => Number(w.get_id()) === ${left.id}).move_to_monitor(1); "ok"`);
    await s.waitFor(
      () => s.window(left.title),
      (w) => w.monitor === 1,
      { what: `${left.title} on monitor 1` },
    );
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

// The insert-time fit's flip would stack a window the user had put beside
// another, unlike what the drop preview showed, so a drop or move onto a side
// where the window cannot fit is refused, like swaps and flips are. The drag
// drop shares the path but cannot be driven in the sandbox.
test("min-size placement: a move beside a window it cannot fit next to is refused, not stacked", async (t) => {
  await withSession(t, { monitors: 2 }, async (s) => {
    s.spawn("1", "0", "1", "--min-width", "1200");
    const [first] = await s.waitForWindows(1);
    await s.focus(first.title);
    await s.keys("Super_L", "Alt_L", "l");
    await s.waitFor(
      () => s.window(first.title),
      (w) => w.monitor === 1,
      { what: `${first.title} on monitor 1` },
    );
    await s.settled();

    s.spawn("1", "0", "1", "--min-width", "1200");
    await s.waitForWindows(2);
    const before = await s.settled();

    // Both fill their monitor, so the move would put them side by side on
    // monitor 0: 1200 + 1200 never fits 1904px.
    const mark = s.logMark();
    await s.focus(first.title);
    await s.keys("Super_L", "Alt_L", "h");
    // Logged as the move picks its split, before acting.
    await s.waitForLog(/move left .*: insert next to/, mark);
    const after = await s.settled();
    for (const w of before) {
      const now = after.find((x) => x.id === w.id)!;
      assert.equal(rect(now.frame), rect(w.frame), `${w.title} did not move`);
      assert.equal(now.monitor, w.monitor, `${w.title} stayed on its monitor`);
    }
    assert.ok(
      s.logSince(mark).some((l) => /refused move left/.test(l)),
      "the move was refused",
    );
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
  await s.waitFor(
    () => s.window(first.title),
    (w) => w.monitor === 1,
    { what: `${first.title} on monitor 1` },
  );
  await s.settled();
  s.spawn("1", "0", "1", "--min-width", "1200");
  await s.waitForWindows(2);
  const all = await s.settled();
  return [all.find((w) => w.monitor === 0)!, all.find((w) => w.monitor === 1)!];
}

const center = (r: Rect): [number, number] => [r.x + Math.floor(r.width / 2), r.y + Math.floor(r.height / 2)];
// Inside the right-hand drop zone of a tile (the last quarter of its width).
const rightZone = (r: Rect): [number, number] => [
  r.x + Math.floor(r.width * 0.9),
  r.y + Math.floor(r.height / 2),
];

test("min-size placement: a drop beside a window it cannot fit next to snaps back", async (t) => {
  await withSession(t, { monitors: 2 }, async (s) => {
    const [host, dragged] = await oneWidePerMonitor(s);
    const mark = s.logMark();
    await s.drag(dragged.id, center(dragged.frame), rightZone(host.frame));
    await s.waitForLog(/drag end: .* -> split-insert/, mark);
    const after = await s.settled();
    for (const w of [host, dragged]) {
      const now = after.find((x) => x.id === w.id)!;
      assert.equal(rect(now.frame), rect(w.frame), `${w.title} on monitor ${w.monitor} did not move`);
      assert.equal(now.monitor, w.monitor, `${w.title} stayed on its monitor`);
    }
    assert.ok(
      s.logSince(mark).some((l) => /refused drop/.test(l)),
      "the drop was refused",
    );
    assert.deepEqual(await checkInvariants(s), []);
  });
});

test("min-size placement: a floating window dropped where it cannot fit stays floating", async (t) => {
  await withSession(t, { monitors: 2 }, async (s) => {
    const [host, dragged] = await oneWidePerMonitor(s);
    await s.focus(dragged.title);
    await s.keys("Super_L", "BackSpace");
    await s.waitFor(
      () => s.snapshot(),
      (snap) => snap.floating.some((f) => f.id === dragged.id),
      {
        what: `${dragged.title} to float`,
      },
    );
    const floated = await s.window(dragged.title);

    const mark = s.logMark();
    // A floating window tiles on drop only with Ctrl held.
    await s.drag(dragged.id, center(floated.frame), rightZone(host.frame), { ctrl: true });
    await s.waitForLog(/drag end: .* -> split-insert/, mark);
    await s.settled();
    const snap = await s.snapshot();
    assert.ok(
      snap.floating.some((f) => f.id === dragged.id),
      `${dragged.title} is still floating`,
    );
    assert.ok(!snap.tiles.some((t) => t.id === dragged.id), `${dragged.title} has no tile`);
    assert.equal(rect((await s.window(host.title)).frame), rect(host.frame), `${host.title} did not move`);
    assert.ok(
      s.logSince(mark).some((l) => /refused drop/.test(l)),
      "the drop was refused",
    );
  });
});

// The control: a drop that fits still goes where the preview showed. It
// guards against refusing drops that fit.
test("min-size placement: a drop that fits is still placed where it was dropped", async (t) => {
  await withSession(t, { monitors: 2 }, async (s) => {
    s.spawn("2", "300", "1");
    await s.waitForWindows(2);
    const [left, right] = (await s.settled()).sort((a, b) => a.frame.x - b.frame.x);
    const mark = s.logMark();
    // Onto the bottom zone of the left window: the pair stacks there.
    const bottom: [number, number] = [
      left.frame.x + Math.floor(left.frame.width / 2),
      left.frame.y + Math.floor(left.frame.height * 0.9),
    ];
    await s.drag(right.id, center(right.frame), bottom);
    await s.waitForLog(/drag end: .* -> split-insert/, mark);
    const after = await s.waitFor(
      () => s.settled(),
      (ws) => {
        const a = ws.find((w) => w.id === left.id)!,
          b = ws.find((w) => w.id === right.id)!;
        return a.frame.x === b.frame.x && b.frame.y > a.frame.y;
      },
      { what: `${right.title} stacked below ${left.title}` },
    );
    assertNoOverlap(after);
    assert.ok(!s.logSince(mark).some((l) => /refused drop/.test(l)), "the drop was accepted");
    assert.deepEqual(await checkInvariants(s), []);
  });
});

test("min-size placement: a stack move is refused when its hidden member cannot fit", async (t) => {
  await withSession(t, { monitors: 2 }, async (s) => {
    s.spawn("1", "0", "1", "--min-width", "1200");
    const [target] = await s.waitForWindows(1);
    await s.settled();
    await s.focus(target.title);
    await s.keys("Super_L", "Alt_L", "l");
    await s.waitFor(
      () => s.window(target.title),
      (w) => w.monitor === 1,
    );
    await s.settled();
    s.spawn("1", "0", "1", "--first-index", "2", "--min-width", "1200");
    await s.waitForWindows(2);
    const host = (await s.settled()).find((w) => w.monitor === 0)!;
    await s.focus(host.title);
    s.spawn("1", "0", "1", "--first-index", "3");
    await s.waitForWindows(3);
    const opened = await s.settled();
    const shown = opened.find((w) => short(w.title) === "w3")!;
    await s.focus(shown.title);
    await s.keys("Super_L", "Shift_L", "Alt_L", "h");
    await s.waitFor(
      async () => shapeOf(treeOn(await s.snapshot(), 0), short),
      (v) => v.startsWith("S("),
    );
    const before = await s.settled();
    const trees = (await s.snapshot()).trees;
    const mark = s.logMark();
    await s.keys("Super_L", "Alt_L", "l");
    await s.waitForLog(/refused move right/, mark);
    const after = await s.settled();
    assert.deepEqual((await s.snapshot()).trees, trees);
    for (const w of before) {
      const now = after.find((a) => a.id === w.id)!;
      assert.deepEqual(now.frame, w.frame);
      assert.equal(now.monitor, w.monitor);
      assert.equal(now.actor?.visible, w.actor?.visible);
    }
    assert.equal(await s.focusedId(), shown.id);
    assert.deepEqual(await checkInvariants(s), []);
  });
});

test("min-size placement: a stack key extracts only when the requested split fits", async (t) => {
  await withSession(t, {}, async (s) => {
    const [w1, w2] = (await openInTurn(s, 2, ["--min-width", "1200"])).sort((a, b) =>
      a.title.localeCompare(b.title),
    );
    await s.focus(w2.title);
    await s.keys("Super_L", "Shift_L", "Alt_L", "k");
    await s.waitFor(
      async () => shapeOf(treeOn(await s.snapshot(), 0), short),
      (v) => v === "S(w1, *w2)",
    );
    const before = await s.settled();
    const trees = (await s.snapshot()).trees;
    const mark = s.logMark();
    await s.keys("Super_L", "Shift_L", "Alt_L", "l");
    await s.waitForLog(/refused unstack right/, mark);
    const after = await s.settled();
    assert.deepEqual((await s.snapshot()).trees, trees);
    for (const w of before) {
      const now = after.find((a) => a.id === w.id)!;
      assert.deepEqual(now.frame, w.frame);
      assert.equal(now.actor?.visible, w.actor?.visible);
    }
    assert.equal(await s.focusedId(), w2.id);
    assert.equal((await s.window(w1.title)).actor?.visible, false);
    assert.deepEqual(await checkInvariants(s), []);
  });
});
