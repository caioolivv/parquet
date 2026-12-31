// SPDX-License-Identifier: GPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { drawnOffItsWay, leaps, movesAwayFromTarget, parseTrace } from "../scenarios/lib/trace.js";

// Frames: the left and right halves of a 1920px monitor.
const LEFT = "948x1032+8+40";
const RIGHT = "948x1032+964+40";

const actor = (paint: number, x: number, op: number, frame: string): string =>
  `${paint}.0ms #${paint} w7: "a" drawn 948x1032+${x}+40 op=${op} scale=1.000,1.000 frame ${frame}`;
const clone = (paint: number, x: number, op: number, frame: string): string =>
  `${paint}.0ms #${paint} c7: "a" drawn 948x1032+${x}+40 op=${op} frame ${frame}`;

describe("parseTrace", () => {
  it("reads actor and clone lines, and skips gone and unnamed ones", () => {
    const entries = parseTrace([
      actor(1, 8, 255, LEFT),
      clone(1, 8, 255, RIGHT),
      "1.0ms #1 clone@3: drawn 10x10+0+0 op=255",
      "2.0ms #2 c7: gone",
    ]);
    assert.deepEqual(
      entries.map((e) => [e.layer, e.id, e.frame.x]),
      [
        ["actor", 7, 8],
        ["clone", 7, 964],
      ],
    );
  });

  it("reads the shell's own size-change snapshot, and skips it while pending", () => {
    const entries = parseTrace([
      `1.0ms #1 s7: "a" pending frame 1920x1048+0+32`,
      `2.0ms #2 s7: "a" drawn 1920x1048+0+32 op=255 frame ${RIGHT} target ${RIGHT}`,
      "3.0ms #3 s7: gone",
    ]);
    assert.deepEqual(
      entries.map((e) => [e.layer, e.id, e.drawn.width, e.target?.x]),
      [["shell", 7, 1920, 964]],
    );
  });
});

describe("parseTrace, per monitor", () => {
  it("reads the monitor and its own paint count, and none from older traces", () => {
    const entries = parseTrace([
      `1.0ms #45@1:23 w7: "a" drawn 948x1032+8+40 op=255 scale=1.000,1.000 frame ${LEFT}`,
      actor(46, 8, 255, LEFT),
      "2.0ms #47@0:24 w7: gone",
    ]);
    assert.deepEqual(
      entries.map((e) => [e.paint, e.monitor, e.monitorPaint]),
      [
        [45, 1, 23],
        [46, undefined, undefined],
      ],
    );
  });

  it("reads the drop preview, which movesAwayFromTarget does not follow", () => {
    const lines = [
      `1.0ms #1@0:1 p0: "preview" drawn 948x1032+964+40 op=102 frame ${RIGHT}`,
      `2.0ms #2@0:2 p0: "preview" drawn 948x1032+8+40 op=102 frame ${LEFT}`,
    ];
    assert.deepEqual(
      parseTrace(lines).map((e) => [e.layer, e.drawn.x]),
      [
        ["preview", 964],
        ["preview", 8],
      ],
    );
    assert.deepEqual(movesAwayFromTarget(lines), []);
  });
});

describe("movesAwayFromTarget", () => {
  it("accepts an ease toward the frame", () => {
    assert.deepEqual(
      movesAwayFromTarget([actor(1, 8, 255, RIGHT), actor(2, 400, 255, RIGHT), actor(3, 964, 255, RIGHT)]),
      [],
    );
  });

  it("flags a restart from the logical frame (a cascade superseded mid-flight)", () => {
    // Heading right, drawn at 600; the swap back sends it left, and the new
    // cascade starts from the old logical position (964) instead of 600.
    const out = movesAwayFromTarget([actor(1, 600, 255, RIGHT), actor(2, 964, 255, LEFT)]);
    assert.equal(out.length, 1);
    assert.match(out[0], /a \(actor\): 592 -> 956px/);
  });

  it("follows the clone while the actor is hidden, and flags it jumping", () => {
    // A crossfade mid-flight (actor visible at 600), superseded: the actor is
    // hidden and a fresh clone appears at the logical frame (964).
    const out = movesAwayFromTarget([
      actor(1, 600, 255, RIGHT),
      actor(2, 964, 0, LEFT),
      clone(2, 964, 255, LEFT),
    ]);
    assert.equal(out.length, 1);
    assert.match(out[0], /actor -> clone/);
  });

  it("judges against the target tile, which a resize reaches before the frame", () => {
    // From a real trace: a crossfade mid-flight toward the left 70% tile is
    // superseded by a swap back to the right 30%. The restart puts a fresh
    // clone at the old frame, which Mutter still reports until the client
    // commits the resize (see docs/mutter.md, "Size and position changes").
    // Only the target shows the jump.
    const w = (paint: number, drawn: string, op: number, frame: string, target?: string): string =>
      `${paint}.0ms #${paint} w7: "a" drawn ${drawn} op=${op} scale=1.000,1.000 frame ${frame}` +
      (target ? ` target ${target}` : "");
    const c = (paint: number, drawn: string, frame: string, target?: string): string =>
      `${paint}.0ms #${paint} c7: "a" drawn ${drawn} op=255 frame ${frame}` +
      (target ? ` target ${target}` : "");
    const WIDE = "1332x1032+8+40";
    const NARROW = "564x1032+1348+40";
    const lines = (withTarget: boolean): string[] => [
      w(7, "1078x1061+476+28", 255, WIDE, withTarget ? WIDE : undefined),
      w(8, "1360x1061+-6+28", 0, WIDE, withTarget ? NARROW : undefined),
      c(8, WIDE, WIDE, withTarget ? NARROW : undefined),
    ];
    assert.equal(movesAwayFromTarget(lines(true)).length, 1);
    assert.deepEqual(movesAwayFromTarget(lines(false)), []);
  });

  it("accepts a transition taking over in place", () => {
    // At rest on the right; the transition hides the actor behind a clone
    // where it was, then crossfades left, and the clone goes.
    assert.deepEqual(
      movesAwayFromTarget([
        actor(1, 964, 255, RIGHT),
        actor(2, 964, 0, LEFT),
        clone(2, 964, 255, LEFT),
        actor(3, 700, 255, LEFT),
        clone(3, 700, 128, LEFT),
        actor(4, 8, 255, LEFT),
        "4.0ms #4 c7: gone",
      ]),
      [],
    );
  });

  it("lets an ease carry on for a paint after its target changed", () => {
    // The key was pressed (new target: left) but the relayout has not run
    // yet: the cascade toward the right goes on for one more paint, slowing.
    const a = (paint: number, x: number, target: string): string =>
      `${paint}.0ms #${paint} w7: "a" drawn 976x1061+${x - 14}+28 op=255 scale=1.000,1.000 ` +
      `at 948x1032+${x}+40 frame ${RIGHT} target ${target}`;
    assert.deepEqual(
      movesAwayFromTarget([a(1, 500, RIGHT), a(2, 560, RIGHT), a(3, 610, LEFT), a(4, 560, LEFT)]),
      [],
    );
    // ... but not a jump the same way, longer than the step before it.
    assert.equal(movesAwayFromTarget([a(1, 500, RIGHT), a(2, 560, RIGHT), a(3, 964, LEFT)]).length, 1);
  });

  it("lets an ease carry on further in a paint that came late, but no faster", () => {
    // From a real trace: the paint after the key took 41ms after ones of 17ms.
    const a = (paint: number, ms: number, x: number, target: string): string =>
      `${ms}.0ms #${paint}@0:${paint} w7: "a" drawn 976x1061+${x - 14}+28 op=255 scale=1.000,1.000 ` +
      `at 948x1032+${x}+40 frame ${RIGHT} target ${target}`;
    const ease = [a(1, 100, 500, RIGHT), a(2, 117, 565, RIGHT)];
    assert.deepEqual(movesAwayFromTarget([...ease, a(3, 158, 661, LEFT)]), []);
    assert.equal(movesAwayFromTarget([...ease, a(3, 158, 760, LEFT)]).length, 1);
    // 200ms late, there is time for a step past the tile it was easing to.
    assert.deepEqual(movesAwayFromTarget([...ease, a(3, 317, 964, LEFT)]), []);
    assert.equal(movesAwayFromTarget([...ease, a(3, 317, 1264, LEFT)]).length, 1);
    // As long a wait, but the paints between showed the window standing still.
    assert.equal(movesAwayFromTarget([...ease, a(6, 158, 661, LEFT)]).length, 1);
  });

  it("lets an ease start in the paint its target changes in, straight for the old one", () => {
    // From a real trace: a swap's crossfade had its first step in the paint
    // that showed the next key's target, before the relayout.
    const WIDE = "1332x1032+8+40";
    const NARROW = "564x1032+1348+40";
    const a = (paint: number, at: string, target: string): string =>
      `${paint}.0ms #${paint} w7: "a" drawn ${at} op=255 scale=1.000,1.000 at ${at} frame ${WIDE} target ${target}`;
    const rest = a(1, NARROW, WIDE);
    assert.deepEqual(movesAwayFromTarget([rest, a(2, "701x1032+1108+40", NARROW)]), []);
    // The same way at the wrong width, too far at once, or with no new target.
    assert.equal(movesAwayFromTarget([rest, a(2, "564x1032+1108+40", NARROW)]).length, 1);
    assert.equal(movesAwayFromTarget([rest, a(2, "1255x1032+142+40", NARROW)]).length, 1);
    assert.equal(movesAwayFromTarget([a(1, NARROW, NARROW), a(2, "701x1032+1108+40", NARROW)]).length, 1);
  });

  it("places an actor by its drawn frame, not its shadow-inclusive extents", () => {
    // A crossfade handing over from clone to actor at the same spot: the
    // actor's extents are off-center by its scaled shadow, its frame is not.
    assert.deepEqual(
      movesAwayFromTarget([
        clone(1, 600, 255, LEFT),
        `2.0ms #2 w7: "a" drawn 1100x1061+560+28 op=255 scale=1.900,1.000 at 948x1032+600+40 frame ${LEFT}`,
      ]),
      [],
    );
  });

  it("ignores a window with no visible layer", () => {
    assert.deepEqual(movesAwayFromTarget([actor(1, 600, 0, RIGHT), actor(2, 8, 0, RIGHT)]), []);
  });

  it("follows the actor, not the shell's own snapshot over it", () => {
    assert.deepEqual(
      movesAwayFromTarget([
        actor(1, 600, 255, RIGHT),
        `1.0ms #1 s7: "a" drawn 948x1032+8+40 op=255 frame ${RIGHT}`,
        actor(2, 800, 255, RIGHT),
        `2.0ms #2 s7: "a" drawn 948x1032+0+40 op=200 frame ${RIGHT}`,
      ]),
      [],
    );
  });
});

describe("drawnOffItsWay", () => {
  const at = (paint: number, x: number, frame: string, target: string): string =>
    `${paint}.0ms #${paint} w7: "a" drawn 948x1032+${x}+40 op=255 scale=1.000,1.000 at 948x1032+${x}+40 frame ${frame} target ${target}`;

  it("finds a window drawn past its target on the first paint, which an ease never does", () => {
    // Frame still on the right, going left; the cascade's offset came on top.
    const lines = [at(1, 1917, RIGHT, LEFT), at(2, 1770, RIGHT, LEFT), at(3, 700, LEFT, LEFT)];
    assert.equal(drawnOffItsWay(lines).length, 2);
    assert.deepEqual(movesAwayFromTarget(lines), []);
  });

  it("accepts an ease between the two tiles", () => {
    assert.deepEqual(
      drawnOffItsWay([at(1, 964, RIGHT, LEFT), at(2, 600, RIGHT, LEFT), at(3, 8, LEFT, LEFT)]),
      [],
    );
  });
});

describe("leaps", () => {
  const at = (paint: number, x: number, frame: string, target: string): string =>
    `${paint}.0ms #${paint} w7: "a" drawn 948x1032+${x}+40 op=255 scale=1.000,1.000 at 948x1032+${x}+40 frame ${frame} target ${target}`;

  it("finds a window jumping from one tile to the other without animating", () => {
    assert.equal(leaps([at(1, 964, RIGHT, LEFT), at(2, 8, LEFT, LEFT)]).length, 1);
  });

  it("accepts an ease, whose steps are a fraction of the way", () => {
    assert.deepEqual(
      leaps([at(1, 964, RIGHT, LEFT), at(2, 810, RIGHT, LEFT), at(3, 400, LEFT, LEFT), at(4, 8, LEFT, LEFT)]),
      [],
    );
  });
});
