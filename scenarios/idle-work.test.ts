// SPDX-License-Identifier: GPL-3.0-or-later

// PR-67: at rest the extension has nothing armed and does nothing. Measuring
// found no wakeup to remove, so these pin what is already so: they cannot be
// shown to fail on the fix's parent, which has no counters to read.

import assert from "node:assert/strict";
import { test } from "node:test";

import type { WorkReport } from "../src/model/Stats.js";
import { type Session, withSession } from "./lib/session.js";

// Long enough for any of our timeouts to have fired, the 10s debug trace of a
// new window apart, which is counted on its own.
const QUIET_MS = 2000;

async function report(s: Session): Promise<WorkReport> {
  const r = (await s.cost()).report;
  assert.ok(r, "the installed extension reports its work");
  return r;
}

async function assertAtRest(s: Session, after: string): Promise<void> {
  await s.waitFor(() => report(s), (r) => r.pending === 0, { what: `nothing armed ${after}` });
  const first = await report(s);
  // The quiet itself is what is under test.
  await new Promise((r) => setTimeout(r, QUIET_MS));
  const second = await report(s);
  assert.equal(second.pending, 0, `armed ${after}`);
  assert.deepEqual(second.work, first.work, `work done while idle ${after}`);
}

test("idle work: nothing runs at rest, after spawns, a drag and a close", async (t) => {
  await withSession(t, {}, async (s) => {
    s.spawn("3", "100", "1");
    await s.waitForWindows(3);
    await s.settled();
    await assertAtRest(s, "after spawning");

    const [left] = (await s.settled()).sort((a, b) => a.frame.x - b.frame.x);
    const edge: [number, number] = [left.frame.x + left.frame.width - 2, left.frame.y + 100];
    const mark = s.logMark();
    const before = await report(s);
    await s.drag(left.id, edge, [edge[0] + 150, edge[1]], { op: "RESIZING_E", steps: 20, stepMs: 16 });
    await s.waitForLog(/resize end/, mark);
    await s.settled();
    assert.ok((await report(s)).work.dragTicks > before.work.dragTicks, "the drag tick ran");
    await assertAtRest(s, "after a drag-resize");

    await s.closeWindow(left.id);
    await s.settled();
    await assertAtRest(s, "after a close");
  });
});
