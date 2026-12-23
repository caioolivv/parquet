// SPDX-License-Identifier: GPL-3.0-or-later

import assert from "node:assert/strict";

import { rect } from "./assert.js";
import { type Session, type WindowState } from "./session.js";
import { type TraceEntry } from "./trace.js";

export async function autoMaximizeOff(s: Session): Promise<void> {
  await s.eval(
    `new imports.gi.Gio.Settings({schema_id: "org.gnome.mutter"}).set_boolean("auto-maximize", false); 0`,
  );
}

export async function byId(s: Session, id: number): Promise<WindowState> {
  const w = (await s.windows()).find((x) => x.id === id);
  if (!w) throw new Error(`window ${id} gone`);
  return w;
}

// A plain window, then a second one its client maximizes once mapped: tiled
// on the right half first, so the right half is its restore rect.
export async function maximizedBesideAnother(s: Session): Promise<{ other: WindowState; win: WindowState }> {
  s.spawn("1", "0", "1");
  const [other] = await s.waitForWindows(1, "test-window");
  await s.settled();
  s.spawn("--dialog", "toplevel", "--maximize-at", "300", "--dialog-at", "600000");
  const [win] = await s.waitForWindows(1, "test-dialog parent");
  await s.waitFor(
    () => byId(s, win.id),
    (w) => w.maximized,
    { what: "the window maximized" },
  );
  await s.settled();
  return { other, win };
}

export const describe = (e: TraceEntry): string =>
  `${e.ms}ms #${e.paint}: ${e.layer} ${rect(e.at ?? e.drawn)} op=${e.opacity}`;

// Nothing of the shell's size-change effect, or our skip of one, is left on
// the window: not pending, not running, no snapshot, not skipped (a skip left
// behind would eat its next close or minimize animation).
export async function assertShellEffectsClear(s: Session, id: number): Promise<void> {
  const left = await s.eval<string[]>(`
    const a = global.get_window_actors().find(a => Number(a.meta_window.get_id()) === ${id});
    const wm = Main.wm, out = [];
    if (!a) throw new Error("no actor for ${id}");
    if (wm._resizePending?.has(a)) out.push("resize pending");
    if (wm._resizing?.has(a)) out.push("resizing");
    if (wm._skippedActors?.has(a)) out.push("skipped");
    if (a.__animationInfo !== undefined) out.push("animationInfo");
    out`);
  assert.deepEqual(left, [], "shell size-change state left on the window");
}
