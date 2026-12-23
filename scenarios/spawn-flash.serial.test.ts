// SPDX-License-Identifier: GPL-3.0-or-later

// A fixed-size window must appear promptly even when it cannot fill its tile.
// The elapsed time before its first visible paint requires isolation.

import assert from "node:assert/strict";
import { test } from "node:test";

import { rect } from "./lib/assert.js";
import { withSession } from "./lib/session.js";
import { parseTrace } from "./lib/trace.js";

// A window that cannot grow to its tile (non-resizable, so its maximum size
// is its own) is not kept hidden for a commit that never comes: it is visible
// soon after it is first traced, not only at the hold's cap.
// Of the same app as the window beside it, it is pre-sized, and has
// to come out the same.
for (const known of [false, true])
  test(`spawn: a window kept from its tile by its maximum size is not held to the cap${known ? ", of a known app" : ""}`, async (t) => {
    await withSession(t, {}, async (s) => {
      await s.traceStart();
      if (known) {
        s.spawn("2", "300", "1", "--fixed");
      } else {
        s.spawn("1", "0", "1", "--app-id", "org.parquet.First");
        await s.waitForWindows(1);
        s.spawn("1", "0", "1", "--fixed");
      }
      const ws = await s.waitForWindows(2);
      await s.settled();
      const lines = await s.traceStop();
      const fixed = ws.find((w) => w.title.endsWith(" fixed"));
      assert.ok(fixed, "no fixed window");
      const mine = parseTrace(lines).filter((e) => e.id === fixed.id && e.layer === "actor");
      assert.ok(mine.length > 0, `no trace lines for ${fixed.title}`);
      const shown = mine.find((e) => e.opacity > 0);
      assert.ok(shown, `${fixed.title} never shown`);
      const waitMs = Number(shown.ms) - Number(mine[0].ms);
      assert.ok(waitMs < 150, `${fixed.title} hidden for ${waitMs.toFixed(0)}ms after it was first traced`);
      // Precondition, last: the fixed window really is smaller than its tile.
      assert.ok(fixed.frame.width < 900, `fixed window grew to ${rect(fixed.frame)}`);
    });
  });
