// SPDX-License-Identifier: GPL-3.0-or-later

// Drives picking a window from the top bar's button, and the window that then
// asks what to do with it.

import type { Session } from "./session.js";

export const BUTTON = `Main.panel.statusArea["parquet"]`;

// The menu's item labels, opening it as a click would (which rebuilds it).
export function menuItems(s: Session): Promise<string[]> {
  return s.eval(`const m = ${BUTTON}.menu; if (!m.isOpen) m.open();
    m._getMenuItems().map(i => i.label?.text ?? "").filter(t => t !== "")`);
}

export async function choose(s: Session, label: string): Promise<void> {
  await s.waitFor(
    () => menuItems(s),
    (labels) => labels.includes(label),
    { what: `"${label}" in the menu` },
  );
  await s.eval(
    `${BUTTON}.menu._getMenuItems().find(i => i.label?.text === ${JSON.stringify(label)}).activate(null); 0`,
  );
}

// The stage's painted frames, counted from the first call on.
export function paints(s: Session): Promise<number> {
  return s.eval<number>(`if (global._pr70Paints === undefined) {
      global._pr70Paints = 0; global.stage.connect("after-paint", () => { global._pr70Paints += 1; });
    } global.stage.queue_redraw(); global._pr70Paints`);
}

export async function frames(s: Session, count: number): Promise<void> {
  const start = await paints(s);
  await s.waitFor(
    () => paints(s),
    (n) => n >= start + count,
    { what: `${count} frames` },
  );
}

// A click a few frames after the move, since a press sent right after it goes
// where the pointer was, outside the pick's grab (Session.click sends it at
// once). See docs/mutter.md, "Focus and keyboard grabs".
export async function slowClick(s: Session, x: number, y: number): Promise<void> {
  await s.pointTo(x, y);
  await frames(s, 3);
  await s.eval(`const C = imports.gi.Clutter, G = imports.gi.GLib;
    global._testPtr.notify_button(G.get_monotonic_time(), C.BUTTON_PRIMARY, C.ButtonState.PRESSED);
    global._testPtr.notify_button(G.get_monotonic_time(), C.BUTTON_PRIMARY, C.ButtonState.RELEASED); 0`);
}

// Picks what is drawn at (x, y).
export async function pick(s: Session, x: number, y: number): Promise<void> {
  const mark = s.logMark();
  await s.eval(`${BUTTON}.menu.close(); 0`);
  await choose(s, "Pick a Window…");
  await s.waitForLog(/picking a window/, mark);
  await slowClick(s, x, y);
  await s.waitForLog(/picked /, mark);
}

export type RuleWindow = { id: number; pid: number; focused: boolean };

export function ruleWindow(s: Session): Promise<RuleWindow | null> {
  return s.eval(`(() => {
    const w = global.get_window_actors().map(a => a.meta_window)
      .find(w => w?.get_wm_class() === "io.github.caioolivv.parquet.Rules");
    return w ? { id: w.get_id(), pid: w.get_pid(), focused: w === global.display.focus_window } : null;
  })()`);
}

// The window once it has the keyboard and has drawn what it shows.
export async function ruleWindowShown(s: Session): Promise<RuleWindow> {
  const shown = await s.waitFor(
    () => ruleWindow(s),
    (w) => w?.focused === true,
    { what: "the rule window to have focus", timeoutMs: 10_000 },
  );
  await s.settled();
  await frames(s, 5);
  return shown!;
}

export function running(s: Session, pid: number): Promise<boolean> {
  return s.eval(`imports.gi.GLib.file_test("/proc/${pid}", imports.gi.GLib.FileTest.EXISTS)`);
}

// Waits for the window of that process, and the process, to be gone.
export async function ruleWindowGone(s: Session, pid: number): Promise<void> {
  await s.waitFor(
    async () => (await ruleWindow(s))?.pid === pid || (await running(s, pid)),
    (left) => !left,
    { what: "the rule window gone" },
  );
}

// Presses the window's mnemonics in turn, then waits for it to go.
export async function answer(s: Session, window: RuleWindow, ...mnemonics: string[]): Promise<void> {
  for (const key of mnemonics) {
    await s.keys("Alt_L", key);
    await frames(s, 2);
  }
  await ruleWindowGone(s, window.pid);
}
