// SPDX-License-Identifier: GPL-3.0-or-later

// Blacklist rules: a window matching `blacklist-wm-classes`
// is never tiled. Entries are identifiers (sandboxed app id, GTK app id or
// WM_CLASS), ":title" rules, or "identifier:title". Adding a rule releases
// matching windows that are already open, and removing it tiles them again.

import assert from "node:assert/strict";
import { test } from "node:test";

import { type Session, withSession } from "./lib/session.js";

async function tiledIds(s: Session): Promise<number[]> {
  return (await s.snapshot()).tiles.map((t) => t.id);
}

test("rules: a blacklisted class is never tiled", async (t) => {
  await withSession(t, {}, async (s) => {
    await s.setSetting("blacklist-wm-classes", "as", ["gjs"]);
    s.spawn("2", "100", "1");
    const ws = await s.waitForWindows(2);
    const at = await s.settled();
    assert.deepEqual(await tiledIds(s), [], "nothing tiled");
    // Left where Mutter put them, at the size they asked for.
    for (const w of at) assert.deepEqual([w.frame.width, w.frame.height], [640, 400], w.title);
    assert.equal(ws.length, 2);
  });
});

test("rules: a title rule leaves only the matching window untiled", async (t) => {
  await withSession(t, {}, async (s) => {
    await s.setSetting("blacklist-wm-classes", "as", [":test-window r1 w2"]);
    s.spawn("2", "100", "1");
    await s.waitForWindows(2);
    const ws = await s.settled();
    const w1 = ws.find((w) => w.title === "test-window r1 w1")!;
    const w2 = ws.find((w) => w.title === "test-window r1 w2")!;
    assert.deepEqual(await tiledIds(s), [w1.id], "only w1 tiled");
    const [{ workArea }] = await s.monitors();
    assert.equal(w1.frame.width, workArea.width - 16, "w1 has the monitor to itself");
    assert.deepEqual([w2.frame.width, w2.frame.height], [640, 400]);
  });
});

test("rules: adding a rule releases a tiled window", async (t) => {
  await withSession(t, {}, async (s) => {
    s.spawn("2", "100", "1");
    await s.waitForWindows(2);
    const before = await s.settled();
    const w1 = before.find((w) => w.title === "test-window r1 w1")!;

    await s.setSetting("blacklist-wm-classes", "as", ["gjs:test-window r1 w2"]);
    await s.waitFor(
      () => tiledIds(s),
      (ids) => ids.length === 1 && ids[0] === w1.id,
      { what: "w2 released" },
    );
    const [{ workArea }] = await s.monitors();
    await s.waitFor(
      () => s.window(w1.title),
      (w) => w.frame.width === workArea.width - 16,
      {
        what: "w1 to take the monitor",
      },
    );
  });
});

// Two tiles side by side, within the gaps.
async function assertHalves(s: Session): Promise<void> {
  const [{ workArea }] = await s.monitors();
  const ws = await s.settled();
  for (const w of ws)
    assert.equal(w.frame.width, Math.round((workArea.width - 24) / 2), `${w.title} at half width`);
}

test("rules: removing a rule tiles the windows it had released", async (t) => {
  await withSession(t, {}, async (s) => {
    s.spawn("2", "100", "1");
    await s.waitForWindows(2);
    const w2 = (await s.settled()).find((w) => w.title === "test-window r1 w2")!;
    await s.setSetting("blacklist-wm-classes", "as", ["gjs:test-window r1 w2"]);
    await s.waitFor(
      () => tiledIds(s),
      (ids) => !ids.includes(w2.id),
      { what: "w2 released" },
    );
    await s.settled();

    await s.setSetting("blacklist-wm-classes", "as", []);
    await s.waitFor(
      () => tiledIds(s),
      (ids) => ids.length === 2,
      { what: "w2 tiled again" },
    );
    await assertHalves(s);
  });
});

test("rules: removing a rule tiles a window that opened blacklisted", async (t) => {
  await withSession(t, {}, async (s) => {
    await s.setSetting("blacklist-wm-classes", "as", ["gjs:test-window r1 w2"]);
    s.spawn("2", "100", "1");
    await s.waitForWindows(2);
    await s.settled();
    assert.equal((await tiledIds(s)).length, 1, "only w1 tiled");

    await s.setSetting("blacklist-wm-classes", "as", []);
    await s.waitFor(
      () => tiledIds(s),
      (ids) => ids.length === 2,
      { what: "w2 tiled" },
    );
    await assertHalves(s);
  });
});
