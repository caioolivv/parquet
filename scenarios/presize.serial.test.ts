// SPDX-License-Identifier: GPL-3.0-or-later

// A new window is drawn at its tile from its first frame, never at a size it
// picked for itself (640x400), and is not hidden until it has redrawn. Only an
// app whose own size is known is pre-sized, so each case opens one window of
// the app first. Every case fails without pre-sizing, except the burst's.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { test } from "node:test";

import { assertFramesMatchTiles, rect } from "./lib/assert.js";
import { needs, type Rect, type Session, type WindowState, withSession } from "./lib/session.js";
import { parseTrace } from "./lib/trace.js";

const APP = ["--app-id", "org.parquet.Known"];

// Opens the app's first window, which teaches the extension its size.
async function teach(s: Session): Promise<WindowState> {
  s.spawn("1", "0", "1", ...APP);
  await s.waitForWindows(1);
  const [w] = await s.settled();
  return w;
}

const sameSize = (a: Rect, b: Rect): boolean =>
  Math.abs(a.width - b.width) <= 1 && Math.abs(a.height - b.height) <= 1;

// Every paint with the window in it, visible or not, has it at its tile.
function assertOpenedAtTile(lines: string[], win: WindowState): void {
  const mine = parseTrace(lines).filter((e) => e.id === win.id && e.layer === "actor");
  assert.ok(mine.length > 0, `no trace lines for ${win.title}`);
  const off = mine
    .filter((e) => !sameSize(e.frame, win.frame) || e.frame.x !== win.frame.x || e.frame.y !== win.frame.y)
    .map((e) => `${e.ms}ms #${e.paint}: frame ${rect(e.frame)} op=${e.opacity}`);
  assert.deepEqual(off, [], `${win.title} was not at ${rect(win.frame)} from its first frame`);
}

// Runs `open` under a trace and returns the window it opened, once settled.
async function traced(
  s: Session,
  open: () => Promise<void> | void,
): Promise<{ lines: string[]; win: WindowState }> {
  const before = new Set((await s.windows()).map((w) => w.id));
  await s.traceStart();
  await open();
  await s.waitFor(
    () => s.windows(),
    (ws) => ws.length > before.size,
    { what: "the new window" },
  );
  const after = await s.settled();
  const lines = await s.traceStop();
  assertFramesMatchTiles(await s.snapshot(), after);
  return { lines, win: after.find((w) => !before.has(w.id))! };
}

for (const slow of [[], ["--slow-commit", "100"]]) {
  test(`presize: a known app's window opens at its tile${slow.length > 0 ? ", from a slow client too" : ""}`, async (t) => {
    await withSession(t, {}, async (s) => {
      await teach(s);
      const { lines, win } = await traced(s, () => void s.spawn("1", "0", "1", ...APP, ...slow));
      assertOpenedAtTile(lines, win);
      assert.equal((await s.cost()).report?.work.spawnHolds, 1, "only the first window was held");
    });
  });
}

// A snapshot of the neighbor taken at first-frame, to crossfade it into its
// smaller tile, shows solid black for a frame (see docs/mutter.md, "First
// frame and spawn").
test(
  "presize: the neighbour is not drawn black as a window opens",
  {
    skip:
      ["ffmpeg", "pipewire", "wireplumber"].some((c) => !needs.command(c).ok()) &&
      "needs ffmpeg and PipeWire",
  },
  async (t) => {
    await withSession(t, { flags: ["screencast"] }, async (s) => {
      const first = await teach(s);
      // Replies with the path it writes to, whose extension it picks.
      const name = /rec\.\w+/.exec(await s.recStart("rec"))?.[0];
      assert.ok(name, "the recorder started");
      // The recorder writes a frame only when the screen changes.
      s.spawn("1", "0", "1", ...APP);
      await s.waitForWindows(2);
      await s.settled();
      await s.recStop();
      // The brightness, over time, of a patch the neighbor covers throughout.
      const patch = `crop=200:200:${first.frame.x + 60}:${first.frame.y + 200},scale=1:1:flags=area`;
      const grey = [
        ...execFileSync("ffmpeg", [
          "-v",
          "error",
          "-i",
          join(s.dir, name),
          "-vf",
          patch,
          "-f",
          "rawvideo",
          "-pix_fmt",
          "gray",
          "-",
        ]),
      ];
      assert.ok(grey.length > 3, `only ${grey.length} frames recorded`);
      assert.ok(grey[0] > 150, `the neighbour is light to begin with: ${grey[0]}`);
      assert.deepEqual(
        grey.filter((v) => v < 60),
        [],
        `black frames, in ${grey.join(" ")}`,
      );
    });
  },
);

// Opened 5ms apart, the windows are all configured before the first of them
// is in the layout: each tile has to count the ones ahead of it. Without
// pre-sizing this fails as the other cases do, at the size the app picked.
test("presize: windows opened in a burst are only ever at tiles they were given", async (t) => {
  await withSession(t, {}, async (s) => {
    const first = await teach(s);
    await s.traceStart();
    s.spawn("3", "5", "1", ...APP);
    await s.waitForWindows(4);
    const all = await s.settled();
    const lines = await s.traceStop();
    assertFramesMatchTiles(await s.snapshot(), all);
    const trace = parseTrace(lines);
    for (const win of all.filter((w) => w.id !== first.id)) {
      const mine = trace.filter((e) => e.id === win.id && e.layer === "actor");
      const tiles = mine.flatMap((e) => (e.target ? [e.target] : []));
      const off = mine
        .filter((e) => e.opacity > 0 && !tiles.some((tile) => sameSize(tile, e.frame)))
        .map((e) => `${e.ms}ms #${e.paint}: frame ${rect(e.frame)} op=${e.opacity}`);
      assert.deepEqual(off, [], `${win.id} drawn at a size that was never its tile`);
      assert.ok(
        !mine.some((e) => e.frame.width === 640 && e.frame.height === 400),
        `${win.id} drawn at its own size`,
      );
    }
  });
});

// The shell skips its open animation with the overview open, and holds the
// window back while the overview closes, as when an app is launched from it.
for (const closing of [false, true]) {
  test(`presize: a window opened ${closing ? "as the overview closes" : "in the overview"} is at its tile`, async (t) => {
    await withSession(t, {}, async (s) => {
      await teach(s);
      await s.eval("Main.overview.show(); 0");
      await s.waitFor(
        () => s.eval<boolean>("Main.overview.visible && !Main.overview.animationInProgress"),
        (v) => v,
        {
          what: "the overview to open",
        },
      );
      // The trace only sees what is drawn, and the overview draws windows its
      // own way: their frame is also read at their first frame.
      await s.eval(`global._testFirst = null;
        const id = global.display.connect("window-created", (_d, w) => {
          global.display.disconnect(id);
          if (${closing}) Main.overview.hide();
          const actor = w.get_compositor_private();
          const ff = actor.connect("first-frame", () => {
            actor.disconnect(ff);
            const f = w.get_frame_rect();
            global._testFirst = { x: f.x, y: f.y, width: f.width, height: f.height };
          });
        }); 0`);
      const { lines, win } = await traced(s, () => void s.spawn("1", "0", "1", ...APP));
      assertOpenedAtTile(lines, win);
      // With the overview open, Mutter emits it only once that closes (see
      // docs/mutter.md, "First frame and spawn").
      await s.eval("Main.overview.hide(); 0");
      const first = await s.waitFor(
        () => s.eval<Rect | null>("global._testFirst"),
        (f) => f !== null,
        {
          what: "the window's first frame",
        },
      );
      assert.equal(rect(first!), rect(win.frame), "its first frame");
      await s.waitFor(
        () => s.eval<boolean>("!Main.overview.visible"),
        (v) => v,
        { what: "the overview to close" },
      );
      assertFramesMatchTiles(await s.snapshot(), await s.settled());
    });
  });
}

// An X11 window states its size when it asks to be shown (see docs/mutter.md,
// "X11 clients"), so even an app's first one is pre-sized, and floats at that
// size.
test(
  "presize: an X11 window opens at its tile",
  { skip: !needs.command("xeyes").ok() && "needs xeyes" },
  async (t) => {
    await withSession(t, {}, async (s) => {
      await teach(s);
      const { lines, win } = await traced(s, () => s.app("xeyes"));
      assertOpenedAtTile(lines, win);
      await s.focus(win.title);
      await s.keys("Super_L", "BackSpace");
      await s.waitFor(
        () => s.snapshot(),
        (sn) => sn.floating.some((f) => f.id === win.id),
        { what: "xeyes to float" },
      );
      const floated = (await s.settled()).find((w) => w.id === win.id)!;
      assert.equal(
        `${floated.frame.width}x${floated.frame.height}`,
        "400x300",
        "floats at the size it asked for",
      );
    });
  },
);
