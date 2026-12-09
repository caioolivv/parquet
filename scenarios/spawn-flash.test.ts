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
// A plain second window was sometimes drawn at its spawn geometry before its
// tile (PR-54): since PR-54 a first buffer that is not its tile's size is kept
// hidden until the client redraws at the tile (SpawnHold).
//
// A second window maximized at creation still fails: PR-33's accepted
// maximized-spawn residual, which the hold does not reach (it goes through
// the un-maximize settle), kept as a `todo` case.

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
// `ownSize` also requires every visible paint to show the window at the size
// it settles at (Mutter's frame, which follows the buffer on screen): drawn
// inside its tile but at a size it chose itself is still a flash, the window
// growing into its tile. The shell's map animation only scales a buffer
// already at that size, so it passes.
const cases: Array<{ label: string; args: string[]; todo?: string; ownSize?: boolean }> = [
  { label: "spawn: the sole window", args: ["1", "0", "1"] },
  // PR-54: before its fix, intermittently (about 1 run in 15), the second
  // window was drawn during the shell's fade-in at its spawn geometry, centred
  // (450x295+735+478 at opacity 170), before its tile placement landed.
  { label: "PR-54: a second window", args: ["2", "300", "1"], ownSize: true },
  // The same with a client that takes 100ms longer to commit each new size:
  // deterministic where the plain case was intermittent. Before PR-54 it was
  // drawn on six paints at its own size, centred, while the shell faded it in
  // (352x234+784+539 at opacity 133, up to 654x420+633+353 at 249). A client
  // over the hold's 200ms cap would still be shown at its own size.
  { label: "PR-54: a second window from a slow client", args: ["2", "300", "1", "--slow-commit", "100"], ownSize: true },
  // PR-43: the shell's un-maximize stretch was sized for the restore rect, so
  // a window maximized at creation was drawn past the screen's edges (2004x
  // 1124, then 2210x1184) on its way into its tile. Fails on PR-43's parent.
  { label: "PR-43: a window maximized at creation", args: ["1", "0", "1", "--maximized"] },
  // A second window maximized at creation is drawn for a frame at its natural
  // size, centred, outside its half-tile (668x429+626+344 against
  // 976x1061+950+28): Mutter maximizes it before it was ever placed, and
  // un-maximizing it places it afresh, at the size the client picks, centred.
  {
    label: "PR-54: a second window maximized at creation",
    args: ["2", "300", "1", "--maximized"],
    todo: "known failure, tracked by the backlog item \"A second window maximized at creation still flashes for a frame\"",
  },
];

for (const { label, args, todo, ownSize } of cases) {
  test(`${label} is never drawn outside its tile while it appears`, { todo }, async (t) => {
    await withSession(t, {}, async (s) => {
      await s.traceStart();
      s.spawn(...args);
      const count = Number(args[0]);
      const ws = await s.waitForWindows(count);
      await s.settled();
      const lines = await s.traceStop();
      const newest = ws.sort((a, b) => a.id - b.id)[count - 1];
      const layers = parseTrace(lines).filter((e) => e.id === newest.id);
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
          .filter((d) => d.opacity > 0 &&
            (Math.abs(d.frame.width - size.width) > 2 || Math.abs(d.frame.height - size.height) > 2))
          .map((d) => `${d.ms}ms #${d.paint}: frame ${rect(d.frame)} op=${d.opacity}`);
        assert.deepEqual(resized, [], `${newest.title} shown at a size other than ${size.width}x${size.height}`);
      }
    });
  });
}
