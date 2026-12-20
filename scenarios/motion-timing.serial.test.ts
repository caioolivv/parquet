// SPDX-License-Identifier: GPL-3.0-or-later

// PR-80 (issue #112): the layout moves windows at two speeds. Making room for
// a window that opened, or closing the gap of one that closed, takes 150ms on
// an ease-out-quad (an ease-out-expo until PR-81), the time of GNOME's open
// animation; a move the user asked for takes 220ms on an ease-out-cubic. Parquet ran 200ms (a move) and 250ms (a resize)
// on an ease-out-quad for both. The time an ease runs is read from the
// extension's own animation records.

import assert from "node:assert/strict";
import { test } from "node:test";

import type { AnimationRecord } from "../src/model/Stats.js";
import { withSession } from "./lib/session.js";

const RIGHT = ["Super_L", "Alt_L", "l"];

// An ease runs a frame or two over on a loaded machine. The old durations,
// 200ms (a move) and 250ms (a resize), fall outside both ranges.
const QUICK = { min: 100, max: 185 };
const DELIBERATE = { min: 205, max: 245 };

function ran(records: AnimationRecord[], kind: AnimationRecord["kind"]): number[] {
  return records.filter((r) => r.kind === kind && r.frames !== null).map((r) => r.frames!.ranMs);
}

test("motion timing: a keyboard move eases for 220ms", async (t) => {
  await withSession(t, {}, async (s) => {
    s.spawn("2", "100", "1");
    await s.waitForWindows(2);
    const ws = (await s.settled()).sort((a, b) => a.frame.x - b.frame.x);
    await s.clearMinimizeBinding();
    await s.animations();
    await s.focus(ws[0].title);
    await s.settled();
    const mark = (await s.animations()).reduce((m, r) => Math.max(m, r.seq), 0);
    await s.keys(...RIGHT);
    await s.settled();
    // The record is written when the ease stops.
    const records = await s.waitFor(() => s.animations(mark), (r) => r.length > 0, { what: "the move's animation" });
    const times = [...ran(records, "cascade"), ...ran(records, "crossfade")];
    assert.ok(times.length > 0, "an animation ran");
    for (const ms of times) {
      assert.ok(ms >= DELIBERATE.min && ms <= DELIBERATE.max, `a move eased for ${ms}ms, not about 220`);
    }
  });
});

test("motion timing: a neighbour growing into a closed window's tile eases for 150ms", async (t) => {
  await withSession(t, {}, async (s) => {
    s.spawn("2", "100", "1", "--slow-commit", "20");
    await s.waitForWindows(2);
    const ws = (await s.settled()).sort((a, b) => a.frame.x - b.frame.x);
    await s.clearMinimizeBinding();
    await s.animations();
    const mark = (await s.animations()).reduce((m, r) => Math.max(m, r.seq), 0);
    await s.closeWindow(ws[1].id);
    await s.settled();
    const records = await s.waitFor(() => s.animations(mark), (r) => r.some((x) => x.kind === "crossfade"), {
      what: "the crossfade's record",
    });
    const times = ran(records, "crossfade");
    assert.ok(times.length > 0, "a crossfade ran");
    for (const ms of times) {
      assert.ok(ms >= QUICK.min && ms <= QUICK.max, `the neighbour eased for ${ms}ms, not about 150`);
    }
  });
});

test("motion timing: neighbours making room for a new window ease for 150ms", async (t) => {
  await withSession(t, {}, async (s) => {
    s.spawn("2", "100", "1");
    await s.waitForWindows(2);
    await s.settled();
    await s.clearMinimizeBinding();
    await s.animations();
    const mark = (await s.animations()).reduce((m, r) => Math.max(m, r.seq), 0);
    s.spawn("1", "0", "1");
    await s.waitForWindows(3);
    await s.settled();
    const records = await s.waitFor(() => s.animations(mark), (r) => r.some((x) => x.frames !== null), {
      what: "the neighbours' animations",
    });
    const times = [...ran(records, "cascade"), ...ran(records, "crossfade")];
    assert.ok(times.length > 0, "a neighbour moved");
    for (const ms of times) {
      assert.ok(ms >= QUICK.min && ms <= QUICK.max, `a neighbour eased for ${ms}ms, not about 150`);
    }
  });
});

// PR-80's gap: the maximized window under a new one moved at the pace of a
// move the user asked for, 220ms, while everything else took 150ms.
test("motion timing: a maximized window makes room for a new one in 150ms", async (t) => {
  await withSession(t, {}, async (s) => {
    s.spawn("--dialog", "toplevel", "--maximize-at", "500", "--dialog-at", "2500");
    const [parent] = await s.waitForWindows(1, "test-dialog parent");
    await s.waitFor(() => s.window(parent.title), (w) => w.maximized, { what: "the first window to maximize" });
    const mark = (await s.animations()).reduce((m, r) => Math.max(m, r.seq), 0);
    await s.waitForWindows(2, "test-dialog");
    await s.settled();
    const records = await s.waitFor(
      () => s.animations(mark),
      (r) => r.some((x) => x.window === parent.title && x.frames !== null),
      { what: "the first window's animation" },
    );
    for (const r of records.filter((x) => x.window === parent.title && x.frames !== null)) {
      const ms = r.frames!.ranMs;
      assert.ok(ms >= QUICK.min && ms <= QUICK.max, `it eased for ${ms}ms, not about 150`);
    }
  });
});
