// SPDX-License-Identifier: GPL-3.0-or-later

// #92: the resize shortcuts on a floating window. A press changes its width or
// height by 5% of the work area around its center; held, it goes on smoothly
// until let go or there is no room left.

import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";

import { rect } from "./lib/assert.js";
import { toggle, waitForMode } from "./lib/focus.js";
import { checkInvariants } from "./lib/invariants.js";
import { type Rect, type Session, type WindowState, withSession } from "./lib/session.js";
import { openInTurn } from "./lib/steps.js";

const KEYS = { narrower: "h", taller: "j", shorter: "k", wider: "l" } as const;
type Change = keyof typeof KEYS;

const chord = (change: Change): string[] => ["Super_L", "Control_L", KEYS[change]];
const press = (s: Session, change: Change): Promise<void> => s.press(...chord(change));
const letGo = (s: Session, change: Change): Promise<void> => s.release(...chord(change).reverse());

async function frameOf(s: Session, id: number): Promise<Rect> {
  return (await s.windows()).find((w) => w.id === id)!.frame;
}

const waitForFrame = (s: Session, id: number, ok: (f: Rect) => boolean, what: string): Promise<Rect> =>
  s.waitFor(() => frameOf(s, id), ok, { what });

// The frame once nothing moves, on a client that may be slow to answer.
async function restingFrame(s: Session, id: number, stablePolls?: number): Promise<Rect> {
  return (await s.settled({ stablePolls })).find((w) => w.id === id)!.frame;
}

async function resize(s: Session, id: number, change: Change): Promise<Rect> {
  const before = rect(await frameOf(s, id));
  await s.keys(...chord(change));
  await waitForFrame(s, id, (f) => rect(f) !== before, change);
  return restingFrame(s, id);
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

// `tiles` tiled windows and one floated over them, focused.
async function floatOver(s: Session, flags: string[] = [], tiles = 1): Promise<WindowState> {
  await s.clearMinimizeBinding();
  const all = await openInTurn(s, tiles + 1, [], flags);
  const float = all.find((w) => w.title.includes(` w${tiles + 1}`))!;
  await s.focus(float.title);
  await toggleFloating(s, float.id, true);
  return s.window(float.title);
}

// One press that is refused: a shake, and the window stays as it was.
async function refused(s: Session, id: number, change: Change): Promise<void> {
  const before = await restingFrame(s, id);
  const mark = s.logMark();
  await s.keys(...chord(change));
  await s.waitForLog(/shake test-window/, mark);
  assert.deepEqual(await restingFrame(s, id), before, `${change}: nothing changes`);
}

async function noWorkLeft(s: Session): Promise<void> {
  await s.waitFor(
    () => s.cost(),
    (c) => c.report?.pending === 0,
    { what: "no work armed after the hold" },
  );
}

const centerX = (f: Rect): number => f.x + f.width / 2;
const centerY = (f: Rect): number => f.y + f.height / 2;

async function steps(s: Session): Promise<{ area: Rect; dx: number; dy: number }> {
  const [{ workArea }] = await s.monitors();
  return {
    area: workArea,
    dx: Math.round(workArea.width * 0.05),
    dy: Math.round(workArea.height * 0.05),
  };
}

test("float resize: 5% of the screen on each axis, around the center, and back", async (t) => {
  // A height whose step is odd, so that rounding has a chance to drift.
  await withSession(t, { flags: ["size=1900x1092"] }, async (s) => {
    const { id, frame } = await floatOver(s);
    const { dx, dy } = await steps(s);
    assert.ok(dx % 2 === 1 || dy % 2 === 1, `an odd step: ${dx}, ${dy}`);
    for (let round = 0; round < 3; round++) {
      const wide = await resize(s, id, "wider");
      assert.deepEqual([wide.width, wide.height, wide.y], [frame.width + dx, frame.height, frame.y]);
      assert.ok(Math.abs(centerX(wide) - centerX(frame)) <= 0.5, "the center stays");
      const tall = await resize(s, id, "taller");
      assert.deepEqual([tall.width, tall.height, tall.x], [wide.width, frame.height + dy, wide.x]);
      assert.ok(Math.abs(centerY(tall) - centerY(frame)) <= 0.5, "the center stays");
      await resize(s, id, "narrower");
      assert.deepEqual(await resize(s, id, "shorter"), frame, `round ${round}: back where it was`);
    }
    const small = await resize(s, id, "narrower");
    assert.equal(small.width, frame.width - dx);
    assert.deepEqual(await resize(s, id, "wider"), frame);
  });
});

test("float resize: stops at the client's minimum size, with a shake", async (t) => {
  await withSession(t, {}, async (s) => {
    const { id, frame } = await floatOver(s, ["--min-width", "500", "--min-height", "350"]);
    await press(s, "narrower");
    const mark = s.logMark();
    await s.waitForLog(/shake test-window/, mark);
    await letGo(s, "narrower");
    const narrow = await restingFrame(s, id);
    assert.ok(narrow.width >= 500 && narrow.width < 560, `at the minimum: ${narrow.width}`);
    assert.ok(Math.abs(centerX(narrow) - centerX(frame)) <= 1, "around the center");
    await refused(s, id, "narrower");
    await resize(s, id, "shorter");
    await refused(s, id, "shorter");
    assert.ok((await frameOf(s, id)).height >= 350);
  });
});

test("float resize: a fixed-size window only shakes", async (t) => {
  await withSession(t, {}, async (s) => {
    const { id } = await floatOver(s, ["--fixed"]);
    for (const change of ["wider", "narrower", "taller", "shorter"] as const) await refused(s, id, change);
  });
});

test("float resize: at a screen edge it is pushed back inside, up to the whole work area", async (t) => {
  await withSession(t, {}, async (s) => {
    const { id, frame } = await floatOver(s);
    const { area, dx } = await steps(s);
    const right = area.x + area.width;
    await s.press("Super_L", "Alt_L", "l");
    await waitForFrame(s, id, (f) => f.x + f.width === right, "the float at the right edge");
    await s.release("l", "Alt_L", "Super_L");
    await s.settled();
    const wide = await resize(s, id, "wider");
    assert.deepEqual(wide, { ...frame, x: right - frame.width - dx, width: frame.width + dx });

    for (const change of ["wider", "taller"] as const) {
      const mark = s.logMark();
      await press(s, change);
      await s.waitForLog(/shake test-window/, mark);
      await letGo(s, change);
      await s.settled();
    }
    assert.deepEqual(await restingFrame(s, id), area, "the whole work area");
    await refused(s, id, "wider");
    await noWorkLeft(s);
  });
});

for (const [client, flags] of [
  ["", []],
  [" with a slow client", ["--slow-commit", "70"]],
] as const) {
  test(`float resize: held, it goes on until let go${client}`, async (t) => {
    await withSession(t, {}, async (s) => {
      await s.setAnimations(true);
      const { id, frame } = await floatOver(s, [...flags]);
      const { dx, area } = await steps(s);
      await press(s, "wider");
      const widths = new Set<number>();
      await waitForFrame(
        s,
        id,
        (f) => {
          widths.add(f.width);
          assert.ok(Math.abs(centerX(f) - centerX(frame)) <= 1, `off center: ${rect(f)}`);
          return f.width > frame.width + 4 * dx;
        },
        "the held shortcut to carry on",
      );
      await letGo(s, "wider");
      const end = await restingFrame(s, id, 12);
      assert.ok(end.width < area.width, "stopped short of the screen's width");
      const between = [...widths].filter((w) => (w - frame.width) % dx !== 0);
      assert.ok(between.length > 1, `by frames, not steps: ${[...widths].join()}`);
      await sleep(300);
      assert.deepEqual(await frameOf(s, id), end, "nothing after the release");
      assert.deepEqual([end.y, end.height], [frame.y, frame.height]);
      await noWorkLeft(s);
      // The next press counts from where the hold ended.
      await s.keys(...chord("narrower"));
      await waitForFrame(s, id, (f) => f.width === end.width - dx, "one step back");
    });
  });
}

// Quick clients answer between the presses, slow ones after them all.
for (const commit of ["40", "90", "300"]) {
  test(`float resize: no press is lost ahead of a client that commits ${commit}ms late`, async (t) => {
    await withSession(t, {}, async (s) => {
      const { id, frame } = await floatOver(s, ["--slow-commit", commit]);
      const { area, dx } = await steps(s);
      await s.keySequence(Array<string[]>(4).fill(chord("wider")), 70);
      const wide = await waitForFrame(s, id, (f) => f.width === frame.width + 4 * dx, "four steps");
      assert.equal(centerX(wide), centerX(frame));
      await restingFrame(s, id, 12);

      // At the edge, where the position says nothing of what was answered.
      const left = ["Super_L", "Alt_L", "h"];
      await s.press(...left);
      await waitForFrame(s, id, (f) => f.x === area.x, "the left edge");
      await s.release(...left.reverse());
      await restingFrame(s, id, 12);
      await s.keySequence(Array<string[]>(4).fill(chord("wider")), 70);
      const most = Math.min(area.width, wide.width + 4 * dx);
      await waitForFrame(s, id, (f) => f.width === most, "four more");
      assert.deepEqual(await restingFrame(s, id, 12), { ...wide, x: area.x, width: most });
    });
  });
}

test("float resize: a client that rounds to cells stays in place", async (t) => {
  await withSession(t, {}, async (s) => {
    const { id } = await floatOver(s, ["--snap", "37"]);
    // It was centered at the size asked for, which it rounded: the first resize
    // on each axis takes up the center it has.
    for (const change of ["wider", "taller", "narrower"] as const) await resize(s, id, change);
    const start = await resize(s, id, "shorter");
    for (let i = 0; i < 4; i++) {
      await resize(s, id, "wider");
      await resize(s, id, "taller");
      await resize(s, id, "narrower");
      await resize(s, id, "shorter");
    }
    assert.deepEqual(await frameOf(s, id), start);
  });
});

test("float resize: after a resize by hand it goes on from that size and center", async (t) => {
  await withSession(t, {}, async (s) => {
    const { id } = await floatOver(s);
    const { dx } = await steps(s);
    const wide = await resize(s, id, "wider");
    const x = wide.x + wide.width - 1;
    const y = wide.y + Math.round(wide.height / 2);
    const mark = rect(wide);
    await s.drag(id, [x, y], [x + 30, y], { op: "RESIZING_E" });
    await waitForFrame(s, id, (f) => rect(f) !== mark, "the drag to resize it");
    const dragged = await restingFrame(s, id);
    assert.equal(dragged.x, wide.x);
    const next = await resize(s, id, "wider");
    assert.equal(next.width, dragged.width + dx);
    assert.ok(Math.abs(centerX(next) - centerX(dragged)) <= 0.5, "around its new center");
  });
});

test("float resize: after GNOME's keyboard resize it goes on from that size", async (t) => {
  await withSession(t, {}, async (s) => {
    const { id } = await floatOver(s);
    const { dx } = await steps(s);
    const wide = await resize(s, id, "wider");
    const mark = rect(wide);
    await s.keys("Alt_L", "F8");
    for (let i = 0; i < 3; i++) await s.keys("Right");
    await s.keys("Return");
    await waitForFrame(s, id, (f) => rect(f) !== mark, "the keyboard resize");
    const by = await restingFrame(s, id);
    assert.ok(
      by.x === wide.x && by.width > wide.width && by.width <= wide.width + 40,
      `a little: ${rect(by)}`,
    );
    assert.equal((await resize(s, id, "wider")).width, by.width + dx);
  });
});

test("float resize: on a second monitor it goes by that one's size and edge", async (t) => {
  await withSession(t, { monitors: 2, flags: ["size=1920x1080,1280x720"] }, async (s) => {
    const { id, title, frame } = await floatOver(s);
    const { workArea: area } = (await s.monitors())[1];
    const right = area.x + area.width;
    const move = ["Super_L", "Alt_L", "l"];
    const first = (await s.monitors())[0].workArea;
    await s.press(...move);
    await waitForFrame(s, id, (f) => f.x + f.width === first.x + first.width, "the first monitor's edge");
    await s.release(...move.reverse());
    await s.settled();
    await s.press(...move.reverse());
    await waitForFrame(s, id, (f) => f.x + f.width === right, "the second monitor's edge");
    await s.release(...move.reverse());
    await s.settled();
    const width = frame.width + Math.round(area.width * 0.05);
    const wide = await resize(s, id, "wider");
    assert.deepEqual([wide.x, wide.width], [right - width, width], "pushed back inside");

    const mark = s.logMark();
    await press(s, "wider");
    await s.waitForLog(/shake test-window/, mark);
    await letGo(s, "wider");
    const full = await restingFrame(s, id);
    assert.deepEqual([full.x, full.width], [area.x, area.width], "as wide as its monitor");
    assert.equal((await s.window(title)).monitor, 1);
  });
});

test("float resize: with animations off it is placed at once, and a hold goes on", async (t) => {
  await withSession(t, {}, async (s) => {
    const { id, title, frame } = await floatOver(s);
    await s.setAnimations(false);
    const { dy } = await steps(s);
    assert.equal((await resize(s, id, "taller")).height, frame.height + dy);
    const { actor } = await s.window(title);
    assert.deepEqual([actor!.translationY, actor!.scaleY], [0, 1], "nothing animating");
    await press(s, "taller");
    await waitForFrame(s, id, (f) => f.height > frame.height + 4 * dy, "the hold to carry on");
    await letGo(s, "taller");
    await noWorkLeft(s);
  });
});

for (const [state, enter, holds] of [
  ["maximized", "w.maximize()", "w.maximized_horizontally && w.maximized_vertically"],
  ["full screen", "w.make_fullscreen()", "w.is_fullscreen()"],
  // By GNOME's own shortcut, Super+Left.
  ["half-snapped", null, "w.maximized_vertically && !w.maximized_horizontally"],
] as const) {
  test(`float resize: a ${state} floating window is left alone`, async (t) => {
    await withSession(t, {}, async (s) => {
      const { id } = await floatOver(s);
      const find = `const w = global.get_window_actors().map(a => a.meta_window).find(w => w.get_id() === ${id});`;
      const inState = (): Promise<boolean> => s.eval<boolean>(`${find} Boolean(${holds})`);
      if (enter) await s.eval(`${find} ${enter}; 0`);
      else await s.keys("Super_L", "Left");
      await s.waitFor(inState, (on) => on, { what: `the float ${state}` });
      const before = await restingFrame(s, id);
      for (const [change, key] of [
        ["narrower", "left"],
        ["shorter", "up"],
      ] as const) {
        const mark = s.logMark();
        await s.keys(...chord(change));
        await s.waitForLog(new RegExp(`keybinding resize-${key}$`), mark);
        assert.deepEqual(await restingFrame(s, id), before);
      }
      assert.ok(await inState(), `still ${state}`);
    });
  });
}

// Focus mode leaves a float its shortcuts, and tiling off takes them from
// every window.
for (const mode of ["focus mode", "tiling off"] as const) {
  test(`float resize: ${mode === "focus mode" ? "works over focus mode, on the float only" : "nothing with tiling off"}`, async (t) => {
    await withSession(t, {}, async (s) => {
      const { id, title, frame } = await floatOver(s, [], 2);
      const other = (await s.windows()).find((w) => w.id !== id)!;
      await s.focus(other.title);
      if (mode === "focus mode") {
        await toggle(s);
        await waitForMode(s, true);
      } else {
        await s.keys("Shift_L", "Super_L", "t");
        await s.waitFor(
          () => s.snapshot(),
          (sn) => (sn.noTiling?.length ?? 0) === 1,
          { what: "tiling off" },
        );
      }
      const still = await restingFrame(s, other.id);
      const mark = s.logMark();
      await s.keys(...chord("wider"));
      await s.waitForLog(/resize: ignored/, mark);

      await s.focus(title);
      if (mode === "tiling off") {
        const before = await restingFrame(s, id);
        const pressed = s.logMark();
        await s.keys(...chord("wider"));
        await s.waitForLog(/resize: ignored, tiling is off/, pressed);
        assert.deepEqual(await restingFrame(s, id), before, "the float stays");
        return;
      }
      const { dx } = await steps(s);
      assert.equal((await resize(s, id, "wider")).width, frame.width + dx);
      await press(s, "wider");
      await waitForFrame(s, id, (f) => f.width > frame.width + 4 * dx, "the hold to carry on");
      await letGo(s, "wider");
      await s.settled();
      assert.deepEqual(await frameOf(s, other.id), still, "the other window stays");
      await noWorkLeft(s);
    });
  });
}

test("float resize: tiled again, a resized float goes where it is, not back to its tile", async (t) => {
  await withSession(t, {}, async (s) => {
    const { id } = await floatOver(s);
    await resize(s, id, "wider");
    const mark = s.logMark();
    await toggleFloating(s, id, false);
    const line = await s.waitForLog(/re-tiled: /, mark);
    assert.match(line, /anchored on live frame/);
    assert.deepEqual(await checkInvariants(s), [], "invariants");
  });
});
