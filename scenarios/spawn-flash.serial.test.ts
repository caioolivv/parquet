// SPDX-License-Identifier: GPL-3.0-or-later

// A new window is never drawn outside its tile while it appears. One frame is
// enough to see, so this reads `trace` (every painted rectangle of every
// window): from its first visible frame a window stays inside its resting
// rectangle. The plain cases are guards only; the maximized-at-creation case
// fails without its fix, and a second such window stays a `todo`.

import assert from "node:assert/strict";
import { test } from "node:test";

import { rect } from "./lib/assert.js";
import { type Rect, withSession } from "./lib/session.js";
import { parseTrace } from "./lib/trace.js";

const inside = (a: Rect, b: Rect, tol = 2): boolean =>
  a.x >= b.x - tol &&
  a.y >= b.y - tol &&
  a.x + a.width <= b.x + b.width + tol &&
  a.y + a.height <= b.y + b.height + tol;

// `todo` names the issue tracking a known failure. `ownSize` requires every
// visible paint at the settled size: a size it chose itself is still a flash.
// `every` checks every window opened, not only the newest. `beside` opens an
// untraced window of another app first, so the case's own is the first of an
// unknown app, which goes through the hold.
const cases: Array<{
  label: string;
  args: string[];
  todo?: string;
  ownSize?: boolean;
  every?: boolean;
  beside?: boolean;
}> = [
  { label: "spawn: the sole window", args: ["1", "0", "1"] },
  // Without the hold, intermittently (about 1 run in 15), the second window
  // is drawn during the shell's fade-in at its spawn geometry, centered
  // (450x295+735+478 at opacity 170), before its tile placement lands.
  { label: "spawn: a second window", args: ["1", "0", "1"], ownSize: true, beside: true },
  { label: "spawn: a second window of the same app", args: ["2", "300", "1"], ownSize: true },
  // The same with a client 100ms slow to commit each size: deterministic
  // where the plain case is intermittent. A client over the hold's 400ms cap
  // would still be shown at its own size.
  {
    label: "spawn: a second window from a slow client",
    args: ["1", "0", "1", "--slow-commit", "100"],
    ownSize: true,
    beside: true,
  },
  // Three windows in a burst from a client 45ms slow to commit: a guard only.
  // The first two are each given a second tile while held, so the last commit
  // waits behind up to four others; past the hold's 400ms cap it would be shown
  // at its own size, the cap's accepted limit.
  {
    label: "spawn: windows opened in a burst from a slow client",
    args: ["3", "30", "1", "--slow-commit", "45"],
    ownSize: true,
    every: true,
  },
  // The shell's un-maximize stretch is sized for the restore rect (see
  // docs/mutter.md, "Maximize and fullscreen"), so a window maximized at
  // creation would be drawn past the screen's edges (2004x1124, then
  // 2210x1184) on its way into its tile. Fails without the un-maximize settle.
  { label: "spawn: a window maximized at creation", args: ["1", "0", "1", "--maximized"] },
  // A second window maximized at creation is drawn for a frame at its natural
  // size, centered, outside its half-tile (668x429+626+344 against
  // 976x1061+950+28): see docs/mutter.md, "Maximize and fullscreen".
  {
    label: "spawn: a second window maximized at creation",
    args: ["2", "300", "1", "--maximized"],
    todo: "known failure, tracked by #98",
  },
];

for (const { label, args, todo, ownSize, every, beside } of cases) {
  test(`${label} is never drawn outside its tile while it appears`, { todo }, async (t) => {
    await withSession(t, {}, async (s) => {
      if (beside) {
        s.spawn("1", "0", "1", "--app-id", "org.parquet.First");
        await s.waitForWindows(1);
        await s.settled();
      }
      const mark = s.logMark();
      await s.traceStart();
      s.spawn(...args);
      const count = Number(args[0]) + (beside ? 1 : 0);
      const ws = await s.waitForWindows(count);
      await s.settled();
      const lines = await s.traceStop();
      const sorted = ws.sort((a, b) => a.id - b.id);
      const newest = sorted[count - 1];
      const all = parseTrace(lines);
      const layers = all.filter((e) => e.id === newest.id);
      const drawn = layers.filter((e) => e.layer === "actor");
      assert.ok(drawn.length > 0, `no trace lines for ${newest.title}`);
      const rest = drawn[drawn.length - 1].drawn;
      // Its snapshot clones too: a transition's clone is all there is to see
      // of the window while the actor waits for its commit.
      const outside = layers
        .filter((d) => d.opacity > 0 && !inside(d.drawn, rest))
        .map((d) => `${d.ms}ms #${d.paint}: ${d.layer} ${rect(d.drawn)} op=${d.opacity}`);
      assert.deepEqual(outside, [], `${newest.title} drawn outside ${rect(rest)}`);
      if (ownSize) {
        const size = drawn[drawn.length - 1].frame;
        const resized = drawn
          .filter(
            (d) =>
              d.opacity > 0 &&
              (Math.abs(d.frame.width - size.width) > 2 || Math.abs(d.frame.height - size.height) > 2),
          )
          .map((d) => `${d.ms}ms #${d.paint}: frame ${rect(d.frame)} op=${d.opacity}`);
        assert.deepEqual(
          resized,
          [],
          `${newest.title} shown at a size other than ${size.width}x${size.height}`,
        );
      }
      // Every window, not only the newest: while visible, it is only ever at
      // the size of a tile the layout gave it (a later window changes that
      // tile, and its relayout is a placed window's transition), never at a
      // size of its own, and never before it has a tile at all.
      if (every) {
        for (const win of sorted) {
          const mine = all.filter((x) => x.id === win.id);
          const sizes = mine.flatMap((x) => (x.target ? [x.target] : []));
          const tiled = (f: Rect): boolean =>
            sizes.some((t) => Math.abs(f.width - t.width) <= 2 && Math.abs(f.height - t.height) <= 2);
          const off = mine
            .filter((e) => e.opacity > 0 && (!e.target || !tiled(e.frame)))
            .map(
              (e) =>
                `${e.ms}ms #${e.paint}: ${e.layer} at ${rect(e.drawn)} frame ${rect(e.frame)} op=${e.opacity}`,
            );
          assert.deepEqual(off, [], `${win.title} shown at a size of its own`);
        }
      }
      if (beside)
        assert.ok(
          s.logSince(mark).some((l) => l.includes(`holding ${newest.title}`)),
          "it was held",
        );
    });
  });
}

// A window still hidden by the hold is given a new tile before its client has
// redrawn at the first (Super+E 30ms after its first frame stacks the split);
// its slow client commits the old tile, then the new one. The hold must keep
// it hidden until the new tile, not show it at the old one on the first commit.
test("spawn flash: a held window given a new tile is first shown at the new one", async (t) => {
  await withSession(t, {}, async (s) => {
    s.spawn("1", "0", "1");
    const [first] = await s.waitForWindows(1);
    await s.settled();
    await s.keys("Shift_L");
    // Armed in the shell, so the chord lands at a fixed time after the new
    // window's first frame instead of after a log poll and a round trip.
    await s.eval(`const C = imports.gi.Clutter, G = imports.gi.GLib;
      global._testRetargeted = false;
      const id = global.display.connect("window-created", (_d, w) => {
        global.display.disconnect(id);
        const actor = w.get_compositor_private();
        const ff = actor.connect("first-frame", () => {
          actor.disconnect(ff);
          const evs = [[C.KEY_Super_L, C.KeyState.PRESSED], [C.KEY_e, C.KeyState.PRESSED],
            [C.KEY_e, C.KeyState.RELEASED], [C.KEY_Super_L, C.KeyState.RELEASED]];
          evs.forEach(([k, st], j) => G.timeout_add(G.PRIORITY_DEFAULT, 30 + j * 10, () => {
            global._testKb.notify_keyval(G.get_monotonic_time(), k, st);
            if (j === evs.length - 1) global._testRetargeted = true;
            return G.SOURCE_REMOVE;
          }));
        });
      });
      0`);
    await s.traceStart();
    s.spawn("1", "0", "1", "--slow-commit", "90", "--app-id", "org.parquet.Held");
    await s.waitFor(
      () => s.eval<boolean>("global._testRetargeted"),
      (v) => v,
      { what: "Super+E to be sent" },
    );
    const ws = await s.waitForWindows(2);
    await s.settled();
    const lines = await s.traceStop();
    const win = ws.find((w) => w.id !== first.id)!;
    const drawn = parseTrace(lines).filter((e) => e.id === win.id);
    const actor = drawn.filter((e) => e.layer === "actor");
    assert.ok(actor.length > 0, `no trace lines for ${win.title}`);
    const rest = actor[actor.length - 1];
    const off = drawn
      .filter(
        (e) =>
          e.opacity > 0 &&
          (!inside(e.drawn, rest.drawn) ||
            Math.abs(e.frame.width - rest.frame.width) > 2 ||
            Math.abs(e.frame.height - rest.frame.height) > 2),
      )
      .map(
        (e) => `${e.ms}ms #${e.paint}: ${e.layer} ${rect(e.drawn)} frame ${rect(e.frame)} op=${e.opacity}`,
      );
    assert.deepEqual(off, [], `${win.title} shown before it reached ${rect(rest.frame)}`);
    // Precondition, last: the chord did give it a new tile, stacked.
    assert.ok(rest.frame.width > rest.frame.height, `${win.title} was not restacked: ${rect(rest.frame)}`);
  });
});

// A window that cannot grow to its tile (non-resizable, so its maximum size
// is its own) is not kept hidden for a commit that never comes: it is visible
// soon after it is first traced, not only at the hold's cap.
// Of the same app as the window beside it, it is pre-sized, and has
// to come out the same.
for (const known of [false, true])
  test(`spawn: a window kept from its tile by its maximum size is not held to the cap${known ? ", of a known app" : ""}`, async (t) => {
    await withSession(t, {}, async (s) => {
      await s.traceStart();
      if (known) {
        s.spawn("2", "300", "1", "--fixed");
      } else {
        s.spawn("1", "0", "1", "--app-id", "org.parquet.First");
        await s.waitForWindows(1);
        s.spawn("1", "0", "1", "--fixed");
      }
      const ws = await s.waitForWindows(2);
      await s.settled();
      const lines = await s.traceStop();
      const fixed = ws.find((w) => w.title.endsWith(" fixed"));
      assert.ok(fixed, "no fixed window");
      const mine = parseTrace(lines).filter((e) => e.id === fixed.id && e.layer === "actor");
      assert.ok(mine.length > 0, `no trace lines for ${fixed.title}`);
      const shown = mine.find((e) => e.opacity > 0);
      assert.ok(shown, `${fixed.title} never shown`);
      const waitMs = Number(shown.ms) - Number(mine[0].ms);
      assert.ok(waitMs < 150, `${fixed.title} hidden for ${waitMs.toFixed(0)}ms after it was first traced`);
      // Precondition, last: the fixed window really is smaller than its tile.
      assert.ok(fixed.frame.width < 900, `fixed window grew to ${rect(fixed.frame)}`);
    });
  });
