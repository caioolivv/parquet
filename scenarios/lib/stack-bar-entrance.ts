// SPDX-License-Identifier: GPL-3.0-or-later

import { type Session, type WindowState } from "./session.js";
import { openInTurn } from "./steps.js";

// Hooked to the stage's after-paint: every bar drawn, itself or through a
// clone (the overview's, the workspace slide's), with how strongly, the
// faintest tab of one drawn itself, and how far that one is from the window.
export const PROBE = `(() => {
  const all = (a) => [a, ...a.get_children().flatMap(all)];
  const w = global.display.focus_window;
  const originalY = w.get_frame_rect().y;
  globalThis.__parquetEntrance = [];
  globalThis.__parquetEntranceId = global.stage.connect("after-paint", () => {
    const actors = all(global.stage);
    const bar = actors.find(c => c.name === "parquet-stack-bar" && c.is_mapped());
    const clones = actors.filter(c => c.constructor.$gtype.name === "ClutterClone" && c.is_mapped()
      && c.source?.name === "parquet-stack-strip").map(c => c.get_paint_opacity());
    const sample = { bar: bar ? bar.get_paint_opacity() : null, clones, tab: null, dx: 0, dw: 0, moved: false, waiting: false };
    if (bar) {
      const tabs = actors.filter(c => c.name?.startsWith("parquet-stack:") && c.is_mapped());
      if (tabs.length > 0) sample.tab = Math.min(...tabs.map(c => c.get_paint_opacity()));
      const a = w.get_compositor_private();
      const f = w.get_frame_rect(), b = w.get_buffer_rect();
      const ae = a.get_transformed_extents(), be = bar.get_transformed_extents();
      const sx = ae.get_width() / a.width;
      const sy = ae.get_height() / a.height;
      sample.waiting = a.opacity === 0;
      sample.moved = a.opacity > 0 && Math.abs(ae.get_y() + (f.y - b.y) * sy - originalY) >= 1;
      sample.dx = Math.round(be.get_x() - (ae.get_x() + (f.x - b.x) * sx));
      sample.dw = Math.round(be.get_width() - f.width * sx);
    }
    __parquetEntrance.push(sample);
  });
  return 0;
})()`;

export const STOP = `(() => {
  global.stage.disconnect(__parquetEntranceId);
  return __parquetEntrance;
})()`;

export type Sample = {
  bar: number | null;
  clones: number[];
  tab: number | null;
  dx: number;
  dw: number;
  moved: boolean;
  waiting: boolean;
};

export const STACK = ["Super_L", "Shift_L", "Alt_L", "l"];

// Two windows side by side, the first focused.
export async function pair(s: Session, flags: string[] = []): Promise<[WindowState, WindowState]> {
  const [a, b] = (await openInTurn(s, 2, flags)).sort((x, y) => x.title.localeCompare(y.title));
  await s.focus(a.title);
  await s.settled();
  return [a, b];
}
