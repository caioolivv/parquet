// SPDX-License-Identifier: GPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { computeFocusLayout, type FocusLayout } from "../src/model/FocusLayout.js";
import {
  focusFrames,
  focusLayout,
  type FrameSettings,
  gappedFrames,
  innerArea,
  scatterFrames,
  stackedMinSize,
  stackInset,
  tileFrames,
} from "../src/model/Frames.js";
import { applyGaps } from "../src/model/Gaps.js";
import { flattenToFrames, type LeafNode } from "../src/model/LayoutTree.js";
import { scatterRects } from "../src/model/Scatter.js";
import type { MetaWindow, WindowFrame, WorkAreaRect } from "../src/model/types.js";
import { framesByName, leaf, nameOf, split, windows } from "./helpers.js";

const WA: WorkAreaRect = { x: 0, y: 0, width: 1920, height: 1080 };
const SETTINGS: FrameSettings = { gapInner: 10, gapOuter: 0, stackTabHeight: 34 };
const NO_MIN = (): { width: number; height: number } => ({ width: 1, height: 1 });

// a | stack of b (shown) and c.
function stackedTree(): {
  tree: ReturnType<typeof split>;
  stack: LeafNode;
  a: MetaWindow;
  b: MetaWindow;
  c: MetaWindow;
} {
  const [a, b, c] = windows("a", "b", "c");
  const stack: LeafNode = { ...leaf(b), stack: [c, b] };
  return { tree: split("vertical", 0.5, leaf(a), stack), stack, a, b, c };
}

describe("innerArea", () => {
  it("insets the work area by the outer gap", () => {
    assert.deepEqual(innerArea(WA, { ...SETTINGS, gapOuter: 8 }), { x: 8, y: 8, width: 1904, height: 1064 });
  });

  it("takes a negative outer gap as none", () => {
    assert.deepEqual(innerArea(WA, { ...SETTINGS, gapOuter: -5 }), WA);
  });
});

describe("gappedFrames", () => {
  it("is the tree's tiles with the gaps as set", () => {
    const [a, b] = windows("a", "b");
    const tree = split("vertical", 0.5, leaf(a), leaf(b));
    const settings = { ...SETTINGS, gapOuter: 6 };
    assert.deepEqual(gappedFrames(tree, WA, settings), applyGaps(flattenToFrames(tree, WA), WA, 10, 6));
  });
});

describe("tileFrames", () => {
  it("shifts a tile whose minimum would spill off the far edge back inside, and says so", () => {
    const [a, b] = windows("a", "b");
    const tree = split("vertical", 0.5, leaf(a), leaf(b));
    const contained: string[] = [];
    const frames = tileFrames(
      tree,
      WA,
      SETTINGS,
      (w) => (w === b ? { width: 1200, height: 1 } : { width: 1, height: 1 }),
      (frame: WindowFrame, to: WindowFrame) => contained.push(`${nameOf(frame.window)} ${frame.x}->${to.x}`),
    );
    assert.deepEqual(framesByName(frames), { a: [0, 0, 955, 1080], b: [720, 0, 955, 1080] });
    assert.deepEqual(contained, ["b 965->720"]);
  });

  it("places a stack's windows below its strip, the hidden ones without animation", () => {
    const { tree } = stackedTree();
    const frames = tileFrames(tree, WA, SETTINGS, NO_MIN);
    // b's tile is [965, 0, 955, 1080]; the strip takes 34 and the gap 10.
    assert.deepEqual(framesByName(frames), {
      a: [0, 0, 955, 1080],
      b: [965, 44, 955, 1036],
      c: [965, 44, 955, 1036],
    });
    assert.deepEqual(
      frames.filter((f) => f.instant).map((f) => nameOf(f.window)),
      ["c"],
    );
  });
});

describe("stackedMinSize", () => {
  it("adds the strip and the gap under it to the height", () => {
    assert.deepEqual(stackedMinSize({ width: 300, height: 200 }, SETTINGS), { width: 300, height: 244 });
  });

  it("takes a negative inner gap as none", () => {
    assert.deepEqual(stackedMinSize({ width: 300, height: 200 }, { ...SETTINGS, gapInner: -4 }), {
      width: 300,
      height: 234,
    });
  });
});

describe("stackInset", () => {
  it("is the strip and the gap under it", () => {
    assert.equal(stackInset({ x: 965, y: 0, width: 955, height: 1080 }, 2, SETTINGS), 44);
  });

  it("shrinks with the strip on a short tile", () => {
    // The strip takes at most a third of the tile: 30 of 90, then the gap.
    assert.equal(stackInset({ x: 0, y: 0, width: 400, height: 90 }, 2, SETTINGS), 40);
  });
});

describe("focusLayout", () => {
  it("lays focus mode out in the work area less the outer gap, with the inner gap", () => {
    const focus = { side: "bottom" as const, fraction: 0.9, thumbnailSize: 120, iconOverhang: 12 };
    const settings = { ...SETTINGS, gapOuter: 8 };
    assert.deepEqual(
      focusLayout(WA, settings, focus, 3),
      computeFocusLayout(
        {
          area: { x: 8, y: 8, width: 1904, height: 1064 },
          side: "bottom",
          thumbnailSize: 120,
          fraction: 0.9,
          gap: 10,
          iconOverhang: 12,
        },
        3,
      ),
    );
  });
});

describe("focusFrames", () => {
  const layout = {
    centered: { x: 100, y: 0, width: 800, height: 600 },
    hidden: { x: 400, y: 200, width: 120, height: 120 },
  } as FocusLayout;
  const inner: WorkAreaRect = { x: 0, y: 0, width: 1000, height: 700 };

  it("gives the centered window the centered frame and every other the hidden square, without animation", () => {
    const [a, b, c] = windows("a", "b", "c");
    const frames = focusFrames(
      [a, b, c],
      b,
      layout,
      inner,
      NO_MIN,
      () => false,
      () => [],
    );
    assert.deepEqual(framesByName(frames), {
      a: [400, 200, 120, 120],
      b: [100, 0, 800, 600],
      c: [400, 200, 120, 120],
    });
    assert.deepEqual(
      frames.filter((f) => f.instant).map((f) => nameOf(f.window)),
      ["a", "c"],
    );
  });

  it("keeps the centered window inside the area at its minimum", () => {
    const [a, b] = windows("a", "b");
    const frames = focusFrames(
      [a, b],
      a,
      layout,
      inner,
      (w) => (w === a ? { width: 950, height: 1 } : { width: 1, height: 1 }),
      () => false,
      () => [],
    );
    assert.deepEqual(framesByName(frames).a, [50, 0, 800, 600]);
  });

  it("leaves a thumbnail out of sight what `kept` gives it, in its place", () => {
    const [a, b, c] = windows("a", "b", "c");
    const kept = (window: MetaWindow): WindowFrame[] => [{ window, x: 1, y: 2, width: 3, height: 4 }];
    const frames = focusFrames([a, b, c], a, layout, inner, NO_MIN, (w) => w === b, kept);
    assert.deepEqual(
      frames.map((f) => nameOf(f.window)),
      ["a", "b", "c"],
    );
    assert.deepEqual(framesByName(frames).b, [1, 2, 3, 4]);
    assert.deepEqual(
      focusFrames(
        [a, b, c],
        a,
        layout,
        inner,
        NO_MIN,
        (w) => w === b,
        () => [],
      ).map((f) => nameOf(f.window)),
      ["a", "c"],
    );
  });
});

describe("scatterFrames", () => {
  const inner: WorkAreaRect = { x: 0, y: 0, width: 1000, height: 800 };

  it("scatters each window at its own size, or a share of the area, never below its minimum", () => {
    const [a, b, c] = windows("a", "b", "c");
    const natural = (w: MetaWindow): WorkAreaRect | null =>
      w === a ? { x: 0, y: 0, width: 500, height: 400 } : null;
    const minSize = (w: MetaWindow): { width: number; height: number } =>
      w === c ? { width: 600, height: 10 } : { width: 1, height: 1 };
    const frames = scatterFrames([a, b, c], inner, natural, 0.4, minSize);
    assert.deepEqual(
      frames.map((f) => nameOf(f.window)),
      ["a", "b", "c"],
    );
    assert.deepEqual(
      frames.map(({ x, y, width, height }) => ({ x, y, width, height })),
      scatterRects(inner, [
        { width: 500, height: 400 },
        { width: 400, height: 320 },
        { width: 600, height: 320 },
      ]),
    );
  });
});
