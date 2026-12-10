// SPDX-License-Identifier: GPL-3.0-or-later

import Clutter from "gi://Clutter";
import Cogl from "gi://Cogl";
import GObject from "gi://GObject";

// Rounds the corners of a window clone (PR-57's thumbnails). Applied to a
// Clutter.Clone of a window actor, whose texture is the window's whole buffer,
// client-side shadows included: everything outside the window's frame is cut
// away, and the frame's corners are rounded with a one-pixel soft edge.
//
// Every length is in the clone's own (unscaled) pixels, which are the
// buffer's: the effect paints the clone offscreen at its own size, before the
// clone's scale is applied.
const RoundedClipEffect = GObject.registerClass(
  { GTypeName: "GnomeTilingRoundedClipEffect" },
  class RoundedClipEffect extends Clutter.ShaderEffect {
    vfunc_get_static_snippet(): unknown {
      return Cogl.Snippet.new(
        Cogl.SnippetHook.FRAGMENT,
        "uniform vec2 size; uniform vec4 rect; uniform float radius;",
        `vec2 p = cogl_tex_coord0_in.st * size;
        float a = 1.0;
        if (p.x < rect.x || p.y < rect.y || p.x > rect.z || p.y > rect.w) {
          a = 0.0;
        } else {
          vec2 q = min(p - rect.xy, rect.zw - p);
          if (q.x < radius && q.y < radius) {
            a = 1.0 - smoothstep(radius - 1.5, radius + 0.5, distance(q, vec2(radius)));
          }
        }
        cogl_color_out *= a;`,
      );
    }
  },
);

export interface RoundedClip {
  // `size` is the clone's own size; `rect` the frame within it, as
  // [left, top, right, bottom]; `radius` the corner radius.
  update(size: [number, number], rect: [number, number, number, number], radius: number): void;
}

export function makeRoundedClip(): { effect: unknown; clip: RoundedClip } {
  const effect = new RoundedClipEffect();
  return {
    effect,
    clip: {
      update(size, rect, radius): void {
        effect.set_uniform_float("size", 2, size);
        effect.set_uniform_float("rect", 4, rect);
        effect.set_uniform_float("radius", 1, [radius]);
        effect.queue_repaint();
      },
    },
  };
}
