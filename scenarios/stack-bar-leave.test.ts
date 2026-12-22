// SPDX-License-Identifier: GPL-3.0-or-later

// A stack keeps its bar when the window it shows leaves for another tile
// (#213): bars follow a stack to a new tile, not the window that left it.

import assert from "node:assert/strict";
import { test } from "node:test";

import { withSession } from "./lib/session.js";
import { openInTurn } from "./lib/steps.js";

test("stack bar: stays with its stack when the shown window leaves it", async (t) => {
  await withSession(t, {}, async (s) => {
    const [w1, w2, w3, w4] = (await openInTurn(s, 4)).sort((a, b) => a.title.localeCompare(b.title));
    const tabs = (count: number): Promise<unknown> =>
      s.waitFor(
        () => s.stackThumbnails(),
        (found) => found.length === count,
        { what: `${count} stack tabs` },
      );
    await s.focus(w4.title);
    await s.keys("Super_L", "Shift_L", "Alt_L", "h");
    await tabs(2);
    await s.settled();
    await s.focus(w2.title);
    await s.keys("Super_L", "Shift_L", "Alt_L", "j");
    await tabs(3);
    await s.settled();
    // The holder of the bar with w3's tab.
    const holder = `global.window_group.get_children().find(c => c.name === "parquet-stack-strip" &&
      c.get_children().some(t => t.name === "parquet-stack:${w3.id}"))`;
    await s.eval(`globalThis.__parquetBar = ${holder}; 0`);

    // Ctrl-drop w2, the shown one, onto the lone w1: two stacks now.
    const frames = await s.settled();
    const shown = frames.find((w) => w.id === w2.id)!.frame;
    const lone = frames.find((w) => w.id === w1.id)!.frame;
    await s.drag(
      w2.id,
      [shown.x + Math.round(shown.width / 2), shown.y + 12],
      [lone.x + Math.round(lone.width / 2), lone.y + Math.round(lone.height / 2)],
      { ctrl: true },
    );
    await tabs(4);
    await s.settled();
    const stacked = (await s.stackThumbnails()).map((tab) => tab.id).sort();
    assert.deepEqual(stacked, [w1.id, w2.id, w3.id, w4.id].sort(), "two stacks of two");
    assert.ok(await s.eval<boolean>(`(${holder}) === __parquetBar`), "the remaining stack keeps its bar");
  });
});
