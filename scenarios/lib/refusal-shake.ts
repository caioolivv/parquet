// SPDX-License-Identifier: GPL-3.0-or-later

import assert from "node:assert/strict";

import { shapeOf, short, treeOn } from "./assert.js";
import { type Session, type WindowState } from "./session.js";

export type Sample = { ms: number; x: number; y: number; border: number | null; bar: number };

export const actorOf = (id: number): string =>
  `global.get_window_actors().find(a => Number(a.meta_window.get_id()) === ${id})`;

export async function probe(s: Session, id: number): Promise<void> {
  await s.eval(`(() => {
    const actor = ${actorOf(id)};
    const children = global.window_group.get_children();
    const border = children.find(a => a.name === "parquet-focus-border");
    const bar = children.find(a => a.name === "parquet-stack-strip")
      ?.get_children().find(a => a.name === "parquet-stack-bar");
    // How far the bar is drawn from the window, against where it stood at rest.
    const apart = () => bar.get_transformed_position()[0] - actor.get_transformed_position()[0];
    const rest = bar ? apart() : 0;
    const now = () => imports.gi.GLib.get_monotonic_time() / 1000;
    const start = now();
    globalThis.shakeSamples = [];
    globalThis.shakeProbeId = global.stage.connect("after-paint", () => {
      // A maximized or full screen window has no border drawn to follow it.
      shakeSamples.push({ ms: now() - start, x: actor.translation_x, y: actor.translation_y,
        border: border?.visible ? border.translation_x : null, bar: bar ? actor.translation_x + apart() - rest : 0 });
    });
    return 0;
  })()`);
}

export async function stopProbe(s: Session): Promise<Sample[]> {
  return s.eval<Sample[]>("global.stage.disconnect(shakeProbeId); shakeSamples");
}

export function assertStill(samples: Sample[], why: string): void {
  assert.ok(
    samples.every((p) => p.x === 0),
    why,
  );
}

export async function atRest(s: Session): Promise<void> {
  await s.settled();
  await s.waitFor(
    () => s.cost(),
    (c) => c.report?.pending === 0,
    { what: "no work armed after shaking" },
  );
}

export const shakesSince = (s: Session, mark: number): string[] =>
  s.logSince(mark).filter((l) => /shake test-window/.test(l));

// Runs `action` in the shell while the window is mid-shake, and returns the
// window's offset just before and just after it.
export async function interrupt(
  s: Session,
  id: number,
  chord: string[],
  action: string,
): Promise<{ before: number; after: number }> {
  await s.eval(`(() => {
    const actor = ${actorOf(id)};
    const GLib = imports.gi.GLib;
    globalThis.shakeCut = null;
    GLib.timeout_add(GLib.PRIORITY_DEFAULT, 3, () => {
      const before = actor.translation_x;
      if (Math.abs(before) <= 1) return true;
      ${action};
      shakeCut = { before, after: actor.translation_x };
      return false;
    });
    return 0;
  })()`);
  await s.keys(...chord);
  return (await s.waitFor(
    () => s.eval<{ before: number; after: number } | null>("shakeCut"),
    (v) => v !== null,
    { what: "a shake to interrupt" },
  ))!;
}

// Records whether the window shook, and its offset as it is next moved or
// resized.
export async function watchMove(s: Session, id: number): Promise<void> {
  await s.eval(`(() => {
    const actor = ${actorOf(id)};
    const w = actor.meta_window;
    globalThis.shakeMove = { shook: false, atMove: null };
    const paint = global.stage.connect("after-paint", () => {
      if (Math.abs(actor.translation_x) > 1) shakeMove.shook = true;
    });
    const moved = () => {
      shakeMove.atMove = actor.translation_x;
      ids.forEach(i => w.disconnect(i));
      global.stage.disconnect(paint);
    };
    const ids = [w.connect("position-changed", moved), w.connect("size-changed", moved)];
    return 0;
  })()`);
}

export const UNSTACK = ["Super_L", "Shift_L", "Alt_L", "l"];

export const STACK_LEFT = ["Super_L", "Shift_L", "Alt_L", "h"];

// w1, too tall for half the screen, beside w2 over w3.
export async function openTallBesideTwo(s: Session): Promise<WindowState[]> {
  s.spawn("1", "0", "1", "--min-height", "980");
  await s.waitForWindows(1);
  for (let i = 2; i <= 3; i++) {
    await s.settled();
    s.spawn("1", "0", "1", "--first-index", String(i));
    await s.waitForWindows(i);
  }
  const ws = (await s.settled()).sort((a, b) => a.title.localeCompare(b.title));
  await s.waitFor(
    async () => shapeOf(treeOn(await s.snapshot(), 0), short),
    (v) => v.replace("*", "") === "V(w1, H(w2, w3))",
  );
  return ws;
}
