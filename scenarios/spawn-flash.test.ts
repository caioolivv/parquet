// A new window is never drawn outside its tile while it appears: the
// invariant behind PR-33's spawn flash and the open PR-48 / PR-54 flashes. One
// frame is enough to see, and a screenshot or the event log misses it, so
// this reads `trace`: every painted frame's drawn rectangle of every window.
//
// From the first frame it is visible (opacity > 0), a new window must never be
// drawn outside the rectangle it finally rests at. The shell's map animation
// scales it up from within that rectangle, which is allowed.
//
// The plain cases are guards only: PR-33's flash came from Mutter
// auto-maximizing a window at creation, which spawn-windows.js does not
// trigger, and they pass on PR-33's parent too. The maximized case does fail
// before its fix (PR-43, below).
//
// A second window maximized at creation fails on main: PR-33's accepted
// maximized-spawn residual, now tracked by PR-54, kept as a `todo` case.

import assert from "node:assert/strict";
import { test } from "node:test";

import { rect } from "./lib/assert.js";
import { type Rect, withSession } from "./lib/session.js";
import { parseTrace } from "./lib/trace.js";

const inside = (a: Rect, b: Rect, tol = 2): boolean =>
  a.x >= b.x - tol && a.y >= b.y - tol &&
  a.x + a.width <= b.x + b.width + tol && a.y + a.height <= b.y + b.height + tol;

// `todo` names the open ROADMAP item tracking a known failure: the scenario
// still runs and reports its failure, without failing the suite. Drop it when
// that item lands.
const cases: Array<{ label: string; args: string[]; todo?: string }> = [
  { label: "spawn: the sole window", args: ["1", "0", "1"] },
  // Intermittent (about 1 run in 15): the second window is sometimes drawn
  // during the shell's fade-in at its spawn geometry, centred (450x295+735+478
  // at opacity 170), before its tile placement lands. The same PR-54 flash.
  {
    label: "PR-54: a second window",
    args: ["2", "300", "1"],
    todo: "intermittent known failure, tracked by PR-54",
  },
  // PR-43: the shell's un-maximize stretch was sized for the restore rect, so
  // a window maximized at creation was drawn past the screen's edges (2004x
  // 1124, then 2210x1184) on its way into its tile. Fails on PR-43's parent.
  { label: "PR-43: a window maximized at creation", args: ["1", "0", "1", "--maximized"] },
  // A second window maximized at creation is drawn for a frame at its natural
  // size, centred, outside its half-tile (668x429+626+344 against
  // 976x1061+950+28): the window-spawn-geometry flash.
  {
    label: "PR-54: a second window maximized at creation",
    args: ["2", "300", "1", "--maximized"],
    todo: "known failure, tracked by PR-54",
  },
];

for (const { label, args, todo } of cases) {
  test(`${label} is never drawn outside its tile while it appears`, { todo }, async (t) => {
    await withSession(t, {}, async (s) => {
      await s.traceStart();
      s.spawn(...args);
      const count = Number(args[0]);
      const ws = await s.waitForWindows(count);
      await s.settled();
      const lines = await s.traceStop();
      const newest = ws.sort((a, b) => a.id - b.id)[count - 1];
      const drawn = parseTrace(lines).filter((e) => e.layer === "actor" && e.id === newest.id);
      assert.ok(drawn.length > 0, `no trace lines for ${newest.title}`);
      const rest = drawn[drawn.length - 1].drawn;
      const outside = drawn
        .filter((d) => d.opacity > 0 && !inside(d.drawn, rest))
        .map((d) => `${d.ms}ms #${d.paint}: ${rect(d.drawn)} op=${d.opacity}`);
      assert.deepEqual(outside, [], `${newest.title} drawn outside ${rect(rest)}`);
    });
  });
}
