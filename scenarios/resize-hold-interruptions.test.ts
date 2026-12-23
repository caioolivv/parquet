// SPDX-License-Identifier: GPL-3.0-or-later

// #116: a tap of a resize shortcut takes one step; held, it goes on smoothly
// until the key or a modifier is let go, the room runs out or the window can
// no longer be resized. Without the hold, the held scenarios see steps behind
// the key-repeat delay, and nothing stops the resize but the release.

import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";

import { hold, letGo, moving, pair, ratio } from "./lib/resize-hold.js";
import { type Session, type WindowState, withSession } from "./lib/session.js";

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
      const mark = s.logMark();
      await hold(s);
      await moving(s, from);
      assert.ok((await ratio(s)) < 0.85, "hold still has room before interruption");
      await interrupt(s, ws);
      const stopped = await s.waitForLog(/hold .* ended at /, mark);
      assert.ok(Number(/ended at ([\d.]+)/.exec(stopped)?.[1]) < 0.85, "hold ended before the limit");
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
