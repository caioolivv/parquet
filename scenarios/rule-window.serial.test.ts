// SPDX-License-Identifier: GPL-3.0-or-later

// A thumbnail's window picked to open floating flies out of its thumbnail, as
// one a never-tile rule releases does. Serial: it traces every paint. #80.

import { test } from "node:test";

import { centered, NATURAL } from "./lib/assert.js";
import { center, toggle, waitForMode } from "./lib/focus.js";
import { answer, pick, ruleWindowShown } from "./lib/pick.js";
import { withSession } from "./lib/session.js";
import { openInTurn } from "./lib/steps.js";
import { assertAnimated, widthsDrawn } from "./lib/trace.js";

for (const { client, flags } of [
  { client: "a window", flags: [] },
  { client: "a slow client's window", flags: ["--slow-commit", "90"] },
]) {
  test(`rule window: ${client} picked to open floating flies out of its thumbnail`, async (t) => {
    await withSession(t, {}, async (s) => {
      await s.setAnimations(true);
      await openInTurn(s, 3, flags);
      await toggle(s);
      await waitForMode(s, true);
      await s.settled();
      const [thumb] = await s.thumbnails();
      const [{ workArea }] = await s.monitors();
      await pick(s, ...center(thumb.rect));
      const window = await ruleWindowShown(s);

      await s.traceStart();
      await answer(s, window, "o", "f", "a");
      await s.waitFor(
        () => s.snapshot(),
        (sn) => !sn.tiles.some((tile) => tile.id === thumb.id),
        { what: "the picked window out of the layout" },
      );
      await s.settled();
      const widths = widthsDrawn(await s.traceStop(), thumb.id);
      assertAnimated(widths, thumb.rect, centered(NATURAL, workArea));
    });
  });
}
