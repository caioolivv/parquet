// SPDX-License-Identifier: GPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { decideUnmaximizeTakeover, type UnmaximizeTakeoverState } from "../src/model/UnmaximizeTakeover.js";

// A manual un-maximize of a tiled window that the shell is about to stretch.
const manual: UnmaximizeTakeoverState = {
  change: "unmaximize",
  tiled: true,
  dragging: false,
  placed: true,
  ours: false,
  inFlight: false,
  mapping: false,
  shellPending: true,
  animationsOn: true,
};

describe("decideUnmaximizeTakeover", () => {
  it("takes over a manual un-maximize of a tiled window with our transition", () => {
    assert.deepEqual(decideUnmaximizeTakeover(manual), { action: "transition" });
  });

  it("abandons the shell's stretch without animating when animations are off", () => {
    assert.deepEqual(decideUnmaximizeTakeover({ ...manual, animationsOn: false }), { action: "abandon" });
  });

  const leaves: Array<[string, Partial<UnmaximizeTakeoverState>, RegExp]> = [
    ["a monitor move or an un-fullscreen", { change: "other" }, /not an un-maximize/],
    ["a maximize with nothing of ours in flight", { change: "maximize" }, /nothing of ours/],
    ["a window we do not tile (floating or unmanaged)", { tiled: false }, /not tiled/],
    ["our own un-maximize, which has its transition already", { ours: true }, /our own/],
    ["a window dragged off its maximized state", { dragging: true }, /dragged/],
    ["a window never placed", { placed: false }, /never placed/],
    ["a window still being mapped", { mapping: true }, /map animation/],
    [
      "no stretch prepared (the shell skipped it, or its internals changed)",
      { shellPending: false },
      /no shell effect/,
    ],
  ];
  for (const [what, change, reason] of leaves) {
    it(`leaves the shell's effect alone for ${what}`, () => {
      const d = decideUnmaximizeTakeover({ ...manual, ...change });
      assert.equal(d.action, "leave");
      assert.match(d.action === "leave" ? d.reason : "", reason);
    });
  }

  it("cancels our un-maximize still in flight when the window is maximized again", () => {
    // Before the client committed the un-maximize: our transition would carry
    // on, scaled for the tile, over the re-maximized window.
    for (const change of ["maximize", "fullscreen"] as const) {
      assert.deepEqual(decideUnmaximizeTakeover({ ...manual, change, inFlight: true, ours: true }), {
        action: "cancel",
      });
    }
  });

  it("leaves a dragged window alone even with animations off", () => {
    assert.equal(
      decideUnmaximizeTakeover({ ...manual, dragging: true, animationsOn: false }).action,
      "leave",
    );
  });
});
