// SPDX-License-Identifier: GPL-3.0-or-later

// #251: dropping a tiled window with Alt held floats it where it was dropped,
// at the size it has. No tile preview shows while Alt is held, and Alt wins
// over Ctrl. It does nothing when Alt is the window-action key, or over a
// monitor with tiling off. The scenarios of those last two cases pass without
// the feature too: they keep it from reaching them.

import assert from "node:assert/strict";
import { test } from "node:test";

import { rect } from "./lib/assert.js";
import { checkInvariants } from "./lib/invariants.js";
import { setMutterSetting } from "./lib/mutter-settings.js";
import { type Rect, type Session, type WindowState, withSession } from "./lib/session.js";
import { openInTurn } from "./lib/steps.js";

const toggleOff = (s: Session): Promise<void> => s.keys("Shift_L", "Super_L", "t");
const toggleFocus = (s: Session): Promise<void> => s.keys("Shift_L", "Super_L", "f");

const meta = (id: number): string =>
  `global.get_window_actors().map(a => a.meta_window).find(w => w.get_id() === ${id})`;

const grip = (f: Rect): [number, number] => [f.x + Math.round(f.width / 2), f.y + 12];
const middle = (f: Rect): [number, number] => [f.x + Math.round(f.width / 2), f.y + Math.round(f.height / 2)];
const moved = (f: Rect, from: [number, number], to: [number, number]): Rect => ({
  ...f,
  x: f.x + to[0] - from[0],
  y: f.y + to[1] - from[1],
});

const byX = (ws: WindowState[]): WindowState[] => [...ws].sort((a, b) => a.frame.x - b.frame.x);

async function windowById(s: Session, id: number): Promise<WindowState> {
  const w = (await s.settled()).find((x) => x.id === id);
  assert.ok(w, `window ${id}`);
  return w;
}

async function waitFloating(s: Session, id: number, floating = true): Promise<void> {
  await s.waitFor(
    () => s.snapshot(),
    (sn) => sn.floating.some((f) => f.id === id) === floating,
    { what: `window ${id} ${floating ? "floating" : "tiled"}` },
  );
}

// Every size the window reports from now on: a float takes no new one.
async function watchSizes(s: Session, id: number): Promise<() => Promise<string[]>> {
  await s.eval(`const w = ${meta(id)}; globalThis.__sizes = [];
    w.connect("size-changed", () => { const r = w.get_frame_rect();
      globalThis.__sizes.push(r.width + "x" + r.height); }); 0`);
  return () => s.eval<string[]>("[...new Set(globalThis.__sizes)]");
}

const previewShown = (s: Session): Promise<boolean> =>
  s.eval<boolean>(`Main.uiGroup.get_children()
    .some(c => c.name === "parquet-drag-preview" && c.visible)`);

for (const { client, flags, scale } of [
  { client: "a client", flags: [], scale: 1 },
  { client: "a slow client", flags: ["--slow-commit", "200"], scale: 1 },
  { client: "a client at 125% scale", flags: [], scale: 1.25 },
]) {
  test(`alt drop: ${client}'s tiled window floats where it was dropped, at its tile's size`, async (t) => {
    await withSession(t, {}, async (s) => {
      if (scale !== 1) {
        await s.applyMonitors([{ x: 0, y: 0, scale, primary: true, connector: "Meta-0" }]);
        await s.waitFor(
          () => s.monitors(),
          ([m]) => m.geometry.width === Math.round(1920 / scale),
          { what: `the monitor at ${scale}` },
        );
      }
      const [left, right] = byX(await openInTurn(s, 2, flags));
      const [{ workArea }] = await s.monitors();
      const from = grip(right.frame);
      const to: [number, number] = [from[0] - 700, from[1] + 60];
      await s.focus(right.title);
      const sizes = await watchSizes(s, right.id);
      await s.drag(right.id, from, to, { alt: true });
      await waitFloating(s, right.id);

      const floated = await windowById(s, right.id);
      assert.equal(rect(floated.frame), rect(moved(right.frame, from, to)), "where it was dropped");
      assert.deepEqual(
        (await sizes()).filter((x) => x !== `${right.frame.width}x${right.frame.height}`),
        [],
        "never resized",
      );
      assert.equal((await windowById(s, left.id)).frame.width, workArea.width - 16, "the neighbor fills");
      assert.deepEqual(await checkInvariants(s), []);

      // The shortcut tiles it again from where it is, left of the neighbor's
      // middle, not where it came from.
      await s.focus(right.title);
      await s.keys("Super_L", "BackSpace");
      await waitFloating(s, right.id, false);
      const back = byX(await s.settled());
      assert.equal(back[0].id, right.id, "tiled where it was, on the left");
    });
  });
}

test("alt drop: the preview goes while Alt is held and returns when it is let go", async (t) => {
  await withSession(t, {}, async (s) => {
    const [left, right] = byX(await openInTurn(s, 2));
    const from = grip(right.frame);
    const over = middle(left.frame);
    // Over the neighbor after a few steps, and held there.
    const path = Array.from({ length: 80 }, (_, i): [number, number] => [over[0] + (i % 2), over[1]]);
    await s.focus(right.title);
    const dragged = s.drag(right.id, from, over, { path, stepMs: 100 });
    const preview = (shown: boolean): Promise<boolean> =>
      s.waitFor(
        () => previewShown(s),
        (v) => v === shown,
        { what: `the preview ${shown ? "shown" : "hidden"}`, timeoutMs: 3000 },
      );
    await preview(true);
    await s.press("Alt_L");
    await preview(false);
    await s.release("Alt_L");
    await preview(true);
    await s.press("Alt_L");
    await preview(false);
    await dragged;
    await s.release("Alt_L");
    await waitFloating(s, right.id);
    assert.deepEqual(await checkInvariants(s), []);
  });
});

test("alt drop: with Ctrl held too, the window floats and nothing stacks", async (t) => {
  await withSession(t, {}, async (s) => {
    const [left, right] = byX(await openInTurn(s, 2));
    await s.focus(right.title);
    await s.drag(right.id, grip(right.frame), middle(left.frame), { alt: true, ctrl: true });
    await waitFloating(s, right.id);
    assert.deepEqual(await s.stackThumbnails(), [], "no stack");
    assert.deepEqual(await checkInvariants(s), []);
  });
});

test("alt drop: with Alt as the window-action key, its drag drops as any other", async (t) => {
  await withSession(t, {}, async (s) => {
    await s.eval(`new imports.gi.Gio.Settings({ schema_id: "org.gnome.desktop.wm.preferences" })
      .set_string("mouse-button-modifier", "<Alt>"); 0`);
    const [left, right] = byX(await openInTurn(s, 2));
    const mark = s.logMark();
    await s.focus(right.title);
    // Mutter's own drag: Alt and the button, anywhere on the window.
    const from = middle(right.frame);
    const to = middle(left.frame);
    await s.pointTo(...from);
    await s.press("Alt_L");
    await s.eval(`const C = imports.gi.Clutter, G = imports.gi.GLib;
      global._testPtr.notify_button(G.get_monotonic_time(), C.BUTTON_PRIMARY, C.ButtonState.PRESSED); 0`);
    await s.waitForLog(/drag begin: /, mark);
    for (let i = 1; i <= 8; i++) {
      await s.pointTo(from[0] + ((to[0] - from[0]) * i) / 8, from[1] + ((to[1] - from[1]) * i) / 8);
    }
    // Released only once a tick has seen the pointer over the neighbor.
    await s.waitFor(
      () =>
        s.eval<boolean>(`Main.uiGroup.get_children().some(c => c.name === "parquet-drag-preview" &&
          c.visible && c.x === ${left.frame.x} && c.width === ${left.frame.width})`),
      (over) => over,
      { what: "the preview over the neighbor" },
    );
    await s.eval(`const C = imports.gi.Clutter, G = imports.gi.GLib;
      global._testPtr.notify_button(G.get_monotonic_time(), C.BUTTON_PRIMARY, C.ButtonState.RELEASED); 0`);
    await s.waitForLog(/drag end: .* -> swap/, mark);
    await s.release("Alt_L");
    assert.equal((await s.snapshot()).floating.length, 0);
    assert.equal(byX(await s.settled())[0].id, right.id, "swapped");
  });
});

test("alt drop: a stack's shown window leaves the stack and floats", async (t) => {
  await withSession(t, {}, async (s) => {
    const [left, right] = byX(await openInTurn(s, 2));
    const mark = s.logMark();
    await s.focus(right.title);
    await s.drag(right.id, grip(right.frame), middle(left.frame), { ctrl: true });
    await s.waitForLog(/drag end: .* -> stack/, mark);
    const shown = await windowById(s, right.id);
    const from = grip(shown.frame);
    const to: [number, number] = [from[0] + 200, from[1] + 80];
    await s.drag(right.id, from, to, { alt: true });
    await waitFloating(s, right.id);
    const floated = await windowById(s, right.id);
    assert.equal(rect(floated.frame), rect(moved(shown.frame, from, to)));
    const other = await windowById(s, left.id);
    assert.ok(other.actor?.visible, "the window left behind is shown");
    assert.deepEqual(await s.stackThumbnails(), [], "no strip for one window");
    assert.deepEqual(await checkInvariants(s), []);
  });
});

test("alt drop: focus mode's centered window floats where it was dropped", async (t) => {
  await withSession(t, {}, async (s) => {
    const ws = await openInTurn(s, 3);
    const target = ws[2];
    await s.focus(target.title);
    await toggleFocus(s);
    await s.waitFor(
      () => s.snapshot(),
      (sn) => (sn.focusMode?.length ?? 0) === 1,
      { what: "focus mode" },
    );
    const centered = await windowById(s, target.id);
    const from = grip(centered.frame);
    const to: [number, number] = [from[0] - 250, from[1] + 120];
    const sizes = await watchSizes(s, target.id);
    await s.drag(target.id, from, to, { alt: true });
    await waitFloating(s, target.id);
    const floated = await windowById(s, target.id);
    assert.equal(rect(floated.frame), rect(moved(centered.frame, from, to)), "where it was dropped");
    assert.deepEqual(
      (await sizes()).filter((x) => x !== `${centered.frame.width}x${centered.frame.height}`),
      [],
      "never resized",
    );
    assert.equal(await s.focusedId(), target.id);
    assert.deepEqual(await checkInvariants(s), []);
  });
});

test("alt drop: onto another monitor, the window floats there", async (t) => {
  await withSession(t, { monitors: 2 }, async (s) => {
    const [left, right] = byX(await openInTurn(s, 2));
    const monitors = await s.monitors();
    const other = monitors[1 - right.monitor].geometry;
    const from = grip(right.frame);
    const to: [number, number] = [other.x + 700, other.y + 200];
    await s.focus(right.title);
    await s.drag(right.id, from, to, { alt: true });
    await waitFloating(s, right.id);
    const floated = await windowById(s, right.id);
    assert.notEqual(floated.monitor, left.monitor);
    assert.equal(rect(floated.frame), rect(moved(right.frame, from, to)));
    assert.deepEqual(await checkInvariants(s), []);
  });
});

test("alt drop: onto a monitor with tiling off, the window stays there untiled, not floated", async (t) => {
  await withSession(t, { monitors: 2 }, async (s) => {
    const [, right] = byX(await openInTurn(s, 2));
    const monitors = await s.monitors();
    await s.focus(right.title);
    await s.keys("Super_L", "Alt_L", "l");
    await s.waitFor(
      () => s.settled(),
      (ws) => ws.find((w) => w.id === right.id)!.monitor !== right.monitor,
      { what: "moved to the other monitor" },
    );
    await toggleOff(s);
    await s.waitFor(
      () => s.snapshot(),
      (sn) => (sn.noTiling?.length ?? 0) === 1,
      { what: "tiling off there" },
    );
    const [remaining] = (await s.settled()).filter((w) => w.id !== right.id);
    const away = monitors[1 - remaining.monitor].geometry;
    await s.focus(remaining.title);
    await s.drag(remaining.id, grip(remaining.frame), [away.x + 700, away.y + 200], { alt: true });
    await s.waitFor(
      () => s.settled(),
      (ws) => ws.find((w) => w.id === remaining.id)!.monitor !== remaining.monitor,
      { what: "dropped on the other monitor" },
    );
    assert.equal((await s.snapshot()).floating.length, 0);
    assert.deepEqual(await checkInvariants(s), []);
  });
});

test("alt drop: a maximized window floats where it was dropped, at the size the drag gave it", async (t) => {
  await withSession(t, {}, async (s) => {
    const [left, right] = byX(await openInTurn(s, 2));
    await s.focus(right.title);
    await s.eval(`${meta(right.id)}.maximize(); 0`);
    const maximized = await s.waitFor(
      () => windowById(s, right.id),
      (w) => w.maximized,
      { what: "maximized" },
    );
    const from = grip(maximized.frame);
    const to: [number, number] = [from[0] - 100, from[1] + 200];
    await s.drag(right.id, from, to, { alt: true, steps: 20 });
    await waitFloating(s, right.id);
    const floated = await windowById(s, right.id);
    assert.equal(floated.maximized, false);
    // The size Mutter un-maximizes it to under the drag: its tile's.
    assert.equal(
      `${floated.frame.width}x${floated.frame.height}`,
      `${right.frame.width}x${right.frame.height}`,
    );
    const [{ workArea }] = await s.monitors();
    assert.equal((await windowById(s, left.id)).frame.width, workArea.width - 16);
    assert.deepEqual(await checkInvariants(s), []);
  });
});

for (const mode of ["tiling", "focus mode"]) {
  test(`alt drop: a window closed mid-drag in ${mode} leaves nothing behind`, async (t) => {
    await withSession(t, {}, async (s) => {
      const [left, right] = byX(await openInTurn(s, 2));
      await s.focus(right.title);
      if (mode === "focus mode") {
        await toggleFocus(s);
        await s.waitFor(
          () => s.snapshot(),
          (sn) => (sn.focusMode?.length ?? 0) === 1,
          { what: "focus mode" },
        );
      }
      const dragged = await windowById(s, right.id);
      const from = grip(dragged.frame);
      const over = middle(left.frame);
      const path = Array.from({ length: 30 }, (_, i): [number, number] => [over[0] + (i % 2), over[1]]);
      const mark = s.logMark();
      const drag = s.drag(right.id, from, over, { alt: true, path, stepMs: 100 });
      await s.waitForLog(/drag engaged: /, mark);
      await s.closeWindow(right.id);
      assert.equal(await previewShown(s), false, "no preview once the window is gone");
      await drag;
      const snapshot = await s.snapshot();
      assert.deepEqual(snapshot.floating, [], "nothing dead is kept floating");
      assert.equal(await previewShown(s), false);
      assert.deepEqual(await checkInvariants(s), []);
    });
  });
}

for (const { way, dx, dy } of [
  // Over its own tile, so without Alt too the drop changes nothing.
  { way: "sideways", dx: 200, dy: 0 },
  { way: "a little down", dx: 0, dy: 30 },
]) {
  test(`alt drop: a maximized window dragged ${way} stays maximized and in the layout`, async (t) => {
    await withSession(t, {}, async (s) => {
      const [left, right] = byX(await openInTurn(s, 2));
      await s.focus(right.title);
      await s.eval(`${meta(right.id)}.maximize(); 0`);
      const maximized = await s.waitFor(
        () => windowById(s, right.id),
        (w) => w.maximized,
        { what: "maximized" },
      );
      const from = grip(maximized.frame);
      const mark = s.logMark();
      await s.drag(right.id, from, [from[0] + dx, from[1] + dy], { alt: true });
      await s.waitForLog(/drag end: /, mark);
      const after = await windowById(s, right.id);
      assert.equal(after.maximized, true);
      assert.deepEqual((await s.snapshot()).floating, []);
      assert.equal(rect((await windowById(s, left.id)).frame), rect(left.frame), "the neighbor stays");
      assert.deepEqual(await checkInvariants(s), []);
    });
  });
}

test("alt drop: a drop at the top edge, where edge tiling maximizes, floats nothing", async (t) => {
  await withSession(t, {}, async (s) => {
    // Parquet turns it off; a user can turn it back on.
    await setMutterSetting(s, "edge-tiling", true);
    const [, right] = byX(await openInTurn(s, 2));
    await s.focus(right.title);
    const from = grip(right.frame);
    const mark = s.logMark();
    await s.drag(right.id, from, [from[0], 0], { alt: true, steps: 20 });
    await s.waitForLog(/drag end: /, mark);
    const after = await windowById(s, right.id);
    assert.equal(after.maximized, true);
    assert.deepEqual((await s.snapshot()).floating, []);
    assert.deepEqual(await checkInvariants(s), []);
  });
});
