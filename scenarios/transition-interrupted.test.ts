// SPDX-License-Identifier: GPL-3.0-or-later

// Quick swaps of unequal tiles leave a client slower than the commit wait drawn
// stretched on its way to its tile (#283). These interrupt it there. The
// interruption is sent from the paint that first shows the stretch, since a
// round trip under load could outlast it, and each test checks that the window
// was still stretched when it arrived. Only the close and the minimize had a
// fault to fix; without its fix, each fails. The others pin what already held.

import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";

import { rect } from "./lib/assert.js";
import { landed } from "./lib/focus-mode-animation.js";
import { checkInvariants } from "./lib/invariants.js";
import { type Session, type WindowState, withSession } from "./lib/session.js";
import { movesAwayFromTarget } from "./lib/trace.js";
import { SWAPS } from "./lib/transition-flash.js";

const SLOW_MS = 250;
// Two answers of the client, in the 70ms settled() counts a poll for.
const REST = { timeoutMs: 20000, stablePolls: Math.ceil((2 * SLOW_MS) / 70) };
const QUIET_MS = 1000;

type Interruption = {
  // Run in the shell on `w`, the stretched window; `left` tells whether its
  // tile is the left one.
  js?: string;
  // A chord, whose last key is the interruption.
  keys?: string[];
  // A grab of this kind: held still while the window eases to its frame, then
  // moved.
  grab?: "MOVING" | "RESIZING";
  // Windows whose paints are not checked for jumps: the shell draws them from
  // their frame from then on, or they are placed at once.
  unchecked?: "interrupted" | "beside" | "both";
};

type Hit = {
  id: number;
  title: string;
  // How `w` was scaled right before the interruption.
  scale: number;
  // The trace's length at the interruption, and when the grab moved.
  from: number;
  until: number | null;
  // The window's vertical scale at each paint since.
  scales: number[];
  grabbed: boolean;
  released: boolean;
  done: boolean;
};

const interruptor = ({ js = "", keys = [], grab }: Interruption, leftId: number): string => `
  const C = imports.gi.Clutter, G = imports.gi.GLib, Meta = imports.gi.Meta;
  const r = globalThis.__parquetHit = { id: 0, title: "", scale: 1, from: 0, until: null, scales: [], done: false };
  const later = (ms, f) => G.timeout_add(G.PRIORITY_HIGH, ms, () => { f(); return G.SOURCE_REMOVE; });
  const key = (n, down) => global._testKb.notify_keyval(G.get_monotonic_time(), C["KEY_" + n],
    down ? C.KeyState.PRESSED : C.KeyState.RELEASED);
  const button = (down) => global._testPtr.notify_button(G.get_monotonic_time(), C.BUTTON_PRIMARY,
    down ? C.ButtonState.PRESSED : C.ButtonState.RELEASED);
  const move = (x, y) => global._testPtr.notify_absolute_motion(G.get_monotonic_time(), x, y);
  const traced = () => global._testTrace.lines.length;
  // Drawn by its own actor at another size than its frame's: 1 when it is not.
  const stretch = (a) => a.opacity === 255 && !global.window_group.get_children()
    .some(c => c.name === "parquet-clone:" + a.meta_window.get_id()) ? a.scale_x : 1;
  let actor = null;
  const hit = () => { r.scale = stretch(actor); r.from = traced(); r.done = true; };
  const interrupt = () => {
    const w = actor.meta_window, left = r.id === ${leftId};
    const keys = ${JSON.stringify(keys)}, grab = ${JSON.stringify(grab ?? null)};
    if (keys.length > 0) {
      keys.slice(0, -1).forEach((k, i) => later(i * 10, () => key(k, true)));
      later((keys.length - 1) * 10, () => { hit(); key(keys.at(-1), true); });
      [...keys].reverse().forEach((k, i) => later((keys.length + i) * 10, () => key(k, false)));
    } else if (grab) {
      const [ax, ay] = actor.get_transformed_position(), [aw, ah] = actor.get_transformed_size();
      const f = w.get_frame_rect(), b = w.get_buffer_rect();
      const at = (share) => Math.round(ax + (f.x - b.x + f.width * share) / b.width * aw);
      const y = Math.round(ay + ah / 2);
      const x = grab === "MOVING" ? at(0.5) : left ? at(1) - 2 : at(0) + 2;
      move(x, y);
      button(true);
      const begin = () => {
        const [px, , mods] = global.get_pointer();
        if (px !== x || !(mods & C.ModifierType.BUTTON1_MASK)) { later(5, begin); return; }
        hit();
        const op = Meta.GrabOp[grab === "MOVING" ? "MOVING" : left ? "RESIZING_E" : "RESIZING_W"];
        const sprite = global.stage.get_context().get_backend().get_pointer_sprite(global.stage);
        r.grabbed = w.begin_grab_op(op, sprite, global.get_current_time(),
          new imports.gi.Graphene.Point({ x, y }));
        later(400, () => { r.until = traced(); });
        for (let i = 1; i <= 5; i++) later(400 + i * 20, () => move(x - i * 16, y));
        later(620, () => { button(false); r.released = true; });
      };
      later(5, begin);
    } else {
      hit();
      ${js}
    }
  };
  r.paintId = global.stage.connect("after-paint", () => {
    // Everything waits behind still snapshots for a while: each paint asks for
    // the next.
    global.stage.queue_redraw();
    if (r.done && !actor.is_destroyed()) r.scales.push(actor.scale_y);
    if (actor || !r.armed || global._testKeysPending > 0) return;
    actor = global.get_window_actors().find(a => Math.abs(stretch(a) - 1) > 0.05) ?? null;
    if (!actor) return;
    r.id = Number(actor.meta_window.get_id());
    r.title = actor.meta_window.get_title();
    // Not from inside a paint.
    later(0, interrupt);
  });
  global.stage.queue_redraw();
  0`;

const pending = async (s: Session): Promise<number> => (await s.cost()).report!.pending;

// Everything at its place, drawn by its own actor, and nothing left armed.
async function assertAtRest(s: Session): Promise<WindowState[]> {
  await s.settled(REST);
  assert.deepEqual(await checkInvariants(s), []);
  const clones = await s.eval<string[]>(`global.window_group.get_children()
    .map(c => c.name ?? "").filter(n => n.startsWith("parquet-clone"))`);
  assert.deepEqual(clones, [], "snapshots left");
  await s.waitFor(
    () => pending(s),
    (n) => n === 0,
    { what: "nothing armed" },
  );
  return s.windows();
}

// Two unequal tiles, swapped quickly, and the interruption as one of the
// windows is drawn stretched. `then` runs before the trace ends.
async function interrupted(
  t: TestContext,
  interruption: Interruption,
  then: (s: Session, hit: Hit) => Promise<void>,
): Promise<void> {
  await withSession(t, {}, async (s) => {
    // A client each, so that one can be closed alone.
    for (const i of ["1", "2"]) s.spawn("1", "0", "1", "--first-index", i, "--slow-commit", String(SLOW_MS));
    await s.waitForWindows(2);
    const [left] = (await s.settled(REST)).sort((a, b) => a.frame.x - b.frame.x);
    await s.focus(left.title);
    await s.keySequence(
      Array.from({ length: 4 }, () => ["Super_L", "Control_L", "l"]),
      60,
    );
    await s.waitFor(
      () => s.window(left.title),
      (w) => w.frame.width > 1200,
      { what: "the left window grown to 70%" },
    );
    await s.settled(REST);
    if (interruption.grab) await s.pointTo(960, 5);

    await s.traceStart();
    await s.eval(interruptor(interruption, left.id));
    // Before the swaps, the resize that made the tiles unequal is over.
    await s.eval("__parquetHit.armed = true; 0");
    await s.keySequence(SWAPS, 60);
    const hit = await s.waitFor(
      () => s.eval<Hit>("__parquetHit"),
      (h) => h.done,
      { what: "a stretched window interrupted" },
    );
    assert.ok(Math.abs(hit.scale - 1) > 0.02, `stretched when interrupted, scaled ${hit.scale}`);
    await then(s, hit);
    await s.eval("global.stage.disconnect(__parquetHit.paintId); 0");
    const lines = await s.traceStop();
    const { from, until, title } = await s.eval<Hit>("__parquetHit");
    const paintAt = (i: number): number => Number(/#(\d+)/.exec(lines[i])![1]);
    const [first, last] = [paintAt(from - 1), until === null ? Infinity : paintAt(until - 1)];
    const jumps = movesAwayFromTarget(lines).filter((j) => {
      const paint = Number(/#(\d+)/.exec(j)![1]);
      const which = j.includes(title) ? "interrupted" : "beside";
      return paint > first && paint <= last && ![which, "both"].includes(interruption.unchecked ?? "");
    });
    assert.deepEqual(jumps, [], "jumps after the interruption");
  });
}

const isWindow = (id: number): string =>
  `global.get_window_actors().map(a => a.meta_window).find(w => Number(w.get_id()) === ${id})`;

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
