// SPDX-License-Identifier: GPL-3.0-or-later

// Quick swaps of unequal tiles leave a client slower than the commit wait drawn
// stretched on its way to its tile (#283). These interrupt it there. The
// interruption is sent from the paint that first shows the stretch, since a
// round trip under load could outlast it, and each test checks that the window
// was still stretched when it arrived. The last ones act right before the
// stretch, as the window still waits, and after its ease, as it is held at its
// tile. Those two, the close, the minimize and the two closed windows had a
// fault to fix, and fail without it. The others pin what already held.

import assert from "node:assert/strict";
import { test } from "node:test";

import { rect } from "./lib/assert.js";
import { landed } from "./lib/focus-mode-animation.js";
import { withSession } from "./lib/session.js";
import { parseTrace } from "./lib/trace.js";
import { SWAPS } from "./lib/transition-flash.js";
import {
  assertAtRest,
  assertFollowed,
  type Hit,
  interrupt,
  interrupted,
  isWindow,
  REST,
  SLOW_MS,
} from "./lib/transition-interrupted.js";

const QUIET_MS = 1000;

for (const [what, js, undo, is] of [
  ["maximized", "w.maximize();", "unmaximize()", "is_maximized()"],
  ["made full screen", "w.make_fullscreen();", "unmake_fullscreen()", "is_fullscreen()"],
]) {
  test(`stretched window: ${what} and back`, async (t) => {
    await interrupted(t, { js, unchecked: "interrupted" }, async (s, { id }) => {
      const ws = await s.settled(REST);
      assert.ok(await s.eval<boolean>(`${isWindow(id)}.${is}`), `still ${what}`);
      const [{ geometry, workArea }] = await s.monitors();
      const frame = ws.find((w) => w.id === id)!.frame;
      assert.equal(rect(frame), rect(what === "maximized" ? workArea : geometry));
      await s.eval(`${isWindow(id)}.${undo}; 0`);
      await assertAtRest(s);
    });
  });
}

for (const [what, grab] of [
  ["dragged", "MOVING"],
  ["resized by its edge", "RESIZING"],
] as const) {
  test(`stretched window: ${what}`, async (t) => {
    // The window beside a resized edge follows it unanimated. The held one eases
    // to its frame, still at the old tile, and leaps to the new one with it when
    // the client answers: toward where it is going, so not a jump to this check.
    await interrupted(t, { grab, unchecked: grab === "RESIZING" ? "beside" : undefined }, async (s) => {
      await s.waitFor(
        () => s.eval<boolean>("__parquetHit.released === true"),
        (released) => released,
        { what: "the drag released" },
      );
      assert.ok(await s.eval<boolean>("__parquetHit.grabbed"), "the grab began");
      await assertAtRest(s);
    });
  });
}

test("stretched window: closed", async (t) => {
  // Killed: a client asked to close answers only once it is done drawing.
  await interrupted(t, { js: "w.kill();" }, async (s, { id }) => {
    await s.waitFor(
      () => s.windows(),
      (ws) => !ws.some((w) => w.id === id),
      { what: "the window to close" },
    );
    await assertAtRest(s);
    const before = (await s.cost()).report!;
    // The quiet itself is what is under test.
    await new Promise((r) => setTimeout(r, QUIET_MS));
    assert.deepEqual((await s.cost()).report, before, "nothing armed or done after the close");
  });
});

test("stretched window: focus mode entered", async (t) => {
  await interrupted(t, { keys: ["Shift_L", "Super_L", "f"] }, async (s) => {
    await s.waitFor(
      () => s.snapshot(),
      (snap) => (snap.focusMode ?? []).length === 1,
      { what: "focus mode" },
    );
    await landed(s);
    await assertAtRest(s);
  });
});

test("stretched window: overview opened and closed", async (t) => {
  await interrupted(t, { js: "Main.overview.show();" }, async (s) => {
    const overview = (shown: boolean): Promise<boolean> =>
      s.waitFor(
        () => s.eval<boolean>(`Main.overview.visible === ${shown} && !Main.overview.animationInProgress`),
        (ok) => ok,
        { what: `the overview ${shown ? "open" : "closed"}` },
      );
    await overview(true);
    await assertAtRest(s);
    await s.eval("Main.overview.hide(); 0");
    await overview(false);
    await assertAtRest(s);
  });
});

test("stretched window: its workspace left and come back to", async (t) => {
  const activate = (i: number): string =>
    `global.workspace_manager.get_workspace_by_index(${i}).activate(global.get_current_time());`;
  // Windows of a workspace no longer shown are placed at once.
  await interrupted(t, { js: activate(1), unchecked: "both" }, async (s) => {
    assert.equal(await s.eval<number>("global.workspace_manager.get_active_workspace_index()"), 1);
    // At rest while nobody looks, not once it is shown again.
    await assertAtRest(s);
    await s.eval(`${activate(0)} 0`);
    await assertAtRest(s);
  });
});

test("stretched window: stacked", async (t) => {
  await interrupted(t, { keys: ["Super_L", "Shift_L", "Alt_L", "l"] }, async (s) => {
    await s.waitFor(
      () => s.stackThumbnails(),
      (tabs) => tabs.length === 2,
      { what: "two stack tabs" },
    );
    await assertAtRest(s);
  });
});

test("stretched window: minimized and restored", async (t) => {
  // The shell shrinks it from its frame, wherever it was drawn.
  await interrupted(t, { js: "w.minimize();", unchecked: "interrupted" }, async (s, { id }) => {
    await s.waitFor(
      () => s.eval<boolean>(`!${isWindow(id)}.get_compositor_private().visible`),
      (hidden) => hidden,
      { what: "the window hidden" },
    );
    // The shell shrinks it: a vertical scale that grows back is ours, drawn over.
    const { scales } = await s.eval<Hit>("__parquetHit");
    const shrunk = scales.slice(0, scales.indexOf(Math.min(...scales)) + 1);
    const grown = shrunk.filter((v, i) => i > 0 && v > shrunk[i - 1] + 0.02);
    assert.deepEqual(grown, [], `grown while minimized: ${scales.map((v) => v.toFixed(2)).join(" ")}`);
    assert.ok(Math.min(...scales) < 0.5, "drawn shrinking");
    await assertAtRest(s);
    await s.eval(`${isWindow(id)}.unminimize(); 0`);
    const ws = await assertAtRest(s);
    assert.ok(!ws.find((w) => w.id === id)!.minimized, "restored");
  });
});

const OFF = `new imports.gi.Gio.Settings({ schema_id: "org.gnome.desktop.interface" })
  .set_boolean("enable-animations", false);`;

test("stretched window: animations turned off", async (t) => {
  await interrupted(t, { js: OFF }, async (s) => {
    await assertAtRest(s);
  });
});

test("stretched window: animations turned off, then swapped", async (t) => {
  await interrupted(
    t,
    {
      // Unanimated, each late answer of the client shows as it lands.
      unchecked: "both",
      js: `${OFF}
      ["Super_L", "Shift_L", "l"].forEach((k, i) => {
        later(i * 10, () => key(k, true));
        later(60 - i * 10, () => key(k, false));
      });`,
    },
    async (s) => {
      await assertAtRest(s);
    },
  );
});

test("waiting window: dragged before the stretch, it follows the pointer", async (t) => {
  // Two swaps: there and back, so its frame is at its tile as the wait ends.
  const drag = { when: "waiting", grab: "MOVING" } as const;
  let id = 0;
  const lines = await interrupted(
    t,
    drag,
    async (s) => {
      const hit = await s.waitFor(
        () => s.eval<Hit>("__parquetHit"),
        (h) => h.released,
        { what: "the drag released" },
      );
      assert.ok(hit.grabbed, "the grab began");
      id = hit.id;
      await assertAtRest(s);
    },
    SWAPS.slice(0, 2),
  );
  assertFollowed(lines, id);
});

// Three windows, the last two in a column, so that a move between their tiles
// changes no size and Mutter moves the frame at once.
test("held window: moved after its ease, before its client answers, it slides", async (t) => {
  await withSession(t, {}, async (s) => {
    const slow = 800;
    const rest = { timeoutMs: 30000, stablePolls: Math.ceil((2 * slow) / 70) };
    for (let i = 1; i <= 3; i++) {
      s.spawn("1", "0", "1", "--first-index", String(i), "--slow-commit", String(slow));
      await s.waitForWindows(i);
      await s.settled(rest);
    }
    const [upper, lower] = (await s.windows())
      .filter((w) => w.frame.x > 900)
      .sort((a, b) => a.frame.y - b.frame.y);
    assert.equal(upper.frame.height, lower.frame.height, "tiles of the same size");
    await s.focus(upper.title);
    const mark = s.logMark();
    const lines = await interrupt(
      s,
      // The client's late answers to the swaps move the frame about, back from
      // its tile too: only the slide is under test.
      { when: "held", keys: ["Super_L", "Shift_L", "j"], unchecked: "both" },
      { left: 0, swaps: [...SWAPS.slice(1, 2), ...SWAPS.slice(0, 1)] },
      async () => {
        await s.settled(rest);
      },
    );
    const log = s.logSince(mark).filter((l) => l.includes(upper.title));
    const at = (re: RegExp): number => log.findIndex((l) => re.test(l));
    const moved = at(/via cascade \(following its frame\)/);
    assert.ok(moved > at(/anim kind=cascade/) && at(/anim kind=cascade/) > 0, "moved once eased");
    const gaveUp = at(/never reached its target/);
    assert.ok(gaveUp < 0 || gaveUp > moved, "moved while it was held");
    const between = parseTrace(lines)
      .filter((e) => e.id === upper.id && e.layer === "actor")
      .map((e) => (e.at ?? e.drawn).y)
      .filter((y) => y > upper.frame.y + 10 && y < lower.frame.y - 10);
    assert.ok(new Set(between).size >= 3, `drawn on its way down: ${between.join(" ")}`);
  });
});

test("stretched window: making room for two closed ones, it moves as quickly", async (t) => {
  await withSession(t, {}, async (s) => {
    for (let i = 1; i <= 3; i++) {
      s.spawn("1", "0", "1", "--first-index", String(i), "--slow-commit", String(SLOW_MS));
      await s.waitForWindows(i);
      await s.settled(REST);
    }
    const [large, ...column] = (await s.windows()).sort((a, b) => a.frame.x - b.frame.x);
    const [upper, last] = column.sort((a, b) => a.frame.y - b.frame.y);
    const mark = s.logMark();
    await s.eval(`const G = imports.gi.GLib;
      ${isWindow(upper.id)}.kill();
      G.timeout_add(G.PRIORITY_DEFAULT, 60, () => { ${isWindow(large.id)}.kill(); return G.SOURCE_REMOVE; });
      0`);
    await s.waitForLog(new RegExp(`${last.title} has superseded requests`), mark);
    const eased = await s.waitForLog(new RegExp(`anim kind=cascade win="${last.title}"`), mark);
    // 150ms, not the 220 of a change the user asked for.
    const ran = Number(/ran=([\d.]+)/.exec(eased)![1]);
    assert.ok(ran < 200, `eased for ${ran}ms`);
    await assertAtRest(s);
  });
});
