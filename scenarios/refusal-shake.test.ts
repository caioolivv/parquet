// SPDX-License-Identifier: GPL-3.0-or-later

// #205: a change the layout has no room for shakes the window's actor
// briefly, leaving the model and frame alone. Samples are taken per paint, so
// that a restarted shake or an offset left behind cannot hide. Without the
// shake, every test here that expects one fails.

import assert from "node:assert/strict";
import { test } from "node:test";

import { assertCommittedInTime, shapeOf, short, treeOn } from "./lib/assert.js";
import {
  actorOf,
  assertStill,
  atRest,
  interrupt,
  openTallBesideTwo,
  probe,
  shakesSince,
  STACK_LEFT,
  stopProbe,
  UNSTACK,
} from "./lib/refusal-shake.js";
import { withSession } from "./lib/session.js";
import { openInTurn, putOnRight } from "./lib/steps.js";

test("refusal shake: a command with nothing to do stays still", async (t) => {
  await withSession(t, {}, async (s) => {
    const [first] = await openInTurn(s, 1);
    const mark = s.logMark();
    await probe(s, first.id);
    const paintAfter = async (chord: string[]): Promise<void> => {
      const before = await s.eval<number>("shakeSamples.length");
      await s.keys(...chord);
      // A successful no-op need not invalidate the stage on its own.
      await s.eval("global.stage.queue_redraw(); 0");
      await s.waitFor(
        () => s.eval<number>("shakeSamples.length"),
        (n) => n > before,
        { what: "paint after the command" },
      );
      await atRest(s);
    };
    for (const chord of [
      ["Super_L", "Alt_L", "h"],
      ["Super_L", "Control_L", "l"],
      ["Super_L", "Control_L", "j"],
      STACK_LEFT,
    ]) {
      await paintAfter(chord);
    }
    const lone = await stopProbe(s);
    assert.ok(lone.length > 0, "lone window painted");
    assertStill(lone, "a lone tile has no neighbour and no split");

    s.spawn("1", "0", "1", "--first-index", "2");
    const windows = await s.waitForWindows(2);
    const [left] = await putOnRight(s, windows.find((w) => w.id !== first.id)!.title);
    await s.focus(left.title);
    await atRest(s);
    await probe(s, left.id);
    // Side by side: there is no split a vertical resize could move.
    await paintAfter(["Super_L", "Control_L", "j"]);
    const side = await stopProbe(s);
    assert.ok(side.length > 0, "window painted beside neighbor");
    assertStill(side, "no split along that axis");
    assert.equal(shakesSince(s, mark).length, 0);
  });
});

test("refusal shake: a slow client's refused drop shakes once after it is back", async (t) => {
  await withSession(t, {}, async (s) => {
    const [top, bottom] = (await openInTurn(s, 2, ["--min-width", "1200", "--slow-commit", "70"])).sort(
      (a, b) => a.frame.y - b.frame.y,
    );
    await atRest(s);
    const trees = (await s.snapshot()).trees;
    const from: [number, number] = [
      bottom.frame.x + Math.floor(bottom.frame.width / 2),
      bottom.frame.y + Math.floor(bottom.frame.height / 2),
    ];
    const to: [number, number] = [
      top.frame.x + Math.floor(top.frame.width * 0.9),
      top.frame.y + Math.floor(top.frame.height / 2),
    ];
    const mark = s.logMark();
    await s.drag(bottom.id, from, to);
    await s.waitForLog(/refused drop/, mark);
    await s.waitForLog(/shake test-window/, mark);
    await atRest(s);
    const logs = s.logSince(mark);
    assertCommittedInTime(logs);
    const end = logs.findIndex((l) => /drag end: .* -> split-insert/.test(l));
    const shakes = shakesSince(s, mark);
    assert.equal(shakes.length, 1);
    assert.ok(end >= 0 && logs.indexOf(shakes[0]) > end, "the shake follows the drop");
    assert.ok(shakes[0].includes(bottom.title), "only the dragged window shakes");
    assert.deepEqual((await s.snapshot()).trees, trees);
    const back = await s.window(bottom.title);
    assert.deepEqual(back.frame, bottom.frame);
    assert.equal(back.actor?.translationX, 0);
  });
});

test("refusal shake: a grab ends it", async (t) => {
  await withSession(t, {}, async (s) => {
    const [w1] = await openTallBesideTwo(s);
    await s.focus(w1.title);
    await atRest(s);
    const { frame } = await s.window(w1.title);
    const [x, y] = [frame.x + 200, frame.y + 12];
    // A press to grab with, before the shake that the grab interrupts.
    await s.pointTo(x, y);
    await s.eval(`const C = imports.gi.Clutter;
      global._testPtr.notify_button(imports.gi.GLib.get_monotonic_time(), C.BUTTON_PRIMARY, C.ButtonState.PRESSED);
      0`);
    const offsets = await interrupt(
      s,
      w1.id,
      ["Super_L", "Shift_L", "l"],
      `const C = imports.gi.Clutter, Meta = imports.gi.Meta;
      const sprite = global.stage.get_context().get_backend().get_pointer_sprite(global.stage);
      globalThis.shakeGrabbed = actor.meta_window.begin_grab_op(Meta.GrabOp.MOVING, sprite,
        global.get_current_time(), new imports.gi.Graphene.Point({ x: ${x}, y: ${y} }))`,
    );
    assert.equal(await s.eval("shakeGrabbed"), true, "the grab started");
    assert.equal(offsets.after, 0, "a grab ends the shake at once");
    await s.eval(`const C = imports.gi.Clutter;
      global._testPtr.notify_button(imports.gi.GLib.get_monotonic_time(), C.BUTTON_PRIMARY, C.ButtonState.RELEASED);
      0`);
    await atRest(s);
  });
});

test("refusal shake: a refused drop from a monitor with tiling off shakes where it stays", async (t) => {
  await withSession(t, { monitors: 2 }, async (s) => {
    const [first, second] = await openInTurn(s, 2, ["--min-width", "1200"]);
    const home = first.monitor;
    await s.focus(second.title);
    await s.keys("Super_L", "Alt_L", "l");
    await s.waitFor(
      () => s.settled(),
      (ws) => ws.find((w) => w.id === second.id)!.monitor !== home,
      { what: "the second window to cross over" },
    );
    await s.keys("Shift_L", "Super_L", "t");
    await s.waitFor(
      () => s.snapshot(),
      (snap) => snap.noTiling?.length === 1,
      { what: "tiling off on the second monitor" },
    );
    await atRest(s);

    const dragged = await s.window(second.title);
    const { frame } = await s.window(first.title);
    const mark = s.logMark();
    await s.drag(
      dragged.id,
      [dragged.frame.x + Math.floor(dragged.frame.width / 2), dragged.frame.y + 10],
      [frame.x + Math.floor(frame.width * 0.95), frame.y + Math.floor(frame.height / 2)],
      { ctrl: true },
    );
    await s.waitForLog(/refused drop/, mark);
    await s.waitForLog(/shake test-window/, mark);
    await atRest(s);
    assert.equal(shakesSince(s, mark).length, 1);
    assert.ok(shakesSince(s, mark)[0].includes(second.title));
    const left = await s.window(second.title);
    assert.equal(left.actor?.translationX, 0);
    assert.ok(!(await s.snapshot()).tiles.some((x) => x.id === second.id), "left floating");
  });
});

test("refusal shake: cycling the stack ends it", async (t) => {
  await withSession(t, {}, async (s) => {
    const [, w2] = (await openInTurn(s, 2, ["--min-width", "1200"])).sort((a, b) =>
      a.title.localeCompare(b.title),
    );
    await s.focus(w2.title);
    await s.keys("Super_L", "Shift_L", "Alt_L", "k");
    await s.waitFor(
      async () => shapeOf(treeOn(await s.snapshot(), 0), short),
      (v) => v === "S(w1, *w2)",
    );
    await atRest(s);
    // The offset as the window is hidden, and at the first paint after.
    await s.eval(`(() => {
      const actor = ${actorOf(w2.id)};
      globalThis.shakeHidden = null;
      const id = actor.connect("notify::visible", () => {
        if (actor.visible) return;
        actor.disconnect(id);
        const before = actor.translation_x;
        const paint = global.stage.connect("after-paint", () => {
          global.stage.disconnect(paint);
          shakeHidden = { shaking: before !== 0, after: actor.translation_x };
        });
      });
      return 0;
    })()`);
    await s.keySequence([UNSTACK, ["Super_L", "bracketright"]], 85);
    await atRest(s);
    assert.deepEqual(await s.eval("shakeHidden"), { shaking: true, after: 0 });
  });
});
