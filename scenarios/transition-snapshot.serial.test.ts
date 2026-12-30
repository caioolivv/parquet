// SPDX-License-Identifier: GPL-3.0-or-later

// The snapshot standing in for a window shows that window, also when it is
// taken just after a commit has moved the frame and before the actor is laid
// out there (#283): empty, the window is gone until the client answers, which a
// trace of positions cannot see. Serial: a swap has to land in that moment.

import assert from "node:assert/strict";
import { test } from "node:test";

import { withSession } from "./lib/session.js";
import { SWAPS, traceChords } from "./lib/transition-flash.js";

const ROUNDS = 5;

// Keeps the content of every snapshot made.
const COLLECT = `globalThis.__parquetShots = [];
  globalThis.__parquetShotsId = global.window_group.connect("child-added", (_g, c) => {
    if (c.name?.startsWith("parquet-clone:")) __parquetShots.push(c.content);
  }); 0`;

// The color at the middle of each, [r, g, b] on black: the test windows are
// nearly white there.
const MIDDLES = `(async () => {
  global.window_group.disconnect(__parquetShotsId);
  const { Gio, Shell } = imports.gi;
  const out = [];
  for (const content of __parquetShots) {
    const texture = content.get_texture();
    const [w, h] = [texture.get_width(), texture.get_height()];
    const stream = Gio.MemoryOutputStream.new_resizable();
    const pixbuf = await new Promise((ok, fail) =>
      Shell.Screenshot.composite_to_stream(texture, 0, 0, w, h, 1, null, 0, 0, 1, stream, (_o, res) => {
        try { ok(Shell.Screenshot.composite_to_stream_finish(res)); } catch (e) { fail(e); }
      }));
    const at = Math.floor(h / 2) * pixbuf.get_rowstride() + Math.floor(w / 2) * pixbuf.get_n_channels();
    const pixels = pixbuf.get_pixels();
    const alpha = pixbuf.get_has_alpha() ? pixels[at + 3] / 255 : 1;
    out.push([0, 1, 2].map((i) => Math.round(pixels[at + i] * alpha)));
  }
  return out;
})().then(done, fail);`;

test("transition: a snapshot taken as a slow client's commit lands shows its window", async (t) => {
  await withSession(t, {}, async (s) => {
    // Opens the pair, at unequal sizes.
    await traceChords(s, { chords: SWAPS, gapMs: 60, slowCommit: 40, unequal: true });
    await s.eval(COLLECT);
    for (let round = 0; round < ROUNDS; round++) {
      await s.keySequence(SWAPS, 60);
      await s.settled();
    }
    const middles = await s.evalAsync<number[][]>(MIDDLES);
    assert.ok(middles.length >= 12, `snapshots were taken: ${middles.length}`);
    const empty = middles.filter((rgb) => Math.min(...rgb) < 150);
    assert.deepEqual(empty, [], `empty snapshots, of ${middles.length}`);
  });
});
