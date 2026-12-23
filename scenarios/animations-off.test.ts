// SPDX-License-Identifier: GPL-3.0-or-later

// With GNOME's animations off a resize paints no stand-in and hides nothing
// behind one. Only "takes no snapshot" fails without that; the un-maximize
// case passes either way, and is here so that skipping the animation never
// skips the wait for the client.

import assert from "node:assert/strict";
import { test } from "node:test";

import type { Work } from "../src/model/Stats.js";
import { checkInvariants } from "./lib/invariants.js";
import { type Session, type WindowState, withSession } from "./lib/session.js";
import { parseTrace } from "./lib/trace.js";

const work = async (s: Session): Promise<Work | null> => (await s.cost()).report?.work ?? null;

const geometry = (ws: WindowState[]): string =>
  ws
    .map((w) => `${w.id}:${w.frame.width}x${w.frame.height}+${w.frame.x}+${w.frame.y}`)
    .sort()
    .join(" ");

// Presses a chord and waits for some window to move, then for rest.
async function chord(s: Session, ...names: string[]): Promise<void> {
  const before = geometry(await s.settled());
  await s.keys(...names);
  await s.waitFor(
    () => s.windows(),
    (ws) => geometry(ws) !== before,
    { what: `${names.join("+")} to move a window` },
  );
  await s.settled();
}

test("animations off: animations off takes no snapshot", async (t) => {
  await withSession(t, {}, async (s) => {
    s.spawn("2", "100", "1", "--slow-commit", "60");
    await s.waitForWindows(2);
    const [left] = (await s.settled()).sort((a, b) => a.frame.x - b.frame.x);
    await s.focus(left.title);
    await s.setAnimations(false);

    const before = await work(s);
    await s.traceStart();
    await chord(s, "Super_L", "Control_L", "l");
    await chord(s, "Super_L", "Shift_L", "l");
    // Focus mode in and out: no flights, ghosts or frozen thumbnails.
    await chord(s, "Shift_L", "Super_L", "f");
    await chord(s, "Shift_L", "Super_L", "f");
    const entries = parseTrace(await s.traceStop());
    for (const { id } of await s.windows())
      assert.ok(
        entries.some((e) => e.id === id && e.layer === "actor"),
        `window ${id} painted`,
      );
    // What is seen: no stand-in, and no window hidden while it waits.
    assert.deepEqual(
      entries.filter((e) => e.layer === "clone").map((e) => e.title),
      [],
      "snapshots drawn",
    );
    assert.deepEqual(
      entries.filter((e) => e.layer === "actor" && e.opacity < 255).map((e) => `${e.title} ${e.opacity}`),
      [],
      "windows hidden",
    );
    assert.deepEqual(await checkInvariants(s), []);
    const after = await work(s);
    if (before && after) {
      for (const key of ["snapshots", "transitions", "cascades"] as const) {
        assert.equal(after[key] - before[key], 0, key);
      }
    }

    // A new window is still held until its client draws it at its tile,
    // then shown: that is no animation. The app is one not seen before, or
    // it would be pre-sized instead.
    s.spawn("1", "0", "1", "--size", "300x200", "--slow-commit", "60", "--app-id", "org.parquet.Small");
    await s.waitForWindows(3);
    await s.settled();
    assert.deepEqual(await checkInvariants(s), []);
    const held = await work(s);
    if (after && held) assert.equal(held.spawnHolds - after.spawnHolds, 1, "the new window was held");
    assert.deepEqual(
      await s.eval<number[]>("global.get_window_actors().map(a => a.get_first_child().opacity)"),
      [255, 255, 255],
      "no window left hidden",
    );

    // Back on, at once: the next resize crossfades again.
    await s.setAnimations(true);
    const off = await work(s);
    await s.focus(left.title);
    await chord(s, "Super_L", "Control_L", "l");
    const on = await work(s);
    if (off && on) assert.ok(on.transitions > off.transitions, "a transition once animations are back on");
  });
});

// The un-maximize paths mix animation with the wait for the client, which
// must stay: the maximize policy's own, and the one asked for elsewhere,
// where the shell has already prepared its stretch.
test("animations off: animations off still lands an un-maximized window on its tile", async (t) => {
  await withSession(t, {}, async (s) => {
    s.spawn("2", "100", "1", "--slow-commit", "60");
    await s.waitForWindows(2);
    const [left, right] = (await s.settled()).sort((a, b) => a.frame.x - b.frame.x);
    await s.setAnimations(false);
    const byId = async (id: number): Promise<WindowState> => (await s.windows()).find((w) => w.id === id)!;
    const maximize = async (w: WindowState): Promise<void> => {
      await s.focus(w.title);
      await s.eval("global.display.focus_window.maximize(); 0");
      await s.waitFor(
        () => byId(w.id),
        (x) => x.maximized,
        { what: `${w.title} maximized` },
      );
      await s.settled();
    };
    const before = await work(s);

    await maximize(left);
    await s.eval("global.display.focus_window.unmaximize(); 0");
    await s.waitFor(
      () => byId(left.id),
      (x) => !x.maximized,
      { what: "un-maximized by its owner" },
    );
    assert.deepEqual(await checkInvariants(s), []);

    await maximize(left);
    await s.focus(right.title);
    await s.waitFor(
      () => byId(left.id),
      (x) => !x.maximized,
      { what: "un-maximized by the policy" },
    );
    assert.deepEqual(await checkInvariants(s), []);

    const after = await work(s);
    if (before && after) assert.equal(after.snapshots - before.snapshots, 0, "snapshots");
  });
});
