// SPDX-License-Identifier: GPL-3.0-or-later

// Focus mode's animations draw nothing magnified: thumbnail boxes are laid
// out at the size they are drawn, never scaled up from the slot's, and take no
// pointer in flight. Past WindowTransition's LARGE_AREA_RATIO the growing
// window's snapshot fades out near its own size while the shrinking one stays
// opaque over it, so the background never shows through. Sampled every paint.
// Without the fix the boxes are scaled up and both layers show at full opacity.

import assert from "node:assert/strict";
import { test } from "node:test";

import { center, toggle, waitForCentered, waitForMode } from "./lib/focus.js";
import { type Session, withSession } from "./lib/session.js";
import { openInTurn } from "./lib/steps.js";

interface Samples {
  // The largest scale a thumbnail's box was drawn at.
  thumbScale: number;
  // Whether a thumbnail took the pointer while away from its slot's size.
  reactiveInFlight: boolean;
  // The most a WindowTransition snapshot was magnified while at least half
  // opaque: its drawn size over its texture's own. Its scale alone says
  // nothing: a promoted thumbnail's snapshot is the whole window, drawn at
  // the thumbnail's size, and scaling it up is not magnifying it.
  snapshotScale: number;
  // The same for the window actors themselves, and which one it was: by
  // how much of a window shows, its opacity times what its snapshot (always
  // over it, at the same rect) lets through.
  actorScale: number;
  actorAt: string;
  // The least of a window, with its snapshot over it, that covers what is
  // behind: 1 - (1 - window) x (1 - snapshot), in opacities.
  minCover: number;
  paints: number;
}

async function startSampling(s: Session): Promise<void> {
  await s.eval(`(() => {
    const f = global._pr57cSamples = { thumbScale: 0, reactiveInFlight: false, snapshotScale: 0, actorScale: 0, actorAt: "", minCover: 1, paints: 0 };
    const slot = global._pr57cSlot = new Map();
    global._pr57cPaint = global.stage.connect("after-paint", () => {
      f.paints++;
      for (const c of global.window_group.get_children()) {
        const n = c.name ?? "";
        if (n.startsWith("parquet-thumb:") && c.visible) {
          f.thumbScale = Math.max(f.thumbScale, c.scale_x, c.scale_y);
          // A box bigger than any slot is in flight.
          if (c.reactive && (c.scale_x > 1.01 || c.width > 400)) f.reactiveInFlight = true;
        }
        if (n.startsWith("parquet-clone:") && c.visible && c.opacity >= 128) {
          const [, cw, ch] = c.content?.get_preferred_size?.() ?? [false, 0, 0];
          if (cw > 0 && ch > 0)
            f.snapshotScale = Math.max(f.snapshotScale, (c.width * c.scale_x) / cw, (c.height * c.scale_y) / ch);
        }
      }
      const cover = new Map();
      for (const c of global.window_group.get_children()) {
        const n = c.name ?? "";
        if (n.startsWith("parquet-clone:") && c.visible) cover.set(n.split(":")[1], c.opacity / 255);
      }
      for (const a of global.get_window_actors()) {
        const snapshot = cover.get(String(a.meta_window.get_id()));
        const shows = (a.opacity / 255) * (1 - (snapshot ?? 0));
        if (a.visible && snapshot !== undefined)
          f.minCover = Math.min(f.minCover, 1 - (1 - a.opacity / 255) * (1 - snapshot));
        if (a.visible && shows >= 0.5 && Math.max(a.scale_x, a.scale_y) > f.actorScale) {
          f.actorScale = Math.max(a.scale_x, a.scale_y);
          f.actorAt = a.meta_window.get_title() + " shows=" + shows.toFixed(2) + " sc=" + a.scale_x.toFixed(2) + "," + a.scale_y.toFixed(2) + " p=" + f.paints;
        }
      }
    });
    return true;
  })()`);
}

async function stopSampling(s: Session): Promise<Samples> {
  return s.eval<Samples>(`(() => {
    global.stage.disconnect(global._pr57cPaint);
    return global._pr57cSamples;
  })()`);
}

// Every thumbnail in its slot, taking the pointer again.
async function landed(s: Session): Promise<void> {
  await s.waitFor(
    () =>
      s.eval<boolean>(`global.window_group.get_children()
      .filter(c => (c.name ?? "").startsWith("parquet-thumb:"))
      .every(c => c.reactive && c.scale_x === 1 && c.width <= 400)`),
    (ok) => ok,
    { what: "the thumbnails in their slots" },
  );
}

test("focus mode: entering, swapping and leaving focus mode draw nothing magnified", async (t) => {
  await withSession(t, {}, async (s) => {
    const ws = await openInTurn(s, 4);
    // A quarter tile: centering it grows it past LARGE_AREA_RATIO.
    const quarter = ws.reduce((a, b) =>
      a.frame.width * a.frame.height <= b.frame.width * b.frame.height ? a : b,
    );
    await s.focus(quarter.title);
    await s.settled();

    await startSampling(s);
    await toggle(s);
    await waitForMode(s, true);
    await s.settled();
    await landed(s);

    // A click on a thumbnail swaps it with the centered window.
    const thumb = (await s.thumbnails())[0];
    await s.click(...center(thumb.rect));
    await waitForCentered(s, thumb.id);
    await s.settled();
    await landed(s);

    await toggle(s);
    await waitForMode(s, false);
    await s.settled();
    const f = await stopSampling(s);

    assert.ok(f.paints > 20, `sampled ${f.paints} paints`);
    assert.ok(
      f.thumbScale <= 1.0001,
      `thumbnail boxes are laid out at their size, not scaled (max ${f.thumbScale})`,
    );
    assert.equal(f.reactiveInFlight, false, "no thumbnail takes the pointer in flight");
    // Under LARGE_AREA_RATIO the crossfade is the ordinary one, which
    // stretches a little: the centered window, from a 948x1032 tile to
    // the full height beside the strip, starts no taller than it ends.
    assert.ok(
      f.actorScale <= 1.2,
      `no window is drawn magnified (max ${f.actorScale.toFixed(2)}: ${f.actorAt})`,
    );
    // The growing window's snapshot fades out over the first 37ms of the
    // 220ms ease-out-cubic: half opaque for 19ms, by when it has come
    // 23% of the way.
    assert.ok(
      f.minCover >= 0.95,
      `no window fades out as it settles (cover down to ${f.minCover.toFixed(2)})`,
    );
    assert.ok(f.snapshotScale <= 1.7, `no snapshot is drawn magnified (max ${f.snapshotScale.toFixed(2)})`);
  });
});
