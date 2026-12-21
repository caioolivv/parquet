// SPDX-License-Identifier: GPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { stackInto, swapWindowsInTrees, type SplitNode } from "../src/model/LayoutTree.js";
import type { MinFrameSize } from "../src/model/MinSize.js";
import {
  ancestorSplits,
  fitInsertion,
  measureOverflow,
  refit,
  splitsAround,
  worsened,
  type FitEnv,
} from "../src/model/Refit.js";
import type { MetaWindow, WorkAreaRect } from "../src/model/types.js";
import { assertTreeConsistent, fakeWindow, leaf, split, type FakeWindow } from "./helpers.js";

const AREA: WorkAreaRect = { x: 0, y: 0, width: 1920, height: 1080 };
const AREA_2: WorkAreaRect = { x: 1920, y: 0, width: 1920, height: 1080 };

function env(table: Record<string, { width?: number; height?: number }>, gap = 0): FitEnv {
  const minSize: MinFrameSize = (window: MetaWindow) => {
    const entry = table[(window as FakeWindow).name] ?? {};
    return { width: entry.width ?? 0, height: entry.height ?? 0 };
  };
  return { minSize, gapInner: gap, gapOuter: gap };
}

function overflowOf(root: SplitNode, area: WorkAreaRect, e: FitEnv): Record<string, [number, number]> {
  const out: Record<string, [number, number]> = {};
  for (const [w, o] of measureOverflow([{ root, workArea: area }], e)) {
    out[(w as FakeWindow).name] = [o.width, o.height];
  }
  return out;
}

const [a, b, c, d] = ["a", "b", "c", "d"].map((n) => fakeWindow(n));

describe("refit after an orientation flip", () => {
  it("moves a carried-over ratio until the stacked window fits (issue #34)", () => {
    const e = env({ b: { height: 400 } });
    const root = split("vertical", 0.73, leaf(a), leaf(b));
    const before = measureOverflow([{ root, workArea: AREA }], e);
    root.axis = "horizontal"; // b would get 27% of 1080 = 292px
    assert.equal(refit([{ root, workArea: AREA, splits: splitsAround(root) }], e, before), true);
    assert.equal(root.ratio, 1 - 400 / 1080);
    assert.deepEqual(overflowOf(root, AREA, e), { a: [0, 0], b: [0, 0] });
  });

  it("leaves a ratio that already fits where it was", () => {
    const e = env({ a: { height: 300 }, b: { height: 200 } });
    const root = split("vertical", 0.6, leaf(a), leaf(b));
    const before = measureOverflow([{ root, workArea: AREA }], e);
    root.axis = "horizontal";
    assert.equal(refit([{ root, workArea: AREA, splits: splitsAround(root) }], e, before), true);
    assert.equal(root.ratio, 0.6);
  });

  it("refuses when the minimums together exceed the span, restoring the ratio", () => {
    const e = env({ a: { height: 600 }, b: { height: 600 } });
    const root = split("vertical", 0.73, leaf(a), leaf(b));
    const before = measureOverflow([{ root, workArea: AREA }], e);
    root.axis = "horizontal";
    assert.equal(refit([{ root, workArea: AREA, splits: splitsAround(root) }], e, before), false);
    assert.equal(root.ratio, 0.73);
  });

  it("re-fits a nested split whose tile changed shape", () => {
    // V(a, H(b, c)) flipped at the root: H(b, c) goes from 1080px tall to
    // half of that, and c's 400px does not fit at its 0.8 ratio.
    const e = env({ c: { height: 400 } });
    const inner = split("horizontal", 0.8, leaf(b), leaf(c));
    const root = split("vertical", 0.5, leaf(a), inner);
    const before = measureOverflow([{ root, workArea: AREA }], e);
    root.axis = "horizontal";
    assert.equal(refit([{ root, workArea: AREA, splits: splitsAround(root) }], e, before), true);
    assert.deepEqual(overflowOf(root, AREA, e).c, [0, 0]);
  });

  it("feeds a nested same-axis split's share back into its parent", () => {
    // V(a, H@0.9(b, c)) flipped to H(a, H@0.9(b, c)): the inner split runs
    // along the same axis now, so at 0.9 it needs ten times c's 200px from
    // the outer split, which cannot give that next to a. The inner split
    // has to move as well.
    const e = env({ a: { height: 300 }, c: { height: 200 } });
    const inner = split("horizontal", 0.9, leaf(b), leaf(c));
    const root = split("vertical", 0.5, leaf(a), inner);
    const before = measureOverflow([{ root, workArea: AREA }], e);
    root.axis = "horizontal";
    assert.equal(refit([{ root, workArea: AREA, splits: splitsAround(root) }], e, before), true);
    assert.deepEqual(overflowOf(root, AREA, e), { a: [0, 0], b: [0, 0], c: [0, 0] });
    assertTreeConsistent(root);
  });

  it("re-fits a parent and a same-axis child whose bounds block each other", () => {
    // V(a, H@0.65(b, c)) flipped at the root. The root's bounds use the inner
    // split's 0.65 share (858px for c) and the inner split's use the root's
    // 540px: both infeasible as they stand, but 300 / 390 / 390 fits.
    const e = env({ a: { height: 300 }, b: { height: 300 }, c: { height: 300 } });
    const inner = split("horizontal", 0.65, leaf(b), leaf(c));
    const root = split("vertical", 0.5, leaf(a), inner);
    const before = measureOverflow([{ root, workArea: AREA }], e);
    root.axis = "horizontal";
    assert.equal(refit([{ root, workArea: AREA, splits: splitsAround(root) }], e, before), true);
    assert.deepEqual(overflowOf(root, AREA, e), { a: [0, 0], b: [0, 0], c: [0, 0] });
  });

  for (const gap of [0, 8]) {
    for (const ratio of [0.5, 0.6, 0.65, 0.7, 0.72]) {
      it(`re-fits that flip with the inner split at ${ratio}, gaps ${gap}`, () => {
        const e = env({ a: { height: 300 }, b: { height: 300 }, c: { height: 300 } }, gap);
        const inner = split("horizontal", ratio, leaf(b), leaf(c));
        const root = split("vertical", 0.5, leaf(a), inner);
        const before = measureOverflow([{ root, workArea: AREA }], e);
        root.axis = "horizontal";
        assert.equal(refit([{ root, workArea: AREA, splits: splitsAround(root) }], e, before), true);
        assert.deepEqual(overflowOf(root, AREA, e), { a: [0, 0], b: [0, 0], c: [0, 0] });
      });
    }
  }
});

describe("refit after a swap", () => {
  it("moves the split only as far as the incoming window's minimum", () => {
    const e = env({ b: { width: 700 } });
    const root = split("vertical", 0.2, leaf(a), leaf(b));
    const before = measureOverflow([{ root, workArea: AREA }], e);
    swapWindowsInTrees([root], a, b); // b into the 384px tile
    const splits = ancestorSplits(root.first);
    assert.equal(refit([{ root, workArea: AREA, splits }], e, before), true);
    assert.equal(Math.round(root.ratio * 1920), 700);
    assert.deepEqual(overflowOf(root, AREA, e), { a: [0, 0], b: [0, 0] });
  });

  it("takes the gaps into account", () => {
    const e = env({ b: { width: 700 } }, 8);
    const root = split("vertical", 0.2, leaf(a), leaf(b));
    const before = measureOverflow([{ root, workArea: AREA }], e);
    swapWindowsInTrees([root], a, b);
    assert.equal(refit([{ root, workArea: AREA, splits: ancestorSplits(root.first) }], e, before), true);
    assert.deepEqual(overflowOf(root, AREA, e).b, [0, 0]);
  });

  it("refuses a cross-monitor swap when one tree cannot fit, restoring both", () => {
    // Monitor 0: a (min 1000) | d. Monitor 1: b (min 1000) | c (min 1000).
    // Swapping d and b fits monitor 1 (d has no minimum) but leaves
    // a | b on monitor 0: 2000px of minimums on 1920px.
    const e = env({ a: { width: 1000 }, b: { width: 1000 }, c: { width: 1000 } });
    const left = split("vertical", 0.6, leaf(a), leaf(d));
    const right = split("vertical", 0.5, leaf(b), leaf(c));
    const before = measureOverflow(
      [
        { root: left, workArea: AREA },
        { root: right, workArea: AREA_2 },
      ],
      e,
    );
    swapWindowsInTrees([left, right], d, b); // left gets a | b: 2000px of minimums
    const ok = refit(
      [
        { root: left, workArea: AREA, splits: ancestorSplits(left.second) },
        { root: right, workArea: AREA_2, splits: ancestorSplits(right.first) },
      ],
      e,
      before,
    );
    assert.equal(ok, false);
    assert.equal(left.ratio, 0.6);
    assert.equal(right.ratio, 0.5);
  });

  it("allows a change in a tree whose windows already overflowed, if none overflows more", () => {
    // a cannot fit beside b at any ratio; swapping c and d
    // elsewhere in the tree must still work.
    const e = env({ a: { width: 1200 }, b: { width: 800 } });
    const top = split("vertical", 0.5, leaf(a), leaf(b));
    const bottom = split("vertical", 0.5, leaf(c), leaf(d));
    const root = split("horizontal", 0.5, top, bottom);
    const before = measureOverflow([{ root, workArea: AREA }], e);
    assert.notDeepEqual(overflowOf(root, AREA, e).a, [0, 0]);
    swapWindowsInTrees([root], c, d);
    const splits = [...ancestorSplits(bottom.first), ...ancestorSplits(bottom.second)];
    assert.equal(refit([{ root, workArea: AREA, splits }], e, before), true);
  });

  it("allows a change that reduces an existing overflow", () => {
    // a's minimum is wider than the monitor, so it never fits; swapping it
    // from the 0.3 side to the 0.7 side still makes it overflow less.
    const e = env({ a: { width: 2000 } });
    const root = split("vertical", 0.3, leaf(a), leaf(b));
    const before = measureOverflow([{ root, workArea: AREA }], e);
    swapWindowsInTrees([root], a, b);
    assert.equal(refit([{ root, workArea: AREA, splits: ancestorSplits(root.first) }], e, before), true);
  });

  it("refuses a change that fixes one window's overflow by creating another's", () => {
    // a (min 1200) in the 576px side, b (min 800) in the other: swapping
    // them makes a overflow less but puts b, which fit, into 576px. The
    // rule is per window, so this is worse for b.
    const e = env({ a: { width: 1200 }, b: { width: 800 } });
    const root = split("vertical", 0.3, leaf(a), leaf(b));
    const before = measureOverflow([{ root, workArea: AREA }], e);
    swapWindowsInTrees([root], a, b);
    assert.equal(refit([{ root, workArea: AREA, splits: ancestorSplits(root.first) }], e, before), false);
    assert.equal(root.ratio, 0.3);
  });
});

describe("worsened", () => {
  it("lists windows whose overflow grew on either axis, and new windows that overflow", () => {
    const before = new Map([[a, { width: 10, height: 0 }]]);
    const after = new Map([
      [a, { width: 5, height: 1 }],
      [b, { width: 0, height: 0 }],
      [c, { width: 3, height: 0 }],
    ]);
    assert.deepEqual(worsened(before, after), [a, c]);
  });
});

describe("fitInsertion", () => {
  it("changes nothing when every window fits", () => {
    const e = env({ b: { width: 500 } });
    const nb = leaf(b);
    const root = split("vertical", 0.5, leaf(a), nb);
    assert.equal(fitInsertion(root, nb, AREA, e), "fits");
    assert.equal(root.ratio, 0.5);
  });

  it("widens the new window's half to its minimum (the 1200px repro)", () => {
    const e = env({ b: { width: 1200 } });
    const nb = leaf(b);
    const root = split("vertical", 0.5, leaf(a), nb);
    assert.equal(fitInsertion(root, nb, AREA, e), "refit");
    assert.equal(root.axis, "vertical");
    assert.deepEqual(overflowOf(root, AREA, e), { a: [0, 0], b: [0, 0] });
  });

  it("makes room for the window the insert split, too", () => {
    // a filled the monitor; c's insert halved it below its 1200px minimum.
    const e = env({ a: { width: 1200 } });
    const nc = leaf(c);
    const root = split("vertical", 0.5, leaf(a), nc);
    assert.equal(fitInsertion(root, nc, AREA, e), "refit");
    assert.deepEqual(overflowOf(root, AREA, e), { a: [0, 0], c: [0, 0] });
  });

  it("moves the ancestors of a nested insert", () => {
    // V(a, H(b, c)) with c new and 1200px wide: only the root can give it room.
    const e = env({ c: { width: 1200 } });
    const nc = leaf(c);
    const root = split("vertical", 0.5, leaf(a), split("horizontal", 0.5, leaf(b), nc));
    assert.equal(fitInsertion(root, nc, AREA, e), "refit");
    assert.deepEqual(overflowOf(root, AREA, e), { a: [0, 0], b: [0, 0], c: [0, 0] });
    assertTreeConsistent(root);
  });

  it("stacks the pair when side by side cannot fit", () => {
    // Both at least 1100px wide: never side by side on 1920px, but stacked
    // each gets the full width.
    const e = env({ a: { width: 1100 }, b: { width: 1100, height: 300 } });
    const nb = leaf(b);
    const root = split("vertical", 0.5, leaf(a), nb);
    assert.equal(fitInsertion(root, nb, AREA, e), "flipped");
    assert.equal(root.axis, "horizontal");
    assert.deepEqual(overflowOf(root, AREA, e), { a: [0, 0], b: [0, 0] });
  });

  it("is not held back by a window elsewhere that already overflows", () => {
    // V(H(a, b), c): a and b, both 700px tall, never fit stacked in 1080px
    // (a contained no-fit). d, inserted next to c, needs the stack: 1000px
    // each never fit side by side on 1920px.
    const e = env({
      a: { height: 700 },
      b: { height: 700 },
      c: { width: 1000 },
      d: { width: 1000, height: 300 },
    });
    const nd = leaf(d);
    const root = split(
      "vertical",
      0.5,
      split("horizontal", 0.5, leaf(a), leaf(b)),
      split("vertical", 0.5, leaf(c), nd),
    );
    assert.equal(fitInsertion(root, nd, AREA, e), "flipped");
    const now = overflowOf(root, AREA, e);
    assert.deepEqual(
      [now.c, now.d],
      [
        [0, 0],
        [0, 0],
      ],
    );
  });

  it("leaves the axis when neither way fits, and makes nothing worse", () => {
    const e = env({ a: { width: 1200, height: 600 }, b: { width: 1200, height: 600 } });
    const nb = leaf(b);
    const root = split("vertical", 0.5, leaf(a), nb);
    const after = overflowOf(root, AREA, e);
    assert.equal(fitInsertion(root, nb, AREA, e), "overflows");
    assert.equal(root.axis, "vertical");
    assert.equal(root.ratio, 0.5);
    const now = overflowOf(root, AREA, e);
    for (const name of ["a", "b"]) {
      assert.ok(now[name][0] <= after[name][0] && now[name][1] <= after[name][1], `${name} got worse`);
    }
  });
});

describe("overflow of a stack", () => {
  it("measures every member against the stack's tile, the hidden ones too", () => {
    const e = env({ b: { width: 1200 } });
    const left = leaf(a);
    const root = split("vertical", 0.5, left, leaf(c));
    stackInto(left, b);
    stackInto(left, a); // a shown again, b hidden
    assert.deepEqual(overflowOf(root, AREA, e), { a: [0, 0], b: [1200 - 960, 0], c: [0, 0] });
  });

  it("lets refit make room for a hidden member", () => {
    const e = env({ b: { width: 1200 } });
    const left = leaf(a);
    const root = split("vertical", 0.7, left, leaf(c));
    const before = measureOverflow([{ root, workArea: AREA }], e);
    stackInto(left, b);
    stackInto(left, a);
    root.ratio = 0.5; // as a swap or a resize might leave it
    assert.equal(refit([{ root, workArea: AREA, splits: [root] }], e, before), true);
    assert.ok(root.ratio * 1920 >= 1200, `room for b: ${root.ratio}`);
  });
});
