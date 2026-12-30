// SPDX-License-Identifier: GPL-3.0-or-later

// #91: the directional shortcuts on a floating window. Focus goes from it to
// the tile in that direction; move takes it a step, repeating while held, and
// from the screen edge onto the monitor beyond.

import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";

import { rect } from "./lib/assert.js";
import { toggle, waitForMode } from "./lib/focus.js";
import { checkInvariants } from "./lib/invariants.js";
import { type Rect, type Session, type WindowState, withSession } from "./lib/session.js";
import { openInTurn, putOnRight } from "./lib/steps.js";

const KEYS = { left: "h", down: "j", up: "k", right: "l" } as const;
type Dir = keyof typeof KEYS;

const move = (s: Session, dir: Dir): Promise<void> => s.keys("Super_L", "Alt_L", KEYS[dir]);
const focusKey = (s: Session, dir: Dir): Promise<void> => s.keys("Super_L", KEYS[dir]);
const frameOf = async (s: Session, id: number): Promise<Rect> =>
  (await s.windows()).find((w) => w.id === id)!.frame;

async function waitForFrame(s: Session, id: number, ok: (f: Rect) => boolean, what: string): Promise<Rect> {
  return s.waitFor(() => frameOf(s, id), ok, { what });
}

async function moveTo(s: Session, id: number, dir: Dir): Promise<Rect> {
  const before = rect(await frameOf(s, id));
  await move(s, dir);
  return waitForFrame(s, id, (f) => rect(f) !== before, `a move ${dir}`);
}

async function toggleFloating(s: Session, id: number, floating: boolean): Promise<void> {
  await s.keys("Super_L", "BackSpace");
  await s.waitFor(
    () => s.snapshot(),
    (sn) => sn.floating.some((f) => f.id === id) === floating,
    { what: floating ? "the window to float" : "the window to tile" },
  );
  await s.settled();
}

// `tiles` tiled windows, then one floated over them, focused: [float, ...tiles
// from the left].
async function floatOver(s: Session, tiles: number, flags: string[] = []): Promise<WindowState[]> {
  await s.clearMinimizeBinding();
  const all = await openInTurn(s, tiles + 1, [], flags);
  const float = all.find((w) => w.title.includes(` w${tiles + 1}`))!;
  await s.focus(float.title);
  await toggleFloating(s, float.id, true);
  const now = await s.settled();
  const rest = now.filter((w) => w.id !== float.id).sort((a, b) => a.frame.x - b.frame.x);
  return [now.find((w) => w.id === float.id)!, ...rest];
}

async function focusFrom(s: Session, from: WindowState, dir: Dir, to: WindowState): Promise<void> {
  await s.focus(from.title);
  await focusKey(s, dir);
  await s.waitFor(
    () => s.focusedId(),
    (id) => id === to.id,
    { what: `focus ${dir} from the float to ${to.title}` },
  );
}

test("float: focus goes from a floating window to the tile in each direction", async (t) => {
  await withSession(t, {}, async (s) => {
    const [float, left, right] = await floatOver(s, 2);
    await focusFrom(s, float, "left", left);
    await focusFrom(s, float, "right", right);
    // The tiles' centers are level with the float's: off center, one is below
    // or above, and the float's side of the screen says which.
    await s.focus(float.title);
    await moveTo(s, float.id, "up");
    await moveTo(s, float.id, "left");
    await focusFrom(s, float, "down", left);
    await s.focus(float.title);
    await moveTo(s, float.id, "down");
    await moveTo(s, float.id, "down");
    await moveTo(s, float.id, "right");
    await moveTo(s, float.id, "right");
    await focusFrom(s, float, "up", right);
  });
});

test("float: focus from a tile never lands on a floating window", async (t) => {
  await withSession(t, {}, async (s) => {
    const [float, left, right] = await floatOver(s, 2);
    await s.focus(left.title);
    await focusKey(s, "right");
    await s.waitFor(
      () => s.focusedId(),
      (id) => id === right.id,
      { what: "focus past the float to the right tile" },
    );
    // Nothing but the float above or below.
    for (const dir of ["up", "down"] as const) {
      const mark = s.logMark();
      await focusKey(s, dir);
      await s.waitForLog(new RegExp(`keybinding focus-${dir}$`), mark);
      await s.settled();
      assert.equal(await s.focusedId(), right.id, `focus stays, ${dir}`);
    }
    assert.ok(float);
  });
});

test("float: a move takes 5% of the screen, and tiling again uses where it is", async (t) => {
  await withSession(t, {}, async (s) => {
    const [float, , right] = await floatOver(s, 2);
    const [{ workArea }] = await s.monitors();
    const dx = Math.round(workArea.width * 0.05);
    const dy = Math.round(workArea.height * 0.05);
    const from = float.frame;
    assert.deepEqual(await moveTo(s, float.id, "right"), { ...from, x: from.x + dx });
    assert.deepEqual(await moveTo(s, float.id, "down"), { ...from, x: from.x + dx, y: from.y + dy });
    assert.deepEqual(await moveTo(s, float.id, "left"), { ...from, y: from.y + dy });
    assert.deepEqual(await moveTo(s, float.id, "up"), from);
    for (let i = 0; i < 5; i++) await moveTo(s, float.id, "left");
    await s.settled();
    // It was floated out of the right-hand side, and is now on the left.
    await toggleFloating(s, float.id, false);
    const ws = await s.settled();
    const tiled = ws.find((w) => w.id === float.id)!;
    assert.ok(tiled.frame.x < ws.find((w) => w.id === right.id)!.frame.x, "tiled where it was moved to");
    assert.deepEqual(await checkInvariants(s), [], "invariants");
  });
});

test("float: a held move repeats and stops at the edge; the next press crosses", async (t) => {
  await withSession(t, { monitors: 2, flags: ["size=1920x1080,1280x720"] }, async (s) => {
    const [float] = await floatOver(s, 2);
    const [first, second] = await s.monitors();
    const area = first.workArea;
    const size = { width: float.frame.width, height: float.frame.height };
    const edge = area.x + area.width - size.width;
    // Low enough that the smaller monitor has to take it up.
    for (let i = 0; i < 4; i++) await moveTo(s, float.id, "down");
    const low = (await frameOf(s, float.id)).y;
    assert.ok(low + size.height > second.workArea.y + second.workArea.height, "low");

    await s.press("Super_L", "Alt_L", "l");
    // Several steps from one press: the hold carries it there.
    await waitForFrame(s, float.id, (f) => f.x === edge, "the held move to reach the edge");
    // Well past the delay and the autorepeat's: held, it must not cross.
    await sleep(1000);
    assert.deepEqual(await frameOf(s, float.id), { ...float.frame, x: edge, y: low }, "stopped at the edge");
    await s.release("l", "Alt_L", "Super_L");

    const to = second.workArea;
    const y = to.y + to.height - size.height;
    assert.deepEqual(await moveTo(s, float.id, "right"), { ...size, x: to.x, y }, "just inside");
    await s.settled();
    assert.equal((await s.window(float.title)).monitor, 1);
    assert.equal(await s.focusedId(), float.id, "still focused");

    // To the far edge, where no monitor is left: refused, with a shake.
    const far = to.x + to.width - size.width;
    await s.press("Super_L", "Alt_L", "l");
    await waitForFrame(s, float.id, (f) => f.x === far, "the far edge");
    await s.release("l", "Alt_L", "Super_L");
    await s.settled();
    const refused = s.logMark();
    await move(s, "right");
    await s.waitForLog(/shake test-window/, refused);
    await s.settled();
    assert.deepEqual(await frameOf(s, float.id), { ...size, x: far, y });

    await toggleFloating(s, float.id, false);
    const sn = await s.snapshot();
    assert.equal(sn.tiles.find((x) => x.id === float.id)?.monitor, 1, "tiled on the monitor it is on");
    assert.deepEqual(await checkInvariants(s), [], "invariants");
  });
});

test("float: letting go of the modifiers ends a held move", async (t) => {
  await withSession(t, {}, async (s) => {
    const [float] = await floatOver(s, 2);
    const [{ workArea }] = await s.monitors();
    const edge = workArea.x + workArea.width - float.frame.width;
    await s.press("Super_L", "Alt_L", "h");
    await waitForFrame(s, float.id, (f) => f.x === workArea.x, "the left edge");
    await s.release("h", "Alt_L", "Super_L");
    await s.settled();

    await s.press("Super_L", "Alt_L", "l");
    await waitForFrame(s, float.id, (f) => f.x > workArea.x + 150, "the held move to go on");
    // The key stays down.
    await s.release("Alt_L", "Super_L");
    await s.settled();
    const stopped = await frameOf(s, float.id);
    assert.ok(stopped.x < edge, "stopped short of the edge");
    await sleep(300);
    assert.deepEqual(await frameOf(s, float.id), stopped);
    await s.release("l");
    await s.waitFor(
      () => s.cost(),
      (c) => c.report?.pending === 0,
      { what: "no work armed after the hold" },
    );
  });
});

// Quick clients answer between the presses, slow ones after them all: a press
// between two answers finds the window where an earlier press sent it.
for (const commit of ["40", "90", "200", "300"]) {
  test(`float: no press is lost ahead of a client that commits ${commit}ms late`, async (t) => {
    await withSession(t, {}, async (s) => {
      await s.clearMinimizeBinding();
      const all = await openInTurn(s, 2, [], ["--slow-commit", commit]);
      const slow = all.find((w) => w.title.includes(" w2"))!;
      await s.focus(slow.title);
      const [{ workArea }] = await s.monitors();
      const right = ["Super_L", "Alt_L", "l"];
      const mark = s.logMark();
      await s.keySequence([["Super_L", "BackSpace"], ...Array<string[]>(6).fill(right)], 70);
      await s.waitForLog(/move right: float/, mark);
      const ws = await s.settled({ stablePolls: 12 });
      const f = ws.find((w) => w.id === slow.id)!.frame;
      const centered = workArea.x + Math.trunc((workArea.width - f.width) / 2);
      assert.equal(f.width, 640, "its own size");
      assert.equal(f.x, centered + 6 * Math.round(workArea.width * 0.05), "six steps from the center");
    });
  });
}

test("float: a move with animations off places it at once", async (t) => {
  await withSession(t, {}, async (s) => {
    const [float] = await floatOver(s, 2);
    await s.setAnimations(false);
    const after = await moveTo(s, float.id, "right");
    assert.ok(after.x > float.frame.x);
    const { actor } = await s.window(float.title);
    assert.deepEqual([actor!.translationX, actor!.scaleX], [0, 1], "nothing animating");
  });
});

test("float: a maximized floating window is not moved", async (t) => {
  await withSession(t, {}, async (s) => {
    const [float] = await floatOver(s, 2);
    await s.eval(`global.get_window_actors().map(a => a.meta_window)
      .find(w => w.get_id() === ${float.id}).maximize(); 0`);
    await s.waitFor(
      () => s.window(float.title),
      (w) => w.maximized,
      { what: "the float maximized" },
    );
    const at = (await s.settled()).find((w) => w.id === float.id)!.frame;
    const mark = s.logMark();
    await move(s, "right");
    await s.waitForLog(/keybinding move-right$/, mark);
    await s.settled();
    assert.deepEqual(await frameOf(s, float.id), at);
    assert.ok((await s.window(float.title)).maximized);
  });
});

// Turns tiling off on the focused window's monitor.
async function tilingOff(s: Session): Promise<void> {
  await s.keys("Shift_L", "Super_L", "t");
  await s.waitFor(
    () => s.snapshot(),
    (sn) => (sn.noTiling?.length ?? 0) === 1,
    { what: "tiling off" },
  );
  await s.settled();
}

// Holds the move shortcut until the window is at `x`, and lets go.
async function holdTo(s: Session, id: number, dir: Dir, x: number): Promise<void> {
  await s.press("Super_L", "Alt_L", KEYS[dir]);
  await waitForFrame(s, id, (f) => f.x === x, `the held move ${dir} to reach ${x}`);
  await s.release(KEYS[dir], "Alt_L", "Super_L");
  await s.settled();
}

// A press of the move shortcut that leaves every window where it is.
async function moveIgnored(s: Session): Promise<void> {
  const before = (await s.settled()).map((w) => [w.id, rect(w.frame)]);
  const mark = s.logMark();
  await move(s, "right");
  await s.waitForLog(/move: ignored/, mark);
  assert.deepEqual(
    (await s.settled()).map((w) => [w.id, rect(w.frame)]),
    before,
  );
}

test("float: moves over focus mode, off its monitor and back; the centered window stays", async (t) => {
  await withSession(t, { monitors: 2 }, async (s) => {
    await s.clearMinimizeBinding();
    const all = await openInTurn(s, 3);
    const float = all.find((w) => w.title.includes(" w3"))!;
    const [{ workArea }, other] = await s.monitors();
    await s.focus(float.title);
    await toggle(s);
    await waitForMode(s, true);
    await toggleFloating(s, float.id, true);
    await s.focus(float.title);

    const from = await frameOf(s, float.id);
    const step = Math.round(workArea.width * 0.05);
    assert.deepEqual(await moveTo(s, float.id, "right"), { ...from, x: from.x + step }, "a step");
    const edge = workArea.x + workArea.width - from.width;
    await holdTo(s, float.id, "right", edge);
    assert.equal((await moveTo(s, float.id, "right")).x, other.workArea.x, "onto the other monitor");
    await s.settled();
    await waitForMode(s, true);
    assert.equal((await moveTo(s, float.id, "left")).x, edge, "back over focus mode");
    await s.settled();
    assert.equal((await moveTo(s, float.id, "left")).x, edge - step, "and on");

    const { centered } = (await s.snapshot()).focusMode![0];
    await s.focus(all.find((w) => w.id === centered.id)!.title);
    await moveIgnored(s);
  });
});

test("float: with tiling off, focus and move do nothing, and no float crosses onto the screen", async (t) => {
  await withSession(t, { monitors: 2 }, async (s) => {
    await s.clearMinimizeBinding();
    const all = await openInTurn(s, 4);
    const [away, awayFloat, free, float] = [" w1", " w2", " w3", " w4"].map(
      (n) => all.find((w) => w.title.includes(n))!,
    );
    const other = (await s.monitors())[1].workArea;
    for (const w of [away, awayFloat]) {
      await s.focus(w.title);
      await s.waitFor(
        async () => {
          await move(s, "right");
          return (await s.settled()).find((x) => x.id === w.id)!.monitor;
        },
        (m) => m === 1,
        { what: "a tile on the other monitor" },
      );
    }
    await toggleFloating(s, awayFloat.id, true);
    await s.focus(float.title);
    await toggleFloating(s, float.id, true);
    await tilingOff(s);

    // A float, and a window that is only free to be dragged.
    for (const w of [float, free]) {
      await s.focus(w.title);
      await moveIgnored(s);
      const mark = s.logMark();
      await focusKey(s, "right");
      await s.waitForLog(/focus: ignored, tiling is off/, mark);
      assert.equal(await s.focusedId(), w.id);
    }

    // On the tiled monitor they work, up to the edge of the other one.
    await focusFrom(s, awayFloat, "left", away);
    await s.focus(awayFloat.title);
    await holdTo(s, awayFloat.id, "left", other.x);
    const mark = s.logMark();
    await move(s, "left");
    await s.waitForLog(/shake test-window/, mark);
    assert.equal((await frameOf(s, awayFloat.id)).x, other.x, "stays on its monitor");
  });
});

test("float: with no tile that way, focus goes to the one under it", async (t) => {
  await withSession(t, {}, async (s) => {
    const [float, tile] = await floatOver(s, 1);
    for (const dir of ["left", "down", "up", "right"] as const) await focusFrom(s, float, dir, tile);
  });
});

test("float: focus goes to a tile on another monitor, and nowhere without one", async (t) => {
  await withSession(t, { monitors: 2 }, async (s) => {
    const [float, tile] = await floatOver(s, 1);
    await s.focus(tile.title);
    await move(s, "right");
    await s.waitFor(
      () => s.window(tile.title),
      (w) => w.monitor === 1,
      { what: "the tile on the other monitor" },
    );
    await s.settled();
    await focusFrom(s, float, "right", tile);
    await s.focus(float.title);
    const mark = s.logMark();
    await focusKey(s, "left");
    await s.waitForLog(/keybinding focus-left$/, mark);
    await s.settled();
    assert.equal(await s.focusedId(), float.id, "nothing that way or under it");
  });
});

// The client takes longer to answer the float than the keys take to come, so
// un-floating reads the tile it left unless it goes by where the float was sent.
test("float: tiled again before a slow client answers, it goes by where it was sent", async (t) => {
  await withSession(t, {}, async (s) => {
    await s.clearMinimizeBinding();
    const all = await openInTurn(s, 2, [], ["--slow-commit", "800"]);
    const slow = all.find((w) => w.title.includes(" w2"))!;
    const fast = all.find((w) => w.id !== slow.id)!;
    await putOnRight(s, slow.title);
    await s.focus(slow.title);
    const toggleKey = ["Super_L", "BackSpace"];
    const left = ["Super_L", "Alt_L", "h"];
    const mark = s.logMark();
    await s.keySequence([toggleKey, left, left, toggleKey], 100);
    await s.waitForLog(/re-tiled: /, mark);
    const ws = await s.settled({ stablePolls: 20 });
    const x = (id: number): number => ws.find((w) => w.id === id)!.frame.x;
    assert.ok(x(slow.id) < x(fast.id), "tiled on the side it was moved to");
    assert.deepEqual(await checkInvariants(s), [], "invariants");
  });
});

test("float: floated and tiled again before a slow client answers, it returns to its tile", async (t) => {
  await withSession(t, {}, async (s) => {
    const all = await openInTurn(s, 2, [], ["--slow-commit", "800"]);
    const slow = all.find((w) => w.title.includes(" w2"))!;
    await s.focus(slow.title);
    // Off the even split a window inserted anew would get.
    await s.keys("Super_L", "Control_L", "l");
    await s.keys("Super_L", "Control_L", "l");
    const before = (await s.settled({ stablePolls: 20 })).map((w) => [w.id, rect(w.frame)]).sort();
    const { trees } = await s.snapshot();
    const mark = s.logMark();
    const toggleKey = ["Super_L", "BackSpace"];
    await s.keySequence([toggleKey, toggleKey], 100);
    await s.waitForLog(/re-tiled: /, mark);
    const after = (await s.settled({ stablePolls: 20 })).map((w) => [w.id, rect(w.frame)]).sort();
    assert.deepEqual((await s.snapshot()).trees, trees, "the same layout");
    assert.deepEqual(after, before);
  });
});

test("float: a held move shortcut still moves a tile with the autorepeat", async (t) => {
  await withSession(t, {}, async (s) => {
    const [left] = (await openInTurn(s, 3)).sort((a, b) => a.frame.x - b.frame.x);
    await s.focus(left.title);
    const mark = s.logMark();
    await s.press("Super_L", "Alt_L", "l");
    await s.waitFor(
      async () => s.logSince(mark).filter((l) => /keybinding move-right$/.test(l)).length,
      (n) => n > 2,
      { what: "the autorepeat to press it again" },
    );
    await s.release("l", "Alt_L", "Super_L");
  });
});
