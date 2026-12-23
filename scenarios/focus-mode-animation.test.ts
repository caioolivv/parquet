// SPDX-License-Identifier: GPL-3.0-or-later

// A promotion grows from its thumbnail even when its window retained another
// frame (#104). Workspace slides preserve a fading thumbnail’s opacity.

import assert from "node:assert/strict";
import { test } from "node:test";

import { rect } from "./lib/assert.js";
import { landed, SPEEDS } from "./lib/focus-mode-animation.js";
import { center, toggle, waitForCentered, waitForMode } from "./lib/focus.js";
import { withSession } from "./lib/session.js";
import { openInTurn } from "./lib/steps.js";
import { parseTrace, type TraceEntry } from "./lib/trace.js";

// A window never centered is resized as it is promoted, from a frame away
// from both its thumbnail and where it goes: the crossfade must wait for the
// size, not start on the frame it had.
for (const { client, flags } of SPEEDS) {
  test(`focus mode: ${client} promoted from its own frame grows out of its thumbnail`, async (t) => {
    await withSession(t, {}, async (s) => {
      const ws = await openInTurn(s, 3, flags);
      await s.focus(ws[0].title);
      await toggle(s);
      await waitForMode(s, true);
      await s.settled();
      await landed(s);

      for (const { id } of ws.slice(1)) {
        const thumb = (await s.thumbnails()).find((th) => th.id === id)!.rect;
        await s.traceStart();
        await s.click(...center(thumb));
        await waitForCentered(s, id);
        await s.settled();
        const trace = parseTrace(await s.traceStop()).filter((e) => e.id === id);
        await landed(s);

        // A line is written when a layer changes: carry each layer's last.
        let actor: TraceEntry | undefined;
        let snapshot: TraceEntry | undefined;
        let first: TraceEntry | undefined;
        let crossfade = false;
        for (const [i, e] of trace.entries()) {
          if (e.layer === "actor") actor = e;
          if (e.layer === "clone") snapshot = e;
          if (trace[i + 1]?.paint === e.paint || !actor || actor.opacity === 0) continue;
          first ??= actor;
          if (!snapshot || snapshot.opacity === 0) continue;
          crossfade = true;
          const [a, c] = [actor.at!, snapshot.drawn];
          const apart = Math.max(
            Math.abs(a.x - c.x),
            Math.abs(a.y - c.y),
            Math.abs(a.width - c.width),
            Math.abs(a.height - c.height),
          );
          assert.ok(apart <= 6, `paint ${e.paint}: window at ${rect(a)}, its snapshot at ${rect(c)}`);
        }
        assert.ok(first, "the window is drawn");
        assert.ok(crossfade, "the window and snapshot were painted together");
        const [x, y] = center(first.at!);
        const [tx, ty] = center(thumb);
        assert.ok(
          Math.hypot(x - tx, y - ty) <= thumb.width / 2 && first.at!.width <= thumb.width * 1.5,
          `starts at its thumbnail ${rect(thumb)}: ${rect(first.at!)}`,
        );
      }
    });
  });
}

// The workspace slide paints each thumbnail through a clone, including one
// whose appearance animation is still running.
test("focus mode: a workspace slide preserves a thumbnail's fade", async (t) => {
  await withSession(t, {}, async (s) => {
    await s.setAnimations(true);
    await openInTurn(s, 3);
    await s.settled();
    await s.eval("imports.gi.St.Settings.get().slow_down_factor = 20; 0");
    await toggle(s);
    await s.waitFor(
      () =>
        s.eval<number>(`global.window_group.get_children()
        .find(c => c.name?.startsWith("parquet-thumb:"))?.opacity ?? 0`),
      (o) => o > 40 && o < 220,
      { what: "a thumbnail part way in" },
    );
    const pairs = await s.eval<Array<{ source: number; clone: number }>>(`
      global.workspace_manager.get_workspace_by_index(1).activate(global.get_current_time());
      const all = a => [a, ...a.get_children().flatMap(all)];
      all(Main.uiGroup).filter(c => c.source?.name?.startsWith("parquet-thumb:"))
        .map(c => ({ source: c.source.opacity, clone: c.opacity }));
    `);
    assert.ok(
      pairs.some((p) => p.source > 0 && p.source < 255),
      "a fading thumbnail was cloned",
    );
    for (const p of pairs) assert.equal(p.clone, p.source, "the clone has its source's opacity");
  });
});
