// SPDX-License-Identifier: GPL-3.0-or-later

// #116: a tap of a resize shortcut takes one step; held, it goes on smoothly
// until the key or a modifier is let go, the room runs out or the window can
// no longer be resized. Without the hold, the held scenarios see steps behind
// the key-repeat delay, and nothing stops the resize but the release.

import assert from "node:assert/strict";
import { test } from "node:test";

import { setTimeout as sleep } from "node:timers/promises";

import { treeOn } from "./lib/assert.js";
import { PROBE, type Sample, STOP } from "./lib/barPaints.js";
import { checkInvariants } from "./lib/invariants.js";
import { type Session, UUID, type WindowState, withSession } from "./lib/session.js";
import { openInTurn } from "./lib/steps.js";
import { parseTrace, type TraceEntry } from "./lib/trace.js";

// The width of the split: the work area of a 1920px monitor.
const SPAN = 1920;
const STEP = 0.05 * SPAN;

const hold = (s: Session, key = "l"): Promise<void> => s.press("Super_L", "Control_L", key);
const letGo = (s: Session, key = "l"): Promise<void> => s.release(key, "Control_L", "Super_L");

async function ratio(s: Session): Promise<number> {
  const root = treeOn(await s.snapshot(), 0);
  assert.ok(root && "ratio" in root, "two tiles side by side");
  return root.ratio;
}

// Two windows side by side, the left one focused: [left, right].
async function pair(s: Session, flags: string[] = [], lastFlags: string[] = []): Promise<WindowState[]> {
  const ws = (await openInTurn(s, 2, flags, lastFlags)).sort((a, b) => a.frame.x - b.frame.x);
  await s.focus(ws[0].title);
  await s.settled();
  return ws;
}

// The hold has carried the split past the step.
async function moving(s: Session, from: number): Promise<void> {
  await s.waitFor(
    () => ratio(s),
    (r) => r > from + 0.08,
    { what: "the held shortcut to carry the split on" },
  );
}

async function atRest(s: Session): Promise<void> {
  await s.settled();
  await s.waitFor(
    () => s.cost(),
    (c) => c.report?.pending === 0,
    { what: "no work armed after the hold" },
  );
}

// Nothing moves any more and nothing is armed, whether or not the key is up.
async function assertStopped(s: Session, why: string): Promise<void> {
  await atRest(s);
  const before = (await s.snapshot()).trees;
  await sleep(300);
  assert.deepEqual((await s.snapshot()).trees, before, why);
}

// The left window's drawn width, each time it changes.
function widths(entries: TraceEntry[], id: number): Array<{ ms: number; width: number }> {
  const out: Array<{ ms: number; width: number }> = [];
  for (const e of entries) {
    if (e.id !== id || e.layer !== "actor" || !e.at || e.opacity === 0) continue;
    if (out.at(-1)?.width !== e.at.width) out.push({ ms: Number(e.ms), width: e.at.width });
  }
  return out;
}

test("resize hold: a tap moves exactly one step", async (t) => {
  await withSession(t, {}, async (s) => {
    const [left] = await pair(s);
    for (const [key, width] of [
      ["l", left.frame.width + STEP],
      ["h", left.frame.width],
    ] as const) {
      await s.keys("Super_L", "Control_L", key);
      await atRest(s);
      assert.equal((await s.window(left.title)).frame.width, width, "one step");
    }
    // As long as an unhurried tap.
    await hold(s);
    await sleep(60);
    await letGo(s);
    await atRest(s);
    assert.equal((await s.window(left.title)).frame.width, left.frame.width + STEP, "one step");
  });
});

for (const [client, flags] of [
  ["", []],
  [" with a slow client", ["--slow-commit", "70"]],
] as const) {
  test(`resize hold: a held shortcut resizes steadily until let go${client}`, async (t) => {
    await withSession(t, {}, async (s) => {
      const [left] = await pair(s, [...flags]);
      // Narrow first, for room to hold.
      await hold(s, "h");
      await s.waitFor(
        () => ratio(s),
        (r) => r < 0.2,
        { what: "the left tile to narrow" },
      );
      await letGo(s, "h");
      await atRest(s);
      const start = (await s.window(left.title)).frame.width;

      await s.traceStart();
      await hold(s);
      await sleep(900);
      await letGo(s);
      const released = await ratio(s);
      await atRest(s);
      const trace = parseTrace(await s.traceStop());

      assert.equal(await ratio(s), released, "no drift after the release");
      const end = (await s.window(left.title)).frame.width;
      assert.ok(Math.abs(end - (released * SPAN - 12)) <= 2, `the window is at its tile: ${end}`);
      const seen = widths(trace, left.id);
      assert.ok(end > start + 6 * STEP, `held well past the step: ${start} to ${end}`);
      seen.forEach((w, i) => {
        assert.ok(i === 0 || w.width >= seen[i - 1].width - 2, `the edge went back: ${JSON.stringify(seen)}`);
      });
      const began = seen[1].ms;
      assert.ok(
        trace.every((e) => e.layer !== "clone" || e.opacity === 0 || Number(e.ms) < began + 500),
        "no snapshot but the step's",
      );
      // Past the step and the handover to the hold, up to the release.
      const steady = seen.filter((w) => w.width > start + STEP + 32);
      const pauses = seen.slice(2).map((w, i) => w.ms - seen[i + 1].ms);
      assert.ok(Math.max(...pauses) < (flags.length ? 350 : 80), `no pause: ${pauses.join()}`);
      const rate = (steady.at(-1)!.width - steady[0].width) / (steady.at(-1)!.ms - steady[0].ms);
      // Half the split a second; a slow client lags by its commits.
      const half = SPAN / 2000;
      assert.ok(Math.abs(rate - half) < (flags.length ? 0.3 : 0.1), `rate ${rate.toFixed(2)}px/ms`);
    });
  });
}

test("resize hold: letting go of a modifier first, or adding one, ends it", async (t) => {
  await withSession(t, {}, async (s) => {
    const [left] = await pair(s);
    for (const change of [
      (): Promise<void> => s.release("Control_L"),
      (): Promise<void> => s.release("Super_L"),
      (): Promise<void> => s.press("Shift_L"),
    ]) {
      // A modifier let go leaves Super+L to repeat, which moves the focus.
      await s.focus(left.title);
      const from = await ratio(s);
      await hold(s);
      await moving(s, from);
      await change();
      await assertStopped(s, "stopped with the key still held");
      await s.release("l", "Shift_L", "Control_L", "Super_L");
      // Back to where there is room.
      await s.focus(left.title);
      await s.keys("Super_L", "Control_L", "h");
      await s.keys("Super_L", "Control_L", "h");
      await s.keys("Super_L", "Control_L", "h");
      await s.keys("Super_L", "Control_L", "h");
      await s.keys("Super_L", "Control_L", "h");
      await s.keys("Super_L", "Control_L", "h");
      await atRest(s);
    }
  });
});

// AltGr is Mod5: with it down, the key's release no longer matches the shortcut.
test("resize hold: ends when AltGr is pressed and the key let go", async (t) => {
  await withSession(t, {}, async (s) => {
    await pair(s);
    const from = await ratio(s);
    await hold(s);
    await moving(s, from);
    await s.press("ISO_Level3_Shift");
    await s.release("l");
    await assertStopped(s, "stopped with the release lost");
    assert.ok((await ratio(s)) < 0.85, "before the limit");
    await s.release("ISO_Level3_Shift", "Control_L", "Super_L");
  });
});

test("resize hold: the other direction takes over, and only its own release ends it", async (t) => {
  await withSession(t, {}, async (s) => {
    await pair(s);
    const from = await ratio(s);
    await hold(s, "l");
    await moving(s, from);
    await s.press("h");
    const turned = await ratio(s);
    await s.release("l");
    await s.waitFor(
      () => ratio(s),
      (r) => r < turned - 0.15,
      { what: "the other direction to carry on" },
    );
    await letGo(s, "h");
    await assertStopped(s, "stopped by its release");
  });
});

type Interrupt = (s: Session, ws: WindowState[]) => Promise<unknown>;

async function tap(s: Session, key: string): Promise<void> {
  await s.press(key);
  await s.release(key);
}

// Each ends the hold with the key still down.
const INTERRUPTIONS: Array<[string, Interrupt]> = [
  ["focus moves", (s, [, right]): Promise<void> => s.focus(right.title)],
  [
    "the workspace changes",
    (s): Promise<unknown> =>
      s.eval("global.workspace_manager.get_workspace_by_index(1).activate(global.get_current_time()); 0"),
  ],
  ["focus mode starts", (s): Promise<void> => tap(s, "f")],
  ["the window is rotated", (s): Promise<void> => tap(s, "o")],
  ["a window opens", async (s): Promise<unknown> => s.spawn("1", "0", "1", "--first-index", "3")],
  ["the window closes", (s, [left]): Promise<unknown> => s.closeWindow(left.id)],
  ["the other window closes", (s, [, right]): Promise<unknown> => s.closeWindow(right.id)],
  ["the overview opens", (s): Promise<unknown> => s.eval("Main.overview.show(); 0")],
  ["the screen locks", (s): Promise<void> => s.lock()],
];

for (const [what, interrupt] of INTERRUPTIONS) {
  test(`resize hold: ends when ${what}`, async (t) => {
    await withSession(t, {}, async (s) => {
      await s.setSetting("keybinding-toggle-focus-mode", "as", ["<Super><Control>f"]);
      await s.setSetting("keybinding-toggle-orientation", "as", ["<Super><Control>o"]);
      const ws = await pair(s);
      const from = await ratio(s);
      await hold(s);
      await moving(s, from);
      await interrupt(s, ws);
      await s.waitFor(
        () => s.cost(),
        (c) => c.report?.pending === 0,
        { what: "no work armed after the hold" },
      );
      const trees = (await s.snapshot()).trees;
      await sleep(300);
      assert.deepEqual((await s.snapshot()).trees, trees, "nothing carried on");
      await letGo(s);
    });
  });
}

const move = (s: Session, title: string, workspace: number): Promise<unknown> =>
  s.eval(`global.get_window_actors().map(a => a.meta_window)
    .find(w => w.get_title() === ${JSON.stringify(title)}).change_workspace_by_index(${workspace}, false); 0`);

test("resize hold: another workspace is still laid out while a hold moves", async (t) => {
  await withSession(t, {}, async (s) => {
    const [kept, moved, ...here] = await openInTurn(s, 4);
    await move(s, kept.title, 1);
    await move(s, moved.title, 1);
    await s.focus(here[0].title);
    const [shown, other] = (await s.settled()).filter((w) => here.some((h) => h.id === w.id));
    const key = (shown.id === here[0].id) === shown.frame.x < other.frame.x ? "l" : "h";
    const from = await ratio(s);
    await hold(s, key);
    await s.waitFor(
      () => ratio(s),
      (r) => Math.abs(r - from) > 0.08,
      { what: "the held shortcut to move the split" },
    );
    await move(s, moved.title, 2);
    const after = await ratio(s);
    assert.ok(Math.abs(after - 0.5) < 0.35, "moved before the hold ran out of room");
    await s.waitFor(
      () => ratio(s),
      (r) => Math.abs(r - after) > 0.03,
      { what: "the hold to go on" },
    );
    await letGo(s, key);
    await atRest(s);
    const { frame } = await s.window(kept.title);
    assert.deepEqual([frame.width, frame.height], [1904, 1032], "alone on its workspace, it fills it");
  });
});

// The neighbors of a window that leaves or joins animate into place, as with no
// key held: a hold's own placement draws no snapshot. A window that takes the
// focus ends the hold by that alone, so the one joining must not.
for (const what of ["closes", "opens without the focus"]) {
  test(`resize hold: a window that ${what} ends it and the others animate`, async (t) => {
    await withSession(t, {}, async (s) => {
      await s.setAnimations(true);
      const [left, top, bottom] = (await openInTurn(s, 3)).sort(
        (a, b) => a.frame.x - b.frame.x || a.frame.y - b.frame.y,
      );
      await s.focus(left.title);
      await s.eval(`new imports.gi.Gio.Settings({ schema_id: "org.gnome.desktop.wm.preferences" })
        .set_string("focus-new-windows", "strict"); 0`);
      await s.settled();
      const from = await ratio(s);
      await hold(s);
      await moving(s, from);
      await s.traceStart();
      if (what === "closes") await s.closeWindow(bottom.id);
      else await s.spawn("1", "0", "1", "--first-index", "4");
      await atRest(s);
      const trace = parseTrace(await s.traceStop());
      assert.equal(await s.focusedId(), left.id, "the focus stayed");
      assert.ok(
        trace.some((e) => e.id === top.id && e.layer === "clone" && e.opacity !== 0),
        "the neighbor's new size is crossfaded",
      );
      await letGo(s);
    });
  });
}

test("resize hold: ends when the extension is turned off", async (t) => {
  await withSession(t, {}, async (s) => {
    const [left] = await pair(s);
    const from = await ratio(s);
    await hold(s);
    await moving(s, from);
    await s.eval(`Main.extensionManager.disableExtension("${UUID}"); 0`);
    const frame = async (): Promise<unknown> => (await s.settled(), (await s.window(left.title)).frame);
    const stopped = await frame();
    await sleep(300);
    assert.deepEqual(await frame(), stopped, "nothing carried on");
    await letGo(s);
  });
});

test("resize hold: stops at a minimum size with one shake, and there holds no more", async (t) => {
  await withSession(t, {}, async (s) => {
    const [, right] = await pair(s, [], ["--min-width", "800"]);
    const shakes = (mark: number): number =>
      s.logSince(mark).filter((l) => /shake test-window/.test(l)).length;
    for (const why of ["the hold reaches the minimum", "a press at the minimum"]) {
      const mark = s.logMark();
      await hold(s);
      await s.waitForLog(/shake test-window/, mark);
      await assertStopped(s, why);
      const width = (await s.window(right.title)).frame.width;
      assert.ok(width >= 800 && width <= 804, `${why}: ${width}`);
      await sleep(300);
      assert.equal(shakes(mark), 1, why);
      await letGo(s);
    }
  });
});

for (const animations of [true, false]) {
  const what = animations ? "a rebound shortcut and no key repeat" : "animations off";
  test(`resize hold: works with ${what}`, async (t) => {
    await withSession(t, {}, async (s) => {
      if (animations) {
        await s.setSetting("keybinding-resize-right", "as", ["<Alt>r"]);
        await s.eval(`new imports.gi.Gio.Settings({ schema_id: "org.gnome.desktop.peripherals.keyboard" })
          .set_boolean("repeat", false); 0`);
      } else {
        await s.setAnimations(false);
      }
      await pair(s);
      const from = await ratio(s);
      const [down, up] = animations
        ? [
            ["Alt_L", "r"],
            ["r", "Alt_L"],
          ]
        : [
            ["Super_L", "Control_L", "l"],
            ["l", "Control_L", "Super_L"],
          ];
      await s.press(...down);
      await moving(s, from);
      await s.release(...up);
      await assertStopped(s, "stopped by the release");
      assert.ok((await ratio(s)) < 0.89, "before the limit");
    });
  });
}

for (const [client, flags] of [
  ["", []],
  [" with a slow client", ["--slow-commit", "70"]],
] as const) {
  test(`resize hold: a stack's bar and the focus border follow the resized tile${client}`, async (t) => {
    await withSession(t, {}, async (s) => {
      await s.setAnimations(true);
      // One on the left, two one above the other on the right: stacked, those
      // two leave a side by side pair.
      const ws = (await openInTurn(s, 3, [...flags])).sort(
        (a, b) => b.frame.x - a.frame.x || a.frame.y - b.frame.y,
      );
      await s.focus(ws[0].title);
      await s.keys("Super_L", "Shift_L", "Alt_L", "j");
      await s.settled();
      const from = await ratio(s);
      await s.settled();
      await s.eval(PROBE);
      // Wider, for a tile on the right of the split: the split moves left.
      await hold(s);
      await s.waitFor(
        () => ratio(s),
        (r) => r < from - 0.08,
        { what: "the held shortcut to widen the stack" },
      );
      await sleep(500);
      await letGo(s);
      await atRest(s);
      const { rest, paints } = await s.eval<{ rest: Sample; paints: Sample[] }>(STOP);
      assert.ok(rest.shown && paints.length > 20, `sampled ${paints.length} paints`);
      const off = paints.flatMap((p, paint) => {
        const fits =
          p.shown &&
          (["dx", "dy", "dw", "height"] as const).every((k) => Math.abs(p[k] - rest[k]) <= 2) &&
          (["bars", "tabs", "opacity"] as const).every((k) => p[k] === rest[k]);
        return fits ? [] : [{ paint, ...p }];
      });
      assert.ok(
        off.length === 0,
        `the bar stays on its window: ${off.length} of ${paints.length} paints off ${JSON.stringify(rest)}: ` +
          JSON.stringify(off.slice(0, 6)),
      );
      assert.deepEqual(await checkInvariants(s), []);
      const { frame } = await s.window(ws[0].title);
      // The ring is 3px outside the frame at the sandbox's scale.
      assert.deepEqual((await s.snapshot()).focusBorder?.rect, {
        x: frame.x - 3,
        y: frame.y - 3,
        width: frame.width + 6,
        height: frame.height + 6,
      });
      const bar = await s.eval<{ x: number; width: number }>(
        `const bar = global.window_group.get_children().find(a => a.name === "parquet-stack-strip")
        .get_children().find(a => a.name === "parquet-stack-bar");
      ({ x: Math.round(bar.get_transformed_position()[0]), width: Math.round(bar.width) })`,
      );
      assert.deepEqual(bar, { x: frame.x, width: frame.width }, "the bar spans the tile");
    });
  });
}
