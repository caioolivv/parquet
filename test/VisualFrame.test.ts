// SPDX-License-Identifier: GPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { drawnFrame, IDENTITY, isIdentity, transformOnto } from "../src/model/VisualFrame.js";

// A GTK window on Wayland: shadow margins of 14px left and right, 12px on top
// and 17px below (measured in the sandbox: frame 948x1032+8+40, buffer
// 976x1061-6+28).
const FRAME = { x: 8, y: 40, width: 948, height: 1032 };
const BUFFER = { x: -6, y: 28, width: 976, height: 1061 };

const close = (a: { x: number; y: number; width: number; height: number }, b: typeof a): void => {
  for (const k of ["x", "y", "width", "height"] as const) {
    assert.ok(Math.abs(a[k] - b[k]) < 1e-6, `${k}: ${a[k]} vs ${b[k]}`);
  }
};

describe("drawnFrame", () => {
  it("is the frame itself untransformed", () => {
    close(drawnFrame(FRAME, BUFFER, IDENTITY), FRAME);
  });

  it("adds a translation (a cascade mid-flight)", () => {
    close(
      drawnFrame(FRAME, BUFFER, { ...IDENTITY, translationX: 300, translationY: -20 }),
      { ...FRAME, x: 308, y: 20 },
    );
  });

  it("scales the shadow margin along with the frame", () => {
    // Scale 2 about the buffer corner: the 14px margin becomes 28px, so the
    // frame starts at -6 + 28, not at 8.
    close(
      drawnFrame(FRAME, BUFFER, { translationX: 0, translationY: 0, scaleX: 2, scaleY: 0.5 }),
      { x: 22, y: 34, width: 1896, height: 516 },
    );
  });

  it("matches the trace's reading of a transition mid-ease", () => {
    // From a sandbox trace: allocated at the 1332px tile's buffer, drawn with
    // scale 2.183 and a translation, the actor's extents were 1292px wide.
    const frame = { x: 1348, y: 40, width: 564, height: 1032 };
    const buffer = { x: 1334, y: 28, width: 592, height: 1061 };
    const t = { translationX: -1164, translationY: 0, scaleX: 2.183, scaleY: 1 };
    const d = drawnFrame(frame, buffer, t);
    assert.equal(Math.round(d.width), 1231);
    assert.equal(Math.round(d.x), 1334 - 1164 + Math.round(14 * 2.183));
  });
});

describe("transformOnto", () => {
  it("is the identity onto the frame itself", () => {
    assert.ok(isIdentity(transformOnto(FRAME, BUFFER, FRAME)));
  });

  it("inverts drawnFrame, margins included", () => {
    for (const onto of [
      { x: 964, y: 40, width: 948, height: 1032 },
      { x: 8, y: 40, width: 1904, height: 512 },
      { x: 500, y: 300, width: 400, height: 200 },
    ]) {
      close(drawnFrame(FRAME, BUFFER, transformOnto(FRAME, BUFFER, onto)), onto);
    }
  });

  it("differs from the margin-blind translation by margin x (scale - 1)", () => {
    // What WindowTransition used to set: translation = onto - frame.
    const onto = { x: 8, y: 40, width: 1904, height: 1032 };
    const t = transformOnto(FRAME, BUFFER, onto);
    const naive = onto.x - FRAME.x;
    assert.ok(Math.abs(t.translationX - (naive - 14 * (t.scaleX - 1))) < 1e-6);
  });

  it("leaves a degenerate frame unscaled", () => {
    const t = transformOnto({ x: 0, y: 0, width: 0, height: 0 }, BUFFER, FRAME);
    assert.equal(t.scaleX, 1);
    assert.equal(t.scaleY, 1);
  });
});
