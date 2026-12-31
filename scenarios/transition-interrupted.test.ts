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
import { test, type TestContext } from "node:test";

import { rect } from "./lib/assert.js";
import { landed } from "./lib/focus-mode-animation.js";
import { checkInvariants } from "./lib/invariants.js";
import { type Session, type WindowState, withSession } from "./lib/session.js";
import { movesAwayFromTarget, parseTrace } from "./lib/trace.js";
import { SWAPS } from "./lib/transition-flash.js";

const SLOW_MS = 250;
// Two answers of the client, in the 70ms settled() counts a poll for.
const REST = { timeoutMs: 20000, stablePolls: Math.ceil((2 * SLOW_MS) / 70) };
const QUIET_MS = 1000;

type Interruption = {
  // The window's state to interrupt: hidden behind its snapshot until its
  // client commits, or its ease over with nothing committed. Stretched by
  // default.
  when?: "waiting" | "held";
  // Run in the shell on `w`, the stretched window; `left` tells whether its
  // tile is the left one.
  js?: string;
  // A chord, whose last key is the interruption.
  keys?: string[];
  // A grab of this kind: held still while the window eases to its frame, then
  // moved. One of a waiting window is held still until the wait has run out,
  // as moving restarts it, and moved from then on.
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
  // Whether its snapshot stood in for it right before the interruption.
  waiting: boolean;
  grabbed: boolean;
  released: boolean;
  done: boolean;
};

const interruptor = ({ when, js = "", keys = [], grab }: Interruption, leftId: number): string => `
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
  const snapshot = (a) => global.window_group.get_children()
    .some(c => c.name === "parquet-clone:" + a.meta_window.get_id());
  const stretch = (a) => a.opacity === 255 && !snapshot(a) ? a.scale_x : 1;
  const when = ${JSON.stringify(when ?? "stretched")};
  let actor = null, waited = false;
  // The focused window's, for the states only a window swapped there and back
  // is sure to be in.
  const find = () => {
    const a = global.display.focus_window?.get_compositor_private();
    if (when === "stretched")
      return global.get_window_actors().find(x => Math.abs(stretch(x) - 1) > 0.05) ?? null;
    const waits = snapshot(a);
    if (when === "waiting") return waits ? a : null;
    waited ||= waits;
    return waited && !waits ? a : null;
  };
  const hit = () => { r.waiting = snapshot(actor); r.scale = stretch(actor); r.from = traced(); r.done = true; };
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
        const still = when === "waiting" ? 150 : 400;
        later(still, () => { r.until = traced(); });
        for (let i = 1; i <= (620 - still) / 20 - 1; i++) later(still + i * 20, () => move(x + i * 10, y));
        later(620, () => {
          button(false);
          r.released = true;
        });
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
    actor = find();
    if (!actor) return;
    r.id = Number(actor.meta_window.get_id());
    r.title = actor.meta_window.get_title();
    // Not from inside a paint. The ease takes 220ms, and the client is given up
    // on after 400.
    later(when === "held" ? 280 : 0, interrupt);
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

// Swaps and an interruption of one of the windows, then `then`, before the
// trace ends. Returns the trace's lines since the interruption.
async function interrupt(
  s: Session,
  interruption: Interruption,
  { left, swaps }: { left: number; swaps: string[][] },
  then: (hit: Hit) => Promise<void>,
): Promise<string[]> {
  if (interruption.grab) await s.pointTo(960, 5);
  await s.traceStart();
  await s.eval(interruptor(interruption, left));
  // Before the swaps, any earlier transition is over.
  await s.eval("__parquetHit.armed = true; 0");
  await s.keySequence(swaps, 60);
  const hit = await s.waitFor(
    () => s.eval<Hit>("__parquetHit"),
    (h) => h.done,
    { what: "a window interrupted" },
  );
  if (interruption.when === "waiting") assert.ok(hit.waiting, "waiting when interrupted");
  if (!interruption.when)
    assert.ok(Math.abs(hit.scale - 1) > 0.02, `stretched when interrupted, scaled ${hit.scale}`);
  await then(hit);
  await s.eval("global.stage.disconnect(__parquetHit.paintId); 0");
  const lines = await s.traceStop();
  const { from, until, title } = await s.eval<Hit>("__parquetHit");
  const paintOf = (l: string): number => Number(/#(\d+)/.exec(l)![1]);
  const [first, last] = [paintOf(lines[from - 1]), until === null ? Infinity : paintOf(lines[until - 1])];
  const jumps = movesAwayFromTarget(lines).filter((j) => {
    const which = j.includes(title) ? "interrupted" : "beside";
    return (
      paintOf(j) > first && paintOf(j) <= last && ![which, "both"].includes(interruption.unchecked ?? "")
    );
  });
  assert.deepEqual(jumps, [], "jumps after the interruption");
  return lines.filter((l) => paintOf(l) > first);
}

// Two unequal tiles, swapped quickly, and the interruption (see interrupt).
async function interrupted(
  t: TestContext,
  interruption: Interruption,
  then: (s: Session, hit: Hit) => Promise<void>,
  swaps = SWAPS,
): Promise<string[]> {
  let after: string[] = [];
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
    after = await interrupt(s, interruption, { left: left.id, swaps }, (hit) => then(s, hit));
  });
  return after;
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
  const paints = parseTrace(lines).filter((e) => e.id === id && e.layer === "actor" && e.opacity > 0);
  const drawnAt = (e: (typeof paints)[number]): number => (e.at ?? e.drawn).x;
  const stuck = paints.filter(
    (e, i) => i > 0 && e.frame.x !== paints[i - 1].frame.x && drawnAt(e) === drawnAt(paints[i - 1]),
  );
  assert.ok(
    stuck.length < 3,
    `drawn in place as its frame moved: ${stuck.map((e) => `${drawnAt(e)} for ${e.frame.x}`).join(", ")}`,
  );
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
