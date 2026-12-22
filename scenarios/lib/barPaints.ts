// SPDX-License-Identifier: GPL-3.0-or-later

// Samples, at every paint, the focused window's stack bar and focus border.

// Hooked to the stage's after-paint: where the bar is drawn against where the
// stack's shown window is, that is its actor's transform applied to its frame,
// or while the actor is at opacity 0 the snapshot standing in for it.
export const PROBE = `(() => {
  const w = global.display.focus_window;
  const sample = () => {
    const a = w.get_compositor_private();
    const group = global.window_group;
    const holders = group.get_children().filter(c => c.name === "parquet-stack-strip");
    const bar = holders.flatMap(h => h.get_children()).find(c => c.name === "parquet-stack-bar");
    const f = w.get_frame_rect(), b = w.get_buffer_rect();
    const ae = a.get_transformed_extents();
    const sx = ae.get_width() / a.width, sy = ae.get_height() / a.height;
    const clone = a.opacity === 0 && group.get_children().find(c => c.name === "parquet-clone:" + w.get_id());
    const ce = clone && clone.get_transformed_extents();
    const win = ce
      ? { x: ce.get_x(), y: ce.get_y(), width: ce.get_width() }
      : { x: ae.get_x() + (f.x - b.x) * sx, y: ae.get_y() + (f.y - b.y) * sy, width: f.width * sx };
    const moving = a.opacity === 0 || a.translation_x !== 0 || a.translation_y !== 0 || sx !== 1 || sy !== 1;
    const ring = group.get_children().find(c => c.name === "parquet-focus-border").get_first_child();
    const re = ring.get_transformed_extents();
    const border = ring.is_mapped()
      ? [re.get_x() - win.x, re.get_y() - win.y, re.get_width() - win.width].map(Math.round)
      : null;
    if (!bar || !bar.is_mapped() || bar.get_parent().opacity === 0) return { shown: false, moving, border };
    const be = bar.get_transformed_extents();
    const all = (c) => [c, ...c.get_children().flatMap(all)];
    const drawn = all(group).filter(c => c.is_mapped() && c.get_paint_opacity() > 0);
    const tabs = drawn.filter(c => c.name?.startsWith("parquet-stack:"));
    return {
      shown: true,
      moving,
      border,
      dx: Math.round(be.get_x() - win.x),
      dy: Math.round(be.get_y() - win.y),
      dw: Math.round(be.get_width() - win.width),
      height: Math.round(be.get_height()),
      // How many bars and tabs are drawn, how faint the faintest tab is, and
      // whether anything stretches the bar's text.
      bars: drawn.filter(c => c.name === "parquet-stack-bar").length,
      tabs: tabs.length,
      opacity: Math.min(...tabs.map(c => c.get_paint_opacity())),
      stretched: Math.abs(be.get_width() / bar.width - 1) > 0.01,
    };
  };
  globalThis.__parquetBarPaints = { rest: sample(), paints: [] };
  globalThis.__parquetBarPaintsId = global.stage.connect("after-paint", () => {
    __parquetBarPaints.paints.push(sample());
  });
  return 0;
})()`;

export const STOP = `(() => {
  global.stage.disconnect(__parquetBarPaintsId);
  return __parquetBarPaints;
})()`;

export type Sample = {
  shown: boolean;
  moving: boolean;
  dx: number;
  dy: number;
  dw: number;
  height: number;
  bars: number;
  tabs: number;
  opacity: number;
  stretched: boolean;
  // The focus border's left, top and width against the window's.
  border: number[] | null;
};
