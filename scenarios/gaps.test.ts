// SPDX-License-Identifier: GPL-3.0-or-later

// Gaps: gap-inner between tiles, gap-outer to the work area's edge,
// applied live when either setting changes, exact even for odd values.

import assert from "node:assert/strict";
import { test } from "node:test";

import { type Session, type WindowState, withSession } from "./lib/session.js";

async function pair(s: Session): Promise<[WindowState, WindowState]> {
  const [a, b] = (await s.settled()).sort((x, y) => x.frame.x - y.frame.x);
  return [a, b];
}

test("gaps: inner and outer gaps apply live and exactly", async (t) => {
  await withSession(t, {}, async (s) => {
    s.spawn("2", "100", "1");
    await s.waitForWindows(2);
    const [{ workArea: wa }] = await s.monitors();

    for (const [inner, outer] of [
      [8, 8],
      [21, 3],
      [0, 0],
      [0, 40],
    ]) {
      await s.setSetting("gap-inner", "i", inner);
      await s.setSetting("gap-outer", "i", outer);
      await s.waitFor(
        () => s.windows(),
        (ws) => ws.some((w) => w.frame.x === wa.x + outer),
        {
          what: `gaps ${inner}/${outer} to apply`,
        },
      );
      const [l, r] = await pair(s);
      const where = `gaps ${inner}/${outer}`;
      assert.equal(l.frame.x, wa.x + outer, `${where}: left outer gap`);
      assert.equal(r.frame.x + r.frame.width, wa.x + wa.width - outer, `${where}: right outer gap`);
      assert.equal(l.frame.y, wa.y + outer, `${where}: top outer gap`);
      assert.equal(l.frame.y + l.frame.height, wa.y + wa.height - outer, `${where}: bottom outer gap`);
      assert.equal(r.frame.x - (l.frame.x + l.frame.width), inner, `${where}: inner gap`);
      assert.ok(Math.abs(l.frame.width - r.frame.width) <= 1, `${where}: equal halves`);
    }
  });
});
