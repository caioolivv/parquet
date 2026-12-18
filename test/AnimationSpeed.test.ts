// SPDX-License-Identifier: GPL-3.0-or-later

import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";

import { isAnimationSpeed, scaledMs, setAnimationSpeed } from "../src/AnimationSpeed.js";

describe("AnimationSpeed", () => {
  afterEach(() => setAnimationSpeed("normal"));

  it("leaves a duration alone at the normal speed", () => {
    assert.equal(scaledMs(150), 150);
  });

  it("lengthens a duration when slow and shortens it when fast", () => {
    setAnimationSpeed("slow");
    assert.equal(scaledMs(150), 195);
    setAnimationSpeed("fast");
    assert.equal(scaledMs(150), 120);
    setAnimationSpeed("fastest");
    assert.equal(scaledMs(150), 30);
  });

  it("takes a name it does not know as normal", () => {
    setAnimationSpeed("fast");
    setAnimationSpeed("warp");
    assert.equal(scaledMs(150), 150);
    setAnimationSpeed("toString");
    assert.equal(scaledMs(150), 150);
  });

  it("never returns less than a millisecond", () => {
    setAnimationSpeed("fastest");
    assert.equal(scaledMs(1), 1);
  });

  it("recognises the four names", () => {
    for (const name of ["slow", "normal", "fast", "fastest"]) assert.ok(isAnimationSpeed(name), name);
    assert.ok(!isAnimationSpeed("Fast"));
  });
});
