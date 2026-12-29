// SPDX-License-Identifier: GPL-3.0-or-later

import { strict as assert } from "node:assert";
import { describe, it } from "node:test";

import {
  computeStackLayout,
  roomInFlight,
  STACK_TAB_GAP,
  stripSlots,
  type StripSlotsInputs,
} from "../src/model/StripLayout.js";
import { schemeFor, tabBackground, tabPalette } from "../src/model/TabStyle.js";
import type { WorkAreaRect } from "../src/model/types.js";

describe("stripSlots", () => {
  // Focus mode's strip along the bottom of a 960px-wide area; its own
  // layout's tests (FocusLayout) cover the rest.
  const STRIP: StripSlotsInputs = {
    strip: { x: 0, y: 900, width: 960, height: 100 },
    vertical: false,
    room: 100,
    size: 100,
    minShare: 1 / 2,
    gap: 8,
    overhang: 0,
    markPx: 36,
  };

  it("gives square slots, centered along the strip", () => {
    const s = stripSlots(STRIP, 3);
    assert.equal(s.capacity, 3);
    assert.equal(s.marks, null);
    for (const slot of s.slots) assert.equal(slot.width, slot.height);
    const left = s.slots[0].x - STRIP.strip.x;
    const right = STRIP.strip.x + STRIP.strip.width - (s.slots[2].x + s.slots[2].width);
    assert.ok(Math.abs(left - right) <= 1, `centered: ${left} vs ${right}`);
  });
});

describe("computeStackLayout", () => {
  const TILE = { x: 968, y: 40, width: 944, height: 1032 };
  const BASE = { tile: TILE, height: 34, padding: 3, gap: 8, minTabWidth: 120, markPx: 40 };
  // Inside the bar's padding.
  const LEFT = TILE.x + 3;
  const RIGHT = TILE.x + TILE.width - 3;

  // The tabs are contiguous, gap apart, and inside `from`..`to`.
  function assertTiled(slots: Array<{ x: number; width: number }>, from: number, to: number): void {
    assert.equal(slots[0].x, from);
    for (let i = 1; i < slots.length; i += 1) {
      assert.equal(
        slots[i].x,
        slots[i - 1].x + slots[i - 1].width + STACK_TAB_GAP,
        `tab ${i} follows tab ${i - 1}`,
      );
    }
    const last = slots[slots.length - 1];
    assert.equal(last.x + last.width, to);
  }

  it("puts the strip along the top of the tile and the windows below it", () => {
    const l = computeStackLayout(BASE, 3);
    assert.deepEqual(l.strip, { x: 968, y: 40, width: 944, height: 34 });
    assert.deepEqual(l.window, { x: 968, y: 40 + 34 + 8, width: 944, height: 1032 - 34 - 8 });
  });

  it("shares the bar's whole length between the tabs, inside its padding", () => {
    const l = computeStackLayout(BASE, 3);
    assert.equal(l.capacity, 3);
    assert.equal(l.marks, null);
    assert.equal(l.slots.length, 3);
    for (const slot of l.slots) {
      assert.equal(slot.y, l.strip.y + 3);
      assert.equal(slot.height, 28);
    }
    assertTiled(l.slots, LEFT, RIGHT);
    const widths = l.slots.map((s) => s.width);
    assert.ok(Math.max(...widths) - Math.min(...widths) <= 1, `equal widths: ${widths.join(",")}`);
  });

  it("keeps every tab while they are at least the minimum width", () => {
    // 7 tabs of 120px and 6 gaps of 1px make 846px, under 938.
    const l = computeStackLayout(BASE, 7);
    assert.equal(l.capacity, 7);
    assert.equal(l.marks, null);
    for (const slot of l.slots) assert.ok(slot.width >= 120);
  });

  it("past the minimum, shows what fits between overflow marks at both ends", () => {
    const l = computeStackLayout(BASE, 12);
    assert.ok(l.marks);
    // 938 - 2 * (40 + 1) = 856px for tabs: 7 at 120px with their gaps.
    assert.equal(l.capacity, 7);
    assert.equal(l.slots.length, 7);
    assert.deepEqual(l.marks.before, { x: LEFT, y: TILE.y + 3, width: 40, height: 28 });
    assert.deepEqual(l.marks.after, { x: RIGHT - 40, y: TILE.y + 3, width: 40, height: 28 });
    assertTiled(l.slots, LEFT + 40 + STACK_TAB_GAP, RIGHT - 40 - STACK_TAB_GAP);
    for (const slot of l.slots) assert.ok(slot.width >= 120);
  });

  it("shows one tab on a strip too short for the minimum", () => {
    const l = computeStackLayout({ ...BASE, tile: { ...TILE, width: 150 } }, 3);
    assert.equal(l.capacity, 1);
    assert.equal(l.slots.length, 1);
    assert.ok(l.marks);
    assert.ok(l.slots[0].width >= 1);
  });

  it("never takes more than a third of a short tile", () => {
    const l = computeStackLayout({ ...BASE, tile: { ...TILE, height: 60 } }, 2);
    assert.equal(l.strip.height, 20);
    assert.equal(l.window.height, 60 - 20 - 8);
    assert.equal(l.window.y + l.window.height, TILE.y + 60, "the windows reach the tile's bottom");
    for (const slot of l.slots) assert.equal(slot.height, 20 - 6);
  });
});

describe("tabPalette", () => {
  it("is libadwaita's dark tab bar when the desktop prefers dark, else its light one", () => {
    assert.equal(schemeFor("prefer-dark"), "dark");
    assert.equal(schemeFor("default"), "light");
    assert.equal(schemeFor("prefer-light"), "light");
    const dark = tabPalette("dark");
    assert.equal(dark.bar, "#2e2e32");
    assert.equal(dark.selected, "rgba(255, 255, 255, 0.1)");
    const light = tabPalette("light");
    assert.equal(light.bar, "#ffffff");
    // currentColor 10% of rgba(0, 0, 6, 0.8).
    assert.equal(light.selected, "rgba(0, 0, 6, 0.08)");
  });

  it("tints a tab by state, the window shown above the one under the pointer", () => {
    const p = tabPalette("dark");
    assert.equal(tabBackground(p, false, false), "transparent");
    assert.equal(tabBackground(p, false, true), p.hover);
    assert.equal(tabBackground(p, true, false), p.selected);
    assert.equal(tabBackground(p, true, true), p.selectedHover);
  });
});

describe("roomInFlight", () => {
  // A window of 400x300 from the middle of a tile to that of one twice as wide.
  const flight = {
    window: { from: rect(300, 400, 400, 300), to: rect(800, 390, 400, 300) },
    room: { from: rect(0, 50, 1000, 1000), to: rect(0, 40, 2000, 1000) },
  };

  it("goes from the old room to the new one as the window does", () => {
    assert.deepEqual(roomInFlight(flight, flight.window.from), flight.room.from);
    assert.deepEqual(roomInFlight(flight, rect(550, 395, 400, 300)), rect(0, 45, 1500, 1000));
    assert.deepEqual(roomInFlight(flight, flight.window.to), flight.room.to);
  });

  it("does not leave the way between them", () => {
    assert.deepEqual(roomInFlight(flight, rect(100, 400, 400, 300)), flight.room.from);
    assert.deepEqual(roomInFlight(flight, rect(900, 390, 400, 300)), flight.room.to);
  });

  it("is at the new room with a window that has nowhere to go", () => {
    const still = { ...flight, window: { from: flight.window.to, to: flight.window.to } };
    assert.deepEqual(roomInFlight(still, flight.window.to), flight.room.to);
  });
});

function rect(x: number, y: number, width: number, height: number): WorkAreaRect {
  return { x, y, width, height };
}
