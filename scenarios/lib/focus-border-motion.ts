// SPDX-License-Identifier: GPL-3.0-or-later

// Unlike the motion probe, sample even when the ring or the focused actor
// is hidden, since that is the close handoff defect.
export const CLOSE_PROBE = `(() => {
  globalThis.__closePaints = [];
  globalThis.__closePaintId = global.stage.connect("after-paint", () => {
    const holder = global.window_group.get_children().find(a => a.name === "parquet-focus-border");
    const ring = holder.get_first_child(), re = ring.get_transformed_extents();
    const w = global.display.focus_window;
    const a = w?.get_compositor_private();
    const rect = [re.get_x(), re.get_y(), re.get_width(), re.get_height()];
    let error = null;
    if (a && a.width > 0 && a.height > 0) {
      const ae = a.get_transformed_extents(), f = w.get_frame_rect(), b = w.get_buffer_rect();
      const sx = ae.get_width() / a.width, sy = ae.get_height() / a.height;
      const expected = [
        ae.get_x() + (f.x - b.x - 3) * sx, ae.get_y() + (f.y - b.y - 3) * sy,
        (f.width + 6) * sx, (f.height + 6) * sy,
      ];
      error = Math.max(...rect.map((v, i) => Math.abs(v - expected[i])));
    }
    __closePaints.push({
      focus: w ? Number(w.get_id()) : null,
      mapped: ring.is_mapped(),
      opacity: ring.get_paint_opacity(),
      rect,
      error,
      held: !!a?.visible && a.opacity === 0 &&
        global.window_group.get_children().some(c => c.name === "parquet-clone:" + w.get_id()),
    });
  });
  return 0;
})()`;

export const CLOSE_STOP = "global.stage.disconnect(__closePaintId); __closePaints";

export type CloseSample = {
  focus: number | null;
  mapped: boolean;
  opacity: number;
  rect: number[];
  error: number | null;
  held: boolean;
};
