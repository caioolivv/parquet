// SPDX-License-Identifier: GPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  chooseInsertion,
  emptyMonitorInDirection,
  isCenteredOn,
  PERP_TOL,
  sideOfTile,
} from "../src/model/Insertion.js";
import type { WindowFrame, WorkAreaRect } from "../src/model/types.js";
import { fakeWindow } from "./helpers.js";

function frame(x: number, y: number, width: number, height: number): WindowFrame {
  return { window: fakeWindow(`${width}x${height}+${x}+${y}`), x, y, width, height };
}

function area(x: number, y: number, width: number, height: number): WorkAreaRect {
  return { x, y, width, height };
}

// The sandbox's layout: two 1920x1080 monitors side by side, the top bar
// (32px) on monitor 0 only.
const MON0 = area(0, 32, 1920, 1048);
const MON1 = area(1920, 0, 1920, 1080);

describe("chooseInsertion", () => {
  describe("within one monitor (no work areas): unchanged behavior", () => {
    // Two columns of a 1920x1048 work area.
    const left = frame(0, 32, 960, 1048);
    const right = frame(960, 32, 960, 1048);
    // The right column's top half.
    const topRight = frame(960, 32, 960, 524);
    const bottomRight = frame(960, 556, 960, 524);

    it("splits side by side when the heights match, the mover on its own side", () => {
      assert.deepEqual(chooseInsertion("left", right, left), { axis: "vertical", place: "after" });
      assert.deepEqual(chooseInsertion("right", left, right), { axis: "vertical", place: "before" });
    });

    it("tolerates edges up to PERP_TOL apart, and no further", () => {
      const nudged = frame(960, 32 + PERP_TOL, 960, 1048 - PERP_TOL);
      assert.equal(chooseInsertion("left", nudged, left).axis, "vertical");
      const beyond = frame(960, 32 + PERP_TOL + 1, 960, 1048 - PERP_TOL - 1);
      assert.equal(chooseInsertion("left", beyond, left).axis, "horizontal");
    });

    it("stacks next to a taller target, on the side of the mover's center", () => {
      assert.deepEqual(chooseInsertion("left", topRight, left), { axis: "horizontal", place: "before" });
      assert.deepEqual(chooseInsertion("left", bottomRight, left), { axis: "horizontal", place: "after" });
    });

    it("mirrors all of that for vertical moves", () => {
      const top = frame(0, 32, 1920, 524);
      const bottom = frame(0, 556, 1920, 524);
      assert.deepEqual(chooseInsertion("up", bottom, top), { axis: "horizontal", place: "after" });
      assert.deepEqual(chooseInsertion("down", top, bottom), { axis: "horizontal", place: "before" });
      const bottomLeft = frame(0, 556, 960, 524);
      const bottomRightHalf = frame(960, 556, 960, 524);
      assert.deepEqual(chooseInsertion("up", bottomLeft, top), { axis: "vertical", place: "before" });
      assert.deepEqual(chooseInsertion("up", bottomRightHalf, top), { axis: "vertical", place: "after" });
    });

    it("compares absolute pixels when both work areas are the same one", () => {
      assert.deepEqual(
        chooseInsertion("left", topRight, left, MON0, MON0),
        chooseInsertion("left", topRight, left),
      );
    });
  });

  describe("across monitors (each frame against its own work area)", () => {
    it("puts a window filling one monitor beside one filling the other, despite the top bar", () => {
      const back = frame(1920, 0, 1920, 1080);
      const stayed = frame(0, 32, 1920, 1048);
      // Absolute pixels disagree by the bar's 32px: comparing them would stack it.
      assert.equal(chooseInsertion("left", back, stayed).axis, "horizontal");
      assert.deepEqual(chooseInsertion("left", back, stayed, MON1, MON0), {
        axis: "vertical",
        place: "after",
      });
      assert.deepEqual(chooseInsertion("right", stayed, back, MON0, MON1), {
        axis: "vertical",
        place: "before",
      });
    });

    it("matches full-height windows on monitors of different resolutions", () => {
      const big = area(0, 0, 2560, 1440);
      const small = area(2560, 0, 1920, 1080);
      const src = frame(2560, 0, 1920, 1080);
      const tgt = frame(1280, 0, 1280, 1440);
      assert.deepEqual(chooseInsertion("left", src, tgt, small, big), { axis: "vertical", place: "after" });
    });

    it("matches a monitor's top half with the other's top half", () => {
      const src = frame(1920, 0, 1920, 540);
      const tgt = frame(960, 32, 960, 524);
      assert.deepEqual(chooseInsertion("left", src, tgt, MON1, MON0), { axis: "vertical", place: "after" });
    });

    it("still stacks a full-height window entering next to half of a stack", () => {
      const src = frame(1920, 0, 1920, 1080);
      const topRight = frame(960, 32, 960, 524);
      const bottomRight = frame(960, 556, 960, 524);
      // Its center sits at 0.5 of its monitor, below the top half's 0.25 and
      // above the bottom half's 0.75.
      assert.deepEqual(chooseInsertion("left", src, topRight, MON1, MON0), {
        axis: "horizontal",
        place: "after",
      });
      assert.deepEqual(chooseInsertion("left", src, bottomRight, MON1, MON0), {
        axis: "horizontal",
        place: "before",
      });
    });

    it("still stacks when the relative edges differ by more than the tolerance", () => {
      // Target covers 0.05..1.0 of its work area: 52px short at the top,
      // more than PERP_TOL on either monitor.
      const src = frame(1920, 0, 1920, 1080);
      const tgt = frame(0, 32 + 52, 1920, 1048 - 52);
      assert.equal(chooseInsertion("left", src, tgt, MON1, MON0).axis, "horizontal");
    });

    it("never tolerates more than PERP_TOL on the smaller monitor", () => {
      const big = area(0, 0, 3840, 2160);
      const small = area(3840, 0, 1280, 720);
      const src = frame(3840, 0, 1280, 720);
      // 2160 * (PERP_TOL + 1) / 720 px short: PERP_TOL + 1 on the small scale.
      const short = Math.ceil((2160 * (PERP_TOL + 1)) / 720);
      const tgt = frame(1920, short, 1920, 2160 - short);
      assert.equal(chooseInsertion("left", src, tgt, small, big).axis, "horizontal");
      // PERP_TOL - 1 on the small scale: inside, clear of float rounding.
      const within = Math.floor((2160 * (PERP_TOL - 1)) / 720);
      const near = frame(1920, within, 1920, 2160 - within);
      assert.equal(chooseInsertion("left", src, near, small, big).axis, "vertical");
    });

    it("judges each tile against its own monitor even where the pixels line up", () => {
      // Top-aligned 1080 and 1440 monitors. The target covers the taller
      // monitor's top three quarters, y=0..1080, exactly the source's pixels,
      // but it is only part of its monitor, so the window is stacked.
      const tall = area(0, 0, 2560, 1440);
      const short = area(2560, 0, 1920, 1080);
      const src = frame(2560, 0, 1920, 1080);
      const tgt = frame(1280, 0, 1280, 1080);
      assert.equal(chooseInsertion("left", src, tgt).axis, "vertical");
      assert.equal(chooseInsertion("left", src, tgt, short, tall).axis, "horizontal");
    });

    it("mirrors the rule for monitors stacked one above the other", () => {
      const upper = area(0, 32, 1920, 1048);
      const lower = area(0, 1080, 2560, 1440);
      const src = frame(0, 1080, 2560, 1440);
      const tgt = frame(0, 32, 1920, 1048);
      assert.deepEqual(chooseInsertion("up", src, tgt, lower, upper), { axis: "horizontal", place: "after" });
      assert.deepEqual(chooseInsertion("down", tgt, src, upper, lower), {
        axis: "horizontal",
        place: "before",
      });
      // A left half entering a full-width window splits it side by side.
      const leftHalf = frame(0, 1080, 1280, 1440);
      assert.deepEqual(chooseInsertion("up", leftHalf, tgt, lower, upper), {
        axis: "vertical",
        place: "before",
      });
    });
  });
});

describe("isCenteredOn", () => {
  const tile = { x: 0, y: 32, width: 2560, height: 1408 };

  it("is true for a window centered on the tile (Mutter moving it back after a scale change)", () => {
    assert.equal(isCenteredOn({ x: 328, y: 188, width: 1904, height: 1064 }, tile), true);
  });

  it("is false for a window that landed in the tile's left quarter", () => {
    assert.equal(isCenteredOn({ x: 8, y: 40, width: 600, height: 1392 }, tile), false);
  });

  it("is false for a half-width window moved across monitors", () => {
    // Its center is a quarter of the way into monitor 1's full-width tile.
    assert.equal(
      isCenteredOn(
        { x: 1928, y: 24, width: 948, height: 1032 },
        { x: 1920, y: 0, width: 1920, height: 1080 },
      ),
      false,
    );
  });

  it("is false for a window that landed in the tile's bottom quarter", () => {
    assert.equal(isCenteredOn({ x: 800, y: 1200, width: 960, height: 200 }, tile), false);
  });

  it("is false for an empty tile", () => {
    assert.equal(
      isCenteredOn({ x: 0, y: 0, width: 10, height: 10 }, { x: 0, y: 0, width: 0, height: 0 }),
      false,
    );
  });
});

describe("emptyMonitorInDirection", () => {
  const left = area(0, 0, 1920, 1080);
  const right = { monitorIndex: 1, area: area(1920, 0, 1920, 1080) };
  const below = { monitorIndex: 2, area: area(0, 1080, 1920, 1080) };

  it("finds the monitor beyond the edge a tile sits on", () => {
    assert.equal(emptyMonitorInDirection(left, area(960, 0, 960, 1080), "right", [right, below]), 1);
    assert.equal(emptyMonitorInDirection(left, area(0, 540, 960, 540), "down", [right, below]), 2);
  });

  it("finds none for a tile away from that edge", () => {
    // The top-left of a 2x2 grid shares no border with the monitor to the right.
    assert.equal(emptyMonitorInDirection(left, area(0, 0, 960, 540), "right", [right, below]), null);
  });

  it("finds none beyond an edge with no monitor across from the tile", () => {
    const farBelow = { monitorIndex: 3, area: area(3000, 1080, 800, 600) };
    assert.equal(emptyMonitorInDirection(left, area(0, 540, 960, 540), "down", [farBelow]), null);
  });

  it("takes the nearer of two monitors on that side", () => {
    const far = { monitorIndex: 4, area: area(4000, 0, 1920, 1080) };
    assert.equal(emptyMonitorInDirection(left, area(960, 0, 960, 1080), "right", [far, right]), 1);
  });
});

describe("sideOfTile", () => {
  const tile = area(0, 0, 1000, 400);

  it("picks the edge the frame is nearer, relative to the tile's size", () => {
    // 300px right of center in a 1000px-wide tile beats 100px below in a 400px-tall one.
    assert.deepEqual(sideOfTile(area(650, 150, 200, 200), tile), { axis: "vertical", place: "after" });
    assert.deepEqual(sideOfTile(area(450, 250, 100, 100), tile), { axis: "horizontal", place: "after" });
  });

  it("puts a frame left of or above the center before the tile", () => {
    assert.deepEqual(sideOfTile(area(0, 100, 200, 200), tile), { axis: "vertical", place: "before" });
    assert.deepEqual(sideOfTile(area(450, 0, 100, 50), tile), { axis: "horizontal", place: "before" });
  });
});
