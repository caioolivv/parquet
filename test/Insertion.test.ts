import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { chooseInsertion, PERP_TOL } from "../src/Insertion.js";
import type { WindowFrame } from "../src/types.js";
import { fakeWindow } from "./helpers.js";

function frame(x: number, y: number, width: number, height: number): WindowFrame {
  return { window: fakeWindow(`${width}x${height}+${x}+${y}`), x, y, width, height };
}

describe("chooseInsertion", () => {
  describe("within one monitor", () => {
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

    it("stacks next to a taller target, on the side of the mover's centre", () => {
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
  });
});
