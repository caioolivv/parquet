// SPDX-License-Identifier: GPL-3.0-or-later

// #91: the directional shortcuts on a floating window. Move takes it a step, repeating while held, and
// from the screen edge onto the monitor beyond.

import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";

import { rect } from "./lib/assert.js";
import { toggle, waitForMode } from "./lib/focus.js";
import { checkInvariants } from "./lib/invariants.js";
import { type Rect, type Session, type WindowState, withSession } from "./lib/session.js";
import { openInTurn } from "./lib/steps.js";

const KEYS = { left: "h", down: "j", up: "k", right: "l" } as const;
type Dir = keyof typeof KEYS;

const move = (s: Session, dir: Dir): Promise<void> => s.keys("Super_L", "Alt_L", KEYS[dir]);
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

test("float: presses ahead of a slow client count from where it was sent", async (t) => {
  await withSession(t, {}, async (s) => {
    await s.clearMinimizeBinding();
    const all = await openInTurn(s, 2, [], ["--slow-commit", "300"]);
    const slow = all.find((w) => w.title.includes(" w2"))!;
    await s.focus(slow.title);
    const [{ workArea }] = await s.monitors();
    const mark = s.logMark();
    const right = ["Super_L", "Alt_L", "l"];
    await s.keySequence([["Super_L", "BackSpace"], right, right, right], 120);
    await s.waitForLog(/move right: float/, mark);
    const ws = await s.settled({ stablePolls: 12 });
    const f = ws.find((w) => w.id === slow.id)!.frame;
    const centered = workArea.x + Math.trunc((workArea.width - f.width) / 2);
    assert.equal(f.width, 640, "its own size");
    assert.equal(f.x, centered + 3 * Math.round(workArea.width * 0.05), "three steps from the center");
  });
});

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

test("float: over focus mode, the move shortcut does nothing", async (t) => {
  await withSession(t, {}, async (s) => {
    await s.clearMinimizeBinding();
    const all = await openInTurn(s, 3);
    await s.focus(all[2].title);
    await toggle(s);
    await waitForMode(s, true);
    await toggleFloating(s, all[2].id, true);
    const before = await frameOf(s, all[2].id);
    const mark = s.logMark();
    await move(s, "right");
    await s.waitForLog(/move: ignored, monitor 0 is in focus mode/, mark);
    await s.settled();
    assert.deepEqual(await frameOf(s, all[2].id), before);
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
