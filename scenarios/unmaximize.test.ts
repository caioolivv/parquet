// SPDX-License-Identifier: GPL-3.0-or-later

// Un-maximizing a tiled window by hand (Super+Down, the title bar) must show
// one animation from full screen to its tile, never off its monitor, jumping
// or past the work area. The shell's own stretch heads for the restore frame,
// the tile only if the layout did not change (see docs/mutter.md, "Maximize
// and fullscreen"), so it is taken over; a drag keeps the shell's.

import assert from "node:assert/strict";
import { test } from "node:test";

import { rect, tileFor } from "./lib/assert.js";
import { needs, type Rect, type Session, type WindowState, withSession } from "./lib/session.js";
import { parseTrace, type TraceEntry } from "./lib/trace.js";
import {
  assertShellEffectsClear,
  autoMaximizeOff,
  byId,
  describe,
  maximizedBesideAnother,
} from "./lib/unmaximize.js";

const inside = (a: Rect, b: Rect, tol = 2): boolean =>
  a.x >= b.x - tol &&
  a.y >= b.y - tol &&
  a.x + a.width <= b.x + b.width + tol &&
  a.y + a.height <= b.y + b.height + tol;

// Presses Super+Down on the focused, maximized window `id`, with a trace
// running, and returns the trace's lines for that window once it is at rest.
async function unmaximizeTraced(s: Session, id: number): Promise<TraceEntry[]> {
  assert.equal(await s.focusedId(), id, "the maximized window has focus");
  await s.traceStart();
  await s.keys("Super_L", "Down");
  await s.waitFor(
    () => byId(s, id),
    (w) => !w.maximized,
    { what: "the window un-maximized" },
  );
  await s.settled();
  const lines = await s.traceStop();
  return parseTrace(lines).filter((e) => e.id === id);
}

// Where the window is seen at each paint: its actor's frame as drawn while
// the actor is visible, else our snapshot standing in for it. The shell's own
// snapshot is superimposed on the actor while its stretch runs, so the actor
// stands for both.
function seen(entries: TraceEntry[]): TraceEntry[] {
  const byPaint = new Map<number, TraceEntry[]>();
  for (const e of entries) byPaint.set(e.paint, [...(byPaint.get(e.paint) ?? []), e]);
  const out: TraceEntry[] = [];
  let actor: TraceEntry | undefined;
  let clone: TraceEntry | undefined;
  for (const paint of [...byPaint.keys()].sort((a, b) => a - b)) {
    for (const e of byPaint.get(paint)!) {
      if (e.layer === "actor") actor = e;
      else if (e.layer === "clone") clone = e;
    }
    const now = actor && actor.opacity > 0 ? actor : clone && clone.opacity > 0 ? clone : undefined;
    if (now) out.push({ ...now, paint, drawn: now.at ?? now.drawn });
  }
  return out;
}

// One motion from the maximized frame to the tile: every size seen lies
// between the two on each axis, and changes in one direction only.
function assertOneMotion(entries: TraceEntry[], from: Rect, to: Rect, tol = 2): void {
  const path = seen(entries);
  assert.ok(path.length > 0, "no trace lines for the window");
  assert.ok(
    path.some(
      (e) =>
        (e.drawn.width > Math.min(from.width, to.width) + tol &&
          e.drawn.width < Math.max(from.width, to.width) - tol) ||
        (e.drawn.height > Math.min(from.height, to.height) + tol &&
          e.drawn.height < Math.max(from.height, to.height) - tol),
    ),
    "an intermediate size was painted",
  );
  const off: string[] = [];
  for (const axis of ["width", "height"] as const) {
    const lo = Math.min(from[axis], to[axis]) - tol;
    const hi = Math.max(from[axis], to[axis]) + tol;
    const dir = Math.sign(to[axis] - from[axis]);
    let last = from[axis];
    for (const e of path) {
      const v = e.drawn[axis];
      if (v < lo || v > hi) off.push(`${describe(e)} (${axis} outside ${from[axis]}..${to[axis]})`);
      else if (dir !== 0 && Math.sign(v - last) === -dir && Math.abs(v - last) > tol) {
        off.push(`${describe(e)} (${axis} went back from ${last})`);
      }
      last = v;
    }
  }
  assert.deepEqual(off, [], `not one motion from ${rect(from)} to ${rect(to)}`);
}

// Every visible layer, the shell's snapshot included, inside the work area.
function assertInside(entries: TraceEntry[], area: Rect): void {
  assert.ok(
    entries.some((e) => e.opacity > 0),
    "the window was painted",
  );
  const out = entries.filter((e) => e.opacity > 0 && !inside(e.at ?? e.drawn, area)).map(describe);
  assert.deepEqual(out, [], `drawn outside the work area ${rect(area)}`);
}

const TAKEN_OVER = /un-maximize of .*: shell effect replaced by own transition/;

async function landsOnTile(s: Session, id: number): Promise<WindowState> {
  const w = await byId(s, id);
  const snap = await s.snapshotOrNull();
  const tile = snap ? tileFor(snap, id) : undefined;
  if (tile) assert.equal(rect(w.frame), rect(tile), "not on its tile");
  return w;
}

// Passes without the takeover too: it checks that the takeover ran.
test("un-maximize: a window un-maximized to the tile it had is one motion (control)", async (t) => {
  await withSession(t, {}, async (s) => {
    await autoMaximizeOff(s);
    const { win } = await maximizedBesideAnother(s);
    const maximized = (await byId(s, win.id)).frame;
    const mark = s.logMark();
    const entries = await unmaximizeTraced(s, win.id);
    const rest = await landsOnTile(s, win.id);
    assertOneMotion(entries, maximized, rest.frame);
    await assertShellEffectsClear(s, win.id);
    assert.ok(
      s.logSince(mark).some((l) => TAKEN_OVER.test(l)),
      "our transition took over the un-maximize",
    );
  });
});

// Without the takeover the settle's cascade stops the shell's stretch and the
// window is drawn at its restore size off the monitor, then slides in.
test("un-maximize: a Wayland window un-maximized after its tile changed is one motion", async (t) => {
  await withSession(t, {}, async (s) => {
    await autoMaximizeOff(s);
    const { other, win } = await maximizedBesideAnother(s);
    const maximized = (await byId(s, win.id)).frame;
    await s.closeWindow(other.id);
    await s.settled();
    const [{ workArea }] = await s.monitors();
    const mark = s.logMark();
    const entries = await unmaximizeTraced(s, win.id);
    const rest = await landsOnTile(s, win.id);
    assert.ok(rest.frame.width > 1800, `its tile is now the whole monitor (${rect(rest.frame)})`);
    assertInside(entries, workArea);
    assertOneMotion(entries, maximized, rest.frame);
    await assertShellEffectsClear(s, win.id);
    assert.ok(
      s.logSince(mark).some((l) => TAKEN_OVER.test(l)),
      "our transition took over the un-maximize",
    );
  });
});

// An X11 client commits inside unmaximize(), so no settle opens: without the
// takeover the window jumps from full screen to its restore frame, then grows.
test("un-maximize: an X11 window un-maximized after its tile changed is one motion", async (t) => {
  await withSession(
    t,
    { flags: ["flatpak"], requires: [needs.flatpakApp("com.spotify.Client")] },
    async (s) => {
      await autoMaximizeOff(s);
      s.spawn("1", "0", "1");
      const [other] = await s.waitForWindows(1, "test-window");
      await s.settled();
      await s.app("spotify");
      const spotify = async (): Promise<WindowState[]> =>
        (await s.windows()).filter((w) => w.title === "Spotify" || w.title.startsWith("Spotify"));
      const [sp] = await s.waitFor(spotify, (ws) => ws.length === 1, {
        what: "a Spotify window",
        timeoutMs: 60000,
      });
      await s.settled();
      assert.equal(await s.focusedId(), sp.id, "Spotify has focus");
      await s.keys("Super_L", "Up");
      await s.waitFor(
        () => byId(s, sp.id),
        (w) => w.maximized,
        { what: "Spotify maximized" },
      );
      await s.settled();
      const maximized = (await byId(s, sp.id)).frame;
      await s.closeWindow(other.id);
      await s.settled();
      const [{ workArea }] = await s.monitors();
      const mark = s.logMark();
      const entries = await unmaximizeTraced(s, sp.id);
      const rest = await landsOnTile(s, sp.id);
      assertInside(entries, workArea);
      assertOneMotion(entries, maximized, rest.frame);
      await assertShellEffectsClear(s, sp.id);
      assert.ok(
        s.logSince(mark).some((l) => TAKEN_OVER.test(l)),
        "our transition took over the un-maximize",
      );
    },
  );
});

// Without the takeover the shell's stretch draws the window past the work area
// for its first frames (see docs/mutter.md, "Maximize and fullscreen").
test("un-maximize: an un-maximize to an unchanged tile is never drawn past the work area", async (t) => {
  await withSession(t, {}, async (s) => {
    await autoMaximizeOff(s);
    const { win } = await maximizedBesideAnother(s);
    const [{ workArea }] = await s.monitors();
    const mark = s.logMark();
    const entries = await unmaximizeTraced(s, win.id);
    await landsOnTile(s, win.id);
    assertInside(entries, workArea);
    await assertShellEffectsClear(s, win.id);
    // A window at rest passes the paint checks too.
    assert.ok(
      s.logSince(mark).some((l) => TAKEN_OVER.test(l)),
      "our transition took over the un-maximize",
    );
  });
});

// Dragging a maximized window by its title bar un-maximizes it under the
// pointer. That window is the user's to move until the drop, so the shell's
// effect is kept, and the drop tiles it as any other. A guard: without the
// takeover it fails only for want of the log line naming the decision.
test("un-maximize: a window dragged off its maximized state keeps the shell's effect", async (t) => {
  await withSession(t, {}, async (s) => {
    await autoMaximizeOff(s);
    const { win } = await maximizedBesideAnother(s);
    const mark = s.logMark();
    await s.drag(win.id, [960, 50], [1400, 500], { steps: 12 });
    await s.waitForLog(/drag end/, mark);
    await s.waitFor(
      () => byId(s, win.id),
      (w) => !w.maximized,
      { what: "the window un-maximized" },
    );
    await s.settled();
    await landsOnTile(s, win.id);
    await assertShellEffectsClear(s, win.id);
    const lines = s.logSince(mark);
    assert.ok(!lines.some((l) => TAKEN_OVER.test(l)), "no transition of ours for a dragged window");
    assert.ok(
      lines.some((l) => /un-maximize of .*: shell effect kept \(dragged off\)/.test(l)),
      "the shell's effect was kept",
    );
  });
});

// With animations off, the shell's stretch is abandoned all
// the same, and the window goes to its tile unanimated. Left to run, the
// stretch would keep scaling the window for the frame it restored to after
// the settle moved it to its new tile (measured as up to 3x).
test("un-maximize: with animations off, an un-maximize after a tile change is not animated", async (t) => {
  await withSession(t, {}, async (s) => {
    await autoMaximizeOff(s);
    await s.setAnimations(false);
    const { other, win } = await maximizedBesideAnother(s);
    await s.closeWindow(other.id);
    await s.settled();
    const [{ workArea }] = await s.monitors();
    const mark = s.logMark();
    const entries = await unmaximizeTraced(s, win.id);
    await landsOnTile(s, win.id);
    assertInside(entries, workArea);
    const scaled = entries.filter((e) => e.layer === "shell" && e.opacity > 0).map(describe);
    assert.deepEqual(scaled, [], "the shell's stretch was drawn");
    await assertShellEffectsClear(s, win.id);
    assert.ok(
      s
        .logSince(mark)
        .some((l) => /un-maximize of .*: shell effect abandoned, no animation \(animations off\)/.test(l)),
      "the shell's effect was abandoned",
    );
  });
});

// With animations off, an un-maximize the extension starts
// (here the focus policy's, when a new window opens beside a maximized one)
// is not animated either. Without the fix it plays the shell's stretch,
// which heads for the frame the client restores to, and, the tile having
// changed meanwhile, is cut short by the move to the tile at the commit.
test("un-maximize: with animations off, the focus policy's un-maximize is not animated", async (t) => {
  await withSession(t, {}, async (s) => {
    await autoMaximizeOff(s);
    await s.setAnimations(false);
    const { other, win } = await maximizedBesideAnother(s);
    await s.closeWindow(other.id);
    await s.settled();
    const [{ workArea }] = await s.monitors();
    await s.traceStart();
    s.spawn("1", "0", "1");
    await s.waitForWindows(1, "test-window");
    await s.waitFor(
      () => byId(s, win.id),
      (w) => !w.maximized,
      { what: "the policy to un-maximize the window" },
    );
    await s.settled();
    const entries = parseTrace(await s.traceStop()).filter((e) => e.id === win.id);
    await landsOnTile(s, win.id);
    assertInside(entries, workArea);
    const stretched = entries.filter((e) => e.layer === "shell" && e.opacity > 0).map(describe);
    assert.deepEqual(stretched, [], "the shell's stretch was drawn");
    await assertShellEffectsClear(s, win.id);
  });
});
