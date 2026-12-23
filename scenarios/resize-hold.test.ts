// SPDX-License-Identifier: GPL-3.0-or-later

// #116: a tap of a resize shortcut takes one step; held, it goes on smoothly
// until the key or a modifier is let go, the room runs out or the window can
// no longer be resized. Without the hold, the held scenarios see steps behind
// the key-repeat delay, and nothing stops the resize but the release.

import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";

import { atRest, hold, letGo, moving, pair, ratio } from "./lib/resize-hold.js";
import { type Session, UUID, withSession } from "./lib/session.js";
import { openInTurn } from "./lib/steps.js";
import { parseTrace } from "./lib/trace.js";

// Nothing moves any more and nothing is armed, whether or not the key is up.
async function assertStopped(s: Session, why: string): Promise<void> {
  await atRest(s);
  const before = (await s.snapshot()).trees;
  await sleep(300);
  assert.deepEqual((await s.snapshot()).trees, before, why);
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
      assert.ok((await ratio(s)) < 0.85, "before the limit");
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
    assert.ok((await ratio(s)) < 0.85, "hold still has room before disabling");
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
