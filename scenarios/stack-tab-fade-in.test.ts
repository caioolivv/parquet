// SPDX-License-Identifier: GPL-3.0-or-later

// #202: a tab fades in when it joins a stack's bar. A relayout in that
// window glides every tab to its slot, which used to drop the fade too and
// leave the new tab at opacity 0 for good: a bar with a tab missing, or
// wiped when the stack was moved while its tabs were new.

import { test } from "node:test";

import { withSession } from "./lib/session.js";
import { openInTurn } from "./lib/steps.js";

test("stack bar: a tab still fading in when the stack relays out is drawn in the end", async (t) => {
  await withSession(t, {}, async (s) => {
    const ws = (await openInTurn(s, 3)).sort((a, b) => a.title.localeCompare(b.title));
    await s.settled();
    await s.focus(ws[1].title);
    await s.keys("Super_L", "Shift_L", "Alt_L", "h");
    await s.settled();
    // The third window joins, and a resize relays the stack out at once.
    await s.focus(ws[2].title);
    await s.keys("Super_L", "Shift_L", "Alt_L", "h");
    await s.keys("Super_L", "Control_L", "l");
    await s.settled();
    await s.waitFor(
      () =>
        s.eval<number[]>(`global.window_group.get_children()
          .filter(c => c.name === "parquet-stack-strip")
          .flatMap(h => h.get_children().filter(c => (c.name ?? "").startsWith("parquet-stack:")).map(c => c.opacity))`),
      (opacities) => opacities.length === 3 && opacities.every((o) => o > 0),
      { what: "all three tabs drawn" },
    );
  });
});
