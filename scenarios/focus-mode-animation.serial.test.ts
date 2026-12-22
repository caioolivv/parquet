// SPDX-License-Identifier: GPL-3.0-or-later

// Focus mode's animations draw nothing magnified: thumbnail boxes are laid
// out at the size they are drawn, never scaled up from the slot's, and take no
// pointer in flight. Past WindowTransition's LARGE_AREA_RATIO the growing
// window's snapshot fades out near its own size while the shrinking one stays
// opaque over it, so the background never shows through. Sampled every paint.
// Without the fix the boxes are scaled up and both layers show at full opacity.
//
// And a window promoted again, which kept the centered frame as a thumbnail
// (#104), still grows out of its thumbnail although its frame does not change.

import assert from "node:assert/strict";
import { test } from "node:test";

import { rect } from "./lib/assert.js";
import { center, toggle, waitForCentered, waitForMode } from "./lib/focus.js";
import { type Session, withSession } from "./lib/session.js";
import { openInTurn } from "./lib/steps.js";
import { parseTrace, type TraceEntry } from "./lib/trace.js";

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

const SPEEDS = [
  { client: "a client", flags: [] },
  { client: "a slow client", flags: ["--slow-commit", "90"] },
];

// Clients that answer the centered frame with a size of their own, which they
// keep as thumbnails: asked for it again, they commit nothing.
const STUBBORN = [
  { client: "a client that snaps its size", flags: ["--snap", "100"] },
  { client: "a fixed-size client", flags: ["--fixed"] },
];

for (const { client, flags } of [...SPEEDS, ...STUBBORN]) {
  test(`focus mode: ${client} swapped back grows out of its thumbnail`, async (t) => {
    await withSession(t, {}, async (s) => {
      const ws = await openInTurn(s, 3, flags);
      const first = ws[0];
      await s.focus(first.title);
      await toggle(s);
      await waitForMode(s, true);
      await s.settled();
      await landed(s);
      const centered = (await s.windows()).find((w) => w.id === first.id)!.frame;

      const promote = async (id: number): Promise<void> => {
        await s.click(...center((await s.thumbnails()).find((th) => th.id === id)!.rect));
        await waitForCentered(s, id);
        await s.settled();
        await landed(s);
      };
      await promote((await s.thumbnails())[0].id);
      const kept = (await s.windows()).find((w) => w.id === first.id)!.frame;
      assert.deepEqual(kept, centered, "its thumbnail keeps the centered frame");
      const thumb = (await s.thumbnails()).find((th) => th.id === first.id)!.rect;

      await s.traceStart();
      await promote(first.id);
      const lines = parseTrace(await s.traceStop()).filter((e) => e.id === first.id && e.opacity > 0);
      const actor = lines.filter((e) => e.layer === "actor");
      const widths = actor.map((e) => (e.at ?? e.drawn).width);
      const drawn = widths.join(" ");
      assert.ok(widths[0] <= thumb.width * 1.5, `starts at its thumbnail (${thumb.width}): ${drawn}`);
      const between = new Set(widths.filter((w) => w > widths[0] && w < centered.width - 4));
      assert.ok(between.size >= 3, `grows over several paints: ${drawn}`);
      assert.ok(Math.abs(widths.at(-1)! - centered.width) <= 2, `ends centered: ${drawn}`);
      // No resize to wait for: nothing holds the snapshot before the growth.
      const clone = lines.find((e) => e.layer === "clone");
      assert.ok(clone, "a snapshot crossfades");
      const held = Number(actor[0].ms) - Number(clone.ms);
      assert.ok(held < 50, `the snapshot is held ${held}ms`);
    });
  });
}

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
        for (const [i, e] of trace.entries()) {
          if (e.layer === "actor") actor = e;
          if (e.layer === "clone") snapshot = e;
          if (trace[i + 1]?.paint === e.paint || !actor || actor.opacity === 0) continue;
          first ??= actor;
          if (!snapshot || snapshot.opacity === 0) continue;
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
