// SPDX-License-Identifier: GPL-3.0-or-later

// Drives the transition-interrupted and transition-taken-over files: quick
// swaps of a client slower than the commit wait, and what interrupts them.

import assert from "node:assert/strict";
import type { TestContext } from "node:test";

import { checkInvariants } from "./invariants.js";
import { type Session, type WindowState, withSession } from "./session.js";
import { movesAwayFromTarget, parseTrace } from "./trace.js";
import { SWAPS } from "./transition-flash.js";

export const SLOW_MS = 250;
// Two answers of the client, in the 70ms settled() counts a poll for.
export const REST = { timeoutMs: 20000, stablePolls: Math.ceil((2 * SLOW_MS) / 70) };

export type Interruption = {
  // The window's state to interrupt: hidden behind its snapshot until its
  // client commits, or its ease over with nothing committed. Stretched by
  // default.
  when?: "waiting" | "held";
  // Run in the shell on `w`, the stretched window; `left` tells whether its
  // tile is the left one.
  js?: string;
  // A chord, whose last key is the interruption.
  keys?: string[];
  // A key pressed over and over once the chord has begun a keyboard grab of the
  // focused window: from the start if it is stretched, else once the wait has
  // run out. Return ends the grab.
  arrow?: string;
  // A grab of this kind: held still while the window eases to its frame, then
  // moved. One of a waiting window is held still until the wait has run out,
  // as moving restarts it, and moved from then on.
  grab?: "MOVING" | "RESIZING";
  // Windows whose paints are not checked for jumps: the shell draws them from
  // their frame from then on, or they are placed at once.
  unchecked?: "interrupted" | "beside" | "both";
};

export type Hit = {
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

const interruptor = ({ when, js = "", keys = [], arrow, grab }: Interruption, leftId: number): string => `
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
  const when = ${JSON.stringify(when ?? "stretched")}, arrow = ${JSON.stringify(arrow ?? null)};
  let actor = null, waited = false;
  // The focused window's, for the states only a window swapped there and back
  // is sure to be in.
  const find = () => {
    const a = global.display.focus_window?.get_compositor_private();
    if (when === "stretched" && arrow) return Math.abs(stretch(a) - 1) > 0.05 ? a : null;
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
    const still = when === "waiting" ? 150 : arrow ? 0 : 400;
    const keys = ${JSON.stringify(keys)}, grab = ${JSON.stringify(grab ?? null)};
    if (keys.length > 0) {
      keys.slice(0, -1).forEach((k, i) => later(i * 10, () => key(k, true)));
      later((keys.length - 1) * 10, () => { hit(); key(keys.at(-1), true); });
      [...keys].reverse().forEach((k, i) => later((keys.length + i) * 10, () => key(k, false)));
      if (!arrow) return;
      const begun = global.display.connect("grab-op-begin", (_d, window) => { r.grabbed = window === w; });
      const step = (ms, k) => { later(ms, () => key(k, true)); later(ms + 10, () => key(k, false)); };
      later(still, () => { r.until = traced(); });
      for (let ms = still + 20; ms < 620; ms += 20) step(ms, arrow);
      step(620, "Return");
      later(640, () => { global.display.disconnect(begun); r.released = true; });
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

// Drawn by its own actor, and nothing of ours left.
export async function assertNothingLeft(s: Session): Promise<void> {
  const clones = await s.eval<string[]>(`global.window_group.get_children()
    .map(c => c.name ?? "").filter(n => n.startsWith("parquet-clone"))`);
  assert.deepEqual(clones, [], "snapshots left");
  await s.waitFor(
    async () => (await s.cost()).report!.pending,
    (n) => n === 0,
    { what: "nothing armed" },
  );
}

// Everything at its place, drawn by its own actor, and nothing left armed.
export async function assertAtRest(s: Session): Promise<WindowState[]> {
  await s.settled(REST);
  assert.deepEqual(await checkInvariants(s), []);
  await assertNothingLeft(s);
  return s.windows();
}

// Swaps and an interruption of one of the windows, then `then`, before the
// trace ends. Returns the trace's lines since the interruption.
export async function interrupt(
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
export async function interrupted(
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

export const isWindow = (id: number): string =>
  `global.get_window_actors().map(a => a.meta_window).find(w => Number(w.get_id()) === ${id})`;

// Fails when `id` was drawn in place while its frame moved, in the lines of a
// grab, which moves the frame itself.
export function assertFollowed(lines: string[], id: number): void {
  const paints = parseTrace(lines).filter((e) => e.id === id && e.layer === "actor" && e.opacity > 0);
  const drawnAt = (e: (typeof paints)[number]): number => (e.at ?? e.drawn).x;
  const stuck = paints.filter(
    (e, i) => i > 0 && e.frame.x !== paints[i - 1].frame.x && drawnAt(e) === drawnAt(paints[i - 1]),
  );
  assert.ok(
    stuck.length < 3,
    `drawn in place as its frame moved: ${stuck.map((e) => `${drawnAt(e)} for ${e.frame.x}`).join(", ")}`,
  );
}
