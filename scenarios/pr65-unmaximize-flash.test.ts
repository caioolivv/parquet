// SPDX-License-Identifier: GPL-3.0-or-later

// PR-65: un-maximizing a tiled window by hand (Super+Down, the title bar)
// must show one animation from full screen to its tile, never the window
// drawn off its monitor, jumping, or past the work area.
//
// The un-maximize is not ours, so the shell's own size-change effect has
// already started by the time the extension hears of it: ShellWM
// `size-change` (where the shell snapshots the window and freezes it) comes
// before the maximize flags' notify. The shell then stretches the window
// toward the frame the client restores to, which is its tile only when the
// layout did not change while it was maximized.
//
// Measured on main, with a window maximized after mapping (so its restore
// rect is its tile) and its neighbour closed while it was maximized, so that
// its tile is now the whole monitor:
//
// (a) Wayland: the settle moves the window at the client's commit and starts
//     a cascade from the restored frame, which stops the shell's stretch
//     before its first frame. The cascade's translation applies at once,
//     while Mutter's frame is still at the restore rect, so the window is
//     drawn at its restore size off the monitor (948x1032 at x=1920; Firefox
//     for two frames), then at its new size 800px from its tile, sliding in.
// (b) X11 (Spotify): the client commits from inside unmaximize(), so no
//     settle opens; the relayout's PR-47 transition starts from the restore
//     rect and stops the shell's stretch after one frame: full screen, then
//     a jump to the restore rect, then the transition growing it.
// (c) The shell's own stretch, where it does run to the end (the tile did not
//     change), draws the window's frame past the work area for its first five
//     frames (1920 wide from x=14 for the GTK client, x=27 for Firefox): it
//     scales the actor about its buffer corner, shadow margins included,
//     which PR-48's VisualFrame corrects for in our own transitions.
//
// Since PR-65 every such un-maximize of a tiled window is taken over: the
// shell's prepared stretch is abandoned and our transition plays instead.
// (a), (b) and (c) each fail on main. The control (tile unchanged, one
// motion) passes on main too, and now checks the takeover did run. A drag off
// a maximized window keeps the shell's effect: the window is the user's to
// move until the drop.

import assert from "node:assert/strict";
import { test } from "node:test";

import { nearlySame, rect, tileFor } from "./lib/assert.js";
import { needs, type Rect, type Session, type WindowState, withSession } from "./lib/session.js";
import { parseTrace, type TraceEntry } from "./lib/trace.js";

const inside = (a: Rect, b: Rect, tol = 2): boolean =>
  a.x >= b.x - tol && a.y >= b.y - tol &&
  a.x + a.width <= b.x + b.width + tol && a.y + a.height <= b.y + b.height + tol;

async function autoMaximizeOff(s: Session): Promise<void> {
  await s.eval(`new imports.gi.Gio.Settings({schema_id: "org.gnome.mutter"}).set_boolean("auto-maximize", false); 0`);
}

async function byId(s: Session, id: number): Promise<WindowState> {
  const w = (await s.windows()).find((x) => x.id === id);
  if (!w) throw new Error(`window ${id} gone`);
  return w;
}

// A plain window, then a second one its client maximizes once mapped: tiled
// on the right half first, so the right half is its restore rect.
async function maximizedBesideAnother(s: Session): Promise<{ other: WindowState; win: WindowState }> {
  s.spawn("1", "0", "1");
  const [other] = await s.waitForWindows(1, "test-window");
  await s.settled();
  s.spawn("--dialog", "toplevel", "--maximize-at", "300", "--dialog-at", "600000");
  const [win] = await s.waitForWindows(1, "test-dialog parent");
  await s.waitFor(() => byId(s, win.id), (w) => w.maximized, { what: "the window maximized" });
  await s.settled();
  return { other, win };
}

// Presses Super+Down on the focused, maximized window `id`, with a trace
// running, and returns the trace's lines for that window once it is at rest.
async function unmaximizeTraced(s: Session, id: number): Promise<TraceEntry[]> {
  assert.equal(await s.focusedId(), id, "the maximized window has focus");
  await s.traceStart();
  await s.keys("Super_L", "Down");
  await s.waitFor(() => byId(s, id), (w) => !w.maximized, { what: "the window un-maximized" });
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

const describe = (e: TraceEntry): string => `${e.ms}ms #${e.paint}: ${e.layer} ${rect(e.at ?? e.drawn)} op=${e.opacity}`;

// One motion from the maximized frame to the tile: every size seen lies
// between the two on each axis, and changes in one direction only.
function assertOneMotion(entries: TraceEntry[], from: Rect, to: Rect, tol = 2): void {
  const path = seen(entries);
  assert.ok(path.length > 0, "no trace lines for the window");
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
  const out = entries
    .filter((e) => e.opacity > 0 && !inside(e.at ?? e.drawn, area))
    .map(describe);
  assert.deepEqual(out, [], `drawn outside the work area ${rect(area)}`);
}

// Nothing of the shell's size-change effect, or our skip of one, is left on
// the window: not pending, not running, no snapshot, not skipped (a skip left
// behind would eat its next close or minimize animation).
async function assertShellEffectsClear(s: Session, id: number): Promise<void> {
  const left = await s.eval<string[]>(`
    const a = global.get_window_actors().find(a => Number(a.meta_window.get_id()) === ${id});
    const wm = Main.wm, out = [];
    if (!a) throw new Error("no actor for ${id}");
    if (wm._resizePending?.has(a)) out.push("resize pending");
    if (wm._resizing?.has(a)) out.push("resizing");
    if (wm._skippedActors?.has(a)) out.push("skipped");
    if (a.__animationInfo !== undefined) out.push("animationInfo");
    out`);
  assert.deepEqual(left, [], "shell size-change state left on the window");
}

const TAKEN_OVER = /un-maximize of .*: shell effect replaced by own transition/;

async function landsOnTile(s: Session, id: number): Promise<WindowState> {
  const w = await byId(s, id);
  const snap = await s.snapshotOrNull();
  const tile = snap ? tileFor(snap, id) : undefined;
  if (tile) assert.ok(nearlySame(w.frame, tile), `${rect(w.frame)} is not its tile ${rect(tile)}`);
  return w;
}

test("PR-65 control: a window un-maximized to the tile it had is one motion", async (t) => {
  await withSession(t, {}, async (s) => {
    await autoMaximizeOff(s);
    const { win } = await maximizedBesideAnother(s);
    const maximized = (await byId(s, win.id)).frame;
    const mark = s.logMark();
    const entries = await unmaximizeTraced(s, win.id);
    const rest = await landsOnTile(s, win.id);
    assertOneMotion(entries, maximized, rest.frame);
    await assertShellEffectsClear(s, win.id);
    assert.ok(s.logSince(mark).some((l) => TAKEN_OVER.test(l)), "our transition took over the un-maximize");
  });
});

test("PR-65 (a): a Wayland window un-maximized after its tile changed is one motion", async (t) => {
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
    assert.ok(s.logSince(mark).some((l) => TAKEN_OVER.test(l)), "our transition took over the un-maximize");
  });
});

test(
  "PR-65 (b): an X11 window un-maximized after its tile changed is one motion",
  async (t) => {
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
        const [sp] = await s.waitFor(spotify, (ws) => ws.length === 1, { what: "a Spotify window", timeoutMs: 60000 });
        await s.settled();
        assert.equal(await s.focusedId(), sp.id, "Spotify has focus");
        await s.keys("Super_L", "Up");
        await s.waitFor(() => byId(s, sp.id), (w) => w.maximized, { what: "Spotify maximized" });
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
        assert.ok(s.logSince(mark).some((l) => TAKEN_OVER.test(l)), "our transition took over the un-maximize");
      },
    );
  },
);

test("PR-65 (c): an un-maximize to an unchanged tile is never drawn past the work area", async (t) => {
  await withSession(t, {}, async (s) => {
    await autoMaximizeOff(s);
    const { win } = await maximizedBesideAnother(s);
    const [{ workArea }] = await s.monitors();
    const entries = await unmaximizeTraced(s, win.id);
    await landsOnTile(s, win.id);
    assertInside(entries, workArea);
    await assertShellEffectsClear(s, win.id);
  });
});

// Dragging a maximized window by its title bar un-maximizes it under the
// pointer. That window is the user's to move until the drop, so the shell's
// effect is kept, and the drop tiles it as any other. A guard: on main it
// fails only for want of the log line naming the decision.
test("PR-65: a window dragged off its maximized state keeps the shell's effect", async (t) => {
  await withSession(t, {}, async (s) => {
    await autoMaximizeOff(s);
    const { win } = await maximizedBesideAnother(s);
    const mark = s.logMark();
    await s.drag(win.id, [960, 50], [1400, 500], { steps: 12 });
    await s.waitForLog(/drag end/, mark);
    await s.waitFor(() => byId(s, win.id), (w) => !w.maximized, { what: "the window un-maximized" });
    await s.settled();
    await landsOnTile(s, win.id);
    await assertShellEffectsClear(s, win.id);
    const lines = s.logSince(mark);
    assert.ok(!lines.some((l) => TAKEN_OVER.test(l)), "no transition of ours for a dragged window");
    assert.ok(lines.some((l) => /un-maximize of .*: shell effect kept \(dragged off\)/.test(l)), "the shell's effect was kept");
  });
});

// With the extension's animations off, the shell's stretch is abandoned all
// the same, and the window goes to its tile unanimated. Left to run, the
// stretch would keep scaling the window for the frame it restored to after
// the settle moved it to its new tile (PR-43 measured this as up to 3x).
test("PR-65: with animations off, an un-maximize after a tile change is not animated", async (t) => {
  await withSession(t, {}, async (s) => {
    await autoMaximizeOff(s);
    await s.setSetting("animations-enabled", "b", false);
    const { other, win } = await maximizedBesideAnother(s);
    await s.closeWindow(other.id);
    await s.settled();
    const [{ workArea }] = await s.monitors();
    const mark = s.logMark();
    const entries = await unmaximizeTraced(s, win.id);
    await landsOnTile(s, win.id);
    assertInside(entries, workArea);
    const scaled = entries
      .filter((e) => e.layer === "shell" && e.opacity > 0)
      .map(describe);
    assert.deepEqual(scaled, [], "the shell's stretch was drawn");
    await assertShellEffectsClear(s, win.id);
    assert.ok(
      s.logSince(mark).some((l) => /un-maximize of .*: shell effect abandoned, no animation \(animations off\)/.test(l)),
      "the shell's effect was abandoned",
    );
  });
});

// Maximized again before the client has committed the un-maximize (a client
// or script toggling it): the takeover's transition must not carry on over
// the re-maximized window. Before its fix the crossfade started with the
// actor still scaled for the half tile (2.03), on the full-screen buffer
// that the maximize then gave it: drawn up to 3630px wide for about 250ms.
// Asserted on the frame as drawn whatever its opacity, which varied from run
// to run (some runs hid the window behind the snapshot instead).
test("PR-65: a window maximized again mid un-maximize is never drawn past the work area", async (t) => {
  await withSession(t, {}, async (s) => {
    await autoMaximizeOff(s);
    const { win } = await maximizedBesideAnother(s);
    const [{ workArea }] = await s.monitors();
    const wideAll: string[] = [];
    for (const gapMs of (process.env.PR65_GAPS ?? "2,5").split(",").map(Number)) {
      await s.traceStart();
      await s.eval(`const G = imports.gi.GLib;
        const w = global.get_window_actors().map(a => a.meta_window).find(w => Number(w.get_id()) === ${win.id});
        w.unmaximize();
        G.timeout_add(G.PRIORITY_DEFAULT, ${gapMs}, () => { w.maximize(); return G.SOURCE_REMOVE; });
        0`);
      await s.waitFor(() => byId(s, win.id), (w) => w.maximized, { what: "the window maximized again" });
      await s.settled();
      const lines = await s.traceStop();
      const wide = parseTrace(lines)
        .filter((e) => e.id === win.id && e.layer !== "shell")
        .filter((e) => (e.at ?? e.drawn).width > workArea.width + 2)
        .map((e) => `${gapMs}ms gap: ${describe(e)}`);
      wideAll.push(...wide.slice(0, 3), ...(wide.length > 3 ? [`${gapMs}ms gap: ... ${wide.length} paints in all`] : []));
      const w = await byId(s, win.id);
      assert.ok(nearlySame(w.frame, workArea), `${rect(w.frame)} is maximized`);
      await assertShellEffectsClear(s, win.id);
    }
    assert.deepEqual(wideAll, [], "drawn wider than the work area");
  });
});

// With the extension's animations off, an un-maximize the extension starts
// (here the focus policy's, when a new window opens beside a maximized one)
// is not animated either. Before its fix it played the shell's stretch,
// which heads for the frame the client restores to, and, the tile having
// changed meanwhile, was cut short by the move to the tile at the commit.
test("PR-65: with animations off, the focus policy's un-maximize is not animated", async (t) => {
  await withSession(t, {}, async (s) => {
    await autoMaximizeOff(s);
    await s.setSetting("animations-enabled", "b", false);
    const { other, win } = await maximizedBesideAnother(s);
    await s.closeWindow(other.id);
    await s.settled();
    const [{ workArea }] = await s.monitors();
    await s.traceStart();
    s.spawn("1", "0", "1");
    await s.waitForWindows(1, "test-window");
    await s.waitFor(() => byId(s, win.id), (w) => !w.maximized, { what: "the policy to un-maximize the window" });
    await s.settled();
    const entries = parseTrace(await s.traceStop()).filter((e) => e.id === win.id);
    await landsOnTile(s, win.id);
    assertInside(entries, workArea);
    const stretched = entries.filter((e) => e.layer === "shell" && e.opacity > 0).map(describe);
    assert.deepEqual(stretched, [], "the shell's stretch was drawn");
    await assertShellEffectsClear(s, win.id);
  });
});
