// SPDX-License-Identifier: GPL-3.0-or-later

// Shared checks for the focus-mode scenarios.

import assert from "node:assert/strict";

import type { Snapshot } from "../../src/model/DebugSnapshot.js";
import { checkInvariants } from "./invariants.js";
import type { Rect, Session, WindowState } from "./session.js";

export const toggle = (s: Session): Promise<void> => s.keys("Shift_L", "Super_L", "f");

export function overlaps(a: Rect, b: Rect): boolean {
  return a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;
}

// Whole pixels: the pointer goes to whole pixels, and a drag waits for it
// to be exactly there.
export function center(r: Rect): [number, number] {
  return [Math.round(r.x + r.width / 2), Math.round(r.y + r.height / 2)];
}

export async function waitForMode(s: Session, on: boolean): Promise<Snapshot> {
  return s.waitFor(
    () => s.snapshot(),
    (sn) => (sn.focusMode?.length ?? 0) === (on ? 1 : 0),
    {
      what: `focus mode ${on ? "on" : "off"}`,
    },
  );
}

export async function waitForCentered(s: Session, id: number): Promise<Snapshot> {
  return s.waitFor(
    () => s.snapshot(),
    (sn) => sn.focusMode?.[0]?.centered.id === id,
    {
      what: `window ${id} to be centered`,
    },
  );
}

// Waits for rest and checks what focus mode promises, beyond the invariants:
// the centered window is shown, every other one hidden, behind a thumbnail
// unless the strip is scrolled past it (the thumbnails shown are a run of
// the strip), and the thumbnails sit around it, inside the monitor.
export async function assertFocusMode(s: Session, centeredId: number): Promise<WindowState[]> {
  assert.deepEqual(await checkInvariants(s), [], "invariants");
  const ws = await s.settled();
  const snap = await s.snapshot();
  const mode = snap.focusMode?.[0];
  assert.ok(mode, "focus mode is on");
  assert.equal(mode.centered.id, centeredId, "the expected window is centered");
  const centered = ws.find((w) => w.id === centeredId)!;
  assert.ok(centered.actor?.visible, "the centered window is shown");
  const mon = (await s.monitors())[mode.monitor];
  const thumbs = await s.thumbnails();
  const strip = mode.thumbnails.map((t) => t.id);
  const shown = thumbs.map((t) => t.id).sort((a, b) => strip.indexOf(a) - strip.indexOf(b));
  const first = strip.indexOf(shown[0]);
  assert.ok(shown.length > 0 || strip.length === 0, "thumbnails shown");
  assert.deepEqual(
    shown,
    strip.slice(first, first + shown.length),
    "the thumbnails shown are a run of the strip",
  );
  for (const id of strip) {
    const w = ws.find((x) => x.id === id)!;
    assert.equal(w.actor?.visible, false, `${w.title} hidden`);
  }
  for (const t of thumbs) {
    const w = ws.find((x) => x.id === t.id)!;
    assert.equal(w.actor?.visible, false, `${w.title} hidden`);
    assert.ok(t.visible, `${w.title}'s thumbnail shown`);
    const [cx, cy] = center(t.rect);
    assert.ok(
      !overlaps({ x: cx, y: cy, width: 1, height: 1 }, centered.frame),
      `${w.title}'s thumbnail clear of the centered window`,
    );
    assert.ok(overlaps(t.rect, mon.workArea), `${w.title}'s thumbnail on the monitor`);
    assert.ok(t.rect.width < centered.frame.width / 2, `${w.title}'s thumbnail is small`);
    assert.ok(Math.abs(t.rect.width - t.rect.height) <= 1, `${w.title}'s thumbnail is square`);
    // The clone draws the whole buffer, including its invisible borders.
    // Measure the visible frame using the clone's actual scale along each axis.
    const drawn = await s.eval<{ width: number; height: number; slot: number; iconOff: number }>(`(() => {
      const box = global.window_group.get_children().find(c => c.name === "parquet-thumb:${t.id}");
      const clone = box.get_children()[0].get_children().find(c => c instanceof imports.gi.Clutter.Clone);
      const actor = clone.get_source();
      const frame = actor.meta_window.get_frame_rect();
      const icon = box.get_children()[0].get_children().find(c => c.has_style_class_name?.("icon-dropshadow"));
      const buffer = actor.meta_window.get_buffer_rect();
      const bottom = clone.y + (frame.y + frame.height - buffer.y) * clone.height / actor.height;
      return { width: clone.width * frame.width / actor.width,
        height: clone.height * frame.height / actor.height, slot: box.width,
        iconOff: icon ? icon.y + icon.height / 2 - bottom : null };
    })()`);
    const scale = drawn.slot / Math.max(w.frame.width, w.frame.height);
    assert.ok(Math.abs(drawn.width - w.frame.width * scale) <= 2, `${w.title}'s miniature width`);
    assert.ok(Math.abs(drawn.height - w.frame.height * scale) <= 2, `${w.title}'s miniature height`);
    assert.notEqual(drawn.iconOff, null, `${w.title}'s thumbnail has its icon`);
    assert.ok(Math.abs(drawn.iconOff) <= 2, `${w.title}'s icon on its picture's bottom (${drawn.iconOff})`);
  }
  // Directly below the centered window in the stack, so whatever covers it
  // (a dialog, a floating window) covers the thumbnails too, and the window
  // itself covers them once it maximizes.
  const order = await s.eval<string[]>(`global.window_group.get_children()
    .map(c => c.meta_window ? "w" + Number(c.meta_window.get_id()) : (c.name ?? ""))`);
  const at = order.indexOf(`w${centeredId}`);
  for (const t of thumbs) {
    const i = order.indexOf(`parquet-thumb:${t.id}`);
    assert.ok(i >= 0 && i < at, `thumbnail ${t.id} below the centered window (${i} vs ${at})`);
  }
  return ws;
}

// The thumbnail selected from the keyboard, or null; undefined on
// a build without the selection.
export async function selectedId(s: Session): Promise<number | null | undefined> {
  const mode = (await s.snapshot()).focusMode?.[0];
  if (!mode) return null;
  return mode.selected === undefined ? undefined : (mode.selected?.id ?? null);
}

// Who holds input: the shell's modal count and the stage's grab actor.
export function modalState(s: Session): Promise<{ count: number; grab: string | null }> {
  return s.eval(`({ count: Main.modalCount, grab: global.stage.get_grab_actor()?.name ?? null })`);
}
