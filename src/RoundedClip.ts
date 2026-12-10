// SPDX-License-Identifier: GPL-3.0-or-later

import Clutter, { type ClutterPaintContext, type ClutterPaintNode, type CoglFramebuffer, type Effect, type GrapheneMatrix } from "gi://Clutter";
import Cogl, { type CoglOffscreen, type CoglPipeline } from "gi://Cogl";
import GObject from "gi://GObject";
import Graphene from "gi://Graphene";

// Rounds the corners of a window clone (PR-57's thumbnails, and the stills
// that stand in for them as the mode ends). Everything outside the window's
// frame (client-side shadows) is cut away, and the frame's corners are
// rounded with a one-pixel soft edge.
//
// Not a Clutter.ShaderEffect, the obvious way. An offscreen effect renders
// its actor into a buffer at the actor's size times its resource scale, and
// that buffer is then resampled onto the screen. At a fractional scale
// (150%, 166%) the buffer's pixels do not fall on the screen's, and the
// whole thumbnail, corners and content, is smeared by up to a pixel
// (mutter#2214, gnome-shell#7903). This effect renders the actor into a
// buffer at the density it is actually drawn at, shifted so the buffer's
// pixels fall on the framebuffer's, and draws it back one texel per pixel,
// rounding as it goes. The approach, including reading the density from
// the framebuffer's transform, is that of the sharp mode of the Rounded
// Window Corners extension (https://github.com/ztrahmet/rounded-window-corners,
// GPL-3.0-or-later), with credit to its authors; written anew here.
//
// The actor is rendered again only when it changed (the window drew a new
// frame, the clone was resized) or where it lands did; otherwise the buffer
// is drawn as it is. A buffer is the thumbnail's size on screen.
//
// Lengths given to update() are in the actor's own units.

// fboMap maps the buffer's texture coordinates to actor units: its origin
// and its size. texel is one framebuffer pixel in actor units, the width of
// the soft edge.
const DECLARATIONS = "uniform vec4 fboMap; uniform vec4 rect; uniform float radius; uniform float texel;";
const CODE = `
  vec2 p = fboMap.xy + cogl_tex_coord0_in.st * fboMap.zw;
  float a = 1.0;
  if (p.x < rect.x || p.y < rect.y || p.x > rect.z || p.y > rect.w) {
    a = 0.0;
  } else {
    vec2 q = min(p - rect.xy, rect.zw - p);
    if (q.x < radius && q.y < radius) {
      a = clamp((radius - distance(q, vec2(radius))) / texel + 0.5, 0.0, 1.0);
    }
  }
  cogl_color_out *= a;`;

// How close to a whole pixel a projected coordinate counts as one.
const EPSILON = 1e-3;

type EffectActor = NonNullable<ReturnType<Effect["get_actor"]>>;

// Where the buffer is drawn, and at what density.
interface Place {
  // Framebuffer pixels per actor unit.
  densityX: number;
  densityY: number;
  // How far past the framebuffer's pixel grid the actor's origin falls, in
  // pixels: the buffer is rendered shifted by as much, so its pixels fall
  // on the framebuffer's.
  shiftX: number;
  shiftY: number;
  // The buffer's pixels in use.
  width: number;
  height: number;
}

function samePlace(a: Place | null, b: Place): boolean {
  return a !== null && a.densityX === b.densityX && a.densityY === b.densityY && a.shiftX === b.shiftX &&
    a.shiftY === b.shiftY && a.width === b.width && a.height === b.height;
}

// One snippet for every thumbnail, so Cogl builds one program.
let sharedSnippet: unknown = null;
function snippet(): unknown {
  sharedSnippet ??= Cogl.Snippet.new(Cogl.SnippetHook.FRAGMENT, DECLARATIONS, CODE);
  return sharedSnippet;
}

const SharpRoundedClipEffect = GObject.registerClass(
  { GTypeName: "GnomeTilingSharpRoundedClipEffect" },
  class SharpRoundedClipEffect extends Clutter.Effect {
    private pipeline: CoglPipeline | null = null;
    private readonly locations = new Map<string, number>();
    private readonly uniforms = new Map<string, number[]>([["rect", [0, 0, 0, 0]], ["radius", [0]]]);
    private offscreen: CoglOffscreen | null = null;
    // The buffer's allocated size, at least the place's.
    private size: [number, number] = [0, 0];
    private place: Place | null = null;
    private stale = true;
    // The transform the last place was read from, to skip reading it again.
    private last: { framebuffer: CoglFramebuffer; modelview: GrapheneMatrix; place: Place } | null = null;
    private readonly box = new Clutter.ActorBox();
    private readonly color = new Cogl.Color();
    private readonly point = new Graphene.Vec4();

    update(rect: [number, number, number, number], radius: number): void {
      this.uniform("rect", rect);
      this.uniform("radius", [radius]);
      this.queue_repaint();
    }

    vfunc_set_actor(actor: unknown): void {
      this.pipeline = null;
      this.locations.clear();
      this.offscreen = null;
      this.size = [0, 0];
      this.place = null;
      this.last = null;
      this.stale = true;
      super.vfunc_set_actor(actor);
    }

    vfunc_paint(node: ClutterPaintNode, context: ClutterPaintContext, flags: number): void {
      const actor = this.get_actor();
      if (!actor) return;
      const dirty = (flags & Clutter.EffectPaintFlags.ACTOR_DIRTY) !== 0;
      if (dirty) this.stale = true;
      const place = this.placement(context.get_framebuffer(), actor, dirty);
      const pipeline = this.ensurePipeline(actor);
      if (!samePlace(this.place, place) || !this.offscreen) {
        this.fit(actor, pipeline, place);
        this.stale = true;
      }
      if (this.stale && this.offscreen) {
        // The layer clears the buffer, then renders the actor's own paint
        // (the clone) into it.
        const layer = Clutter.LayerNode.new_to_framebuffer(this.offscreen, pipeline);
        node.add_child(layer);
        layer.add_child(Clutter.ActorNode.new(actor, 255));
        this.stale = false;
      }
      this.uniform("texel", [2 / (place.densityX + place.densityY)]);
      const opacity = actor.get_paint_opacity() / 255;
      this.color.init_from_4f(opacity, opacity, opacity, opacity);
      pipeline.set_color(this.color);
      const draw = Clutter.PipelineNode.new(pipeline);
      node.add_child(draw);
      draw.add_texture_rectangle(this.box, 0, 0, place.width / this.size[0], place.height / this.size[1]);
    }

    // Where the actor lands in the framebuffer, read from the transform it
    // is painted through. A clean paint through the same transform keeps
    // the last place.
    private placement(framebuffer: CoglFramebuffer, actor: EffectActor, dirty: boolean): Place {
      const modelview = framebuffer.get_modelview_matrix();
      const last = this.last;
      if (!dirty && last && last.framebuffer === framebuffer && last.modelview.equal_fast(modelview)) return last.place;

      const transform = modelview.multiply(framebuffer.get_projection_matrix());
      const viewport = framebuffer.get_viewport4fv();
      const [ox, oy] = this.project(transform, viewport, 0, 0);
      const [rx, ry] = this.project(transform, viewport, 100, 0);
      const [dx, dy] = this.project(transform, viewport, 0, 100);
      const scaleX = (rx - ox) / 100;
      const scaleY = (dy - oy) / 100;
      // Rotated or mirrored, no pixel lines up: render at the resource scale.
      const aligned = Math.abs(ry - oy) < 0.01 && Math.abs(dx - ox) < 0.01 && scaleX > 0 && scaleY > 0;
      const resource = actor.get_resource_scale();
      const densityX = aligned ? scaleX : resource;
      const densityY = aligned ? scaleY : resource;
      const place: Place = {
        densityX,
        densityY,
        shiftX: aligned ? Math.max(0, ox - Math.floor(ox + EPSILON)) : 0,
        shiftY: aligned ? Math.max(0, oy - Math.floor(oy + EPSILON)) : 0,
        // A pixel more each way, for the shift and a partial last pixel.
        width: Math.ceil(actor.width * densityX - EPSILON) + 2,
        height: Math.ceil(actor.height * densityY - EPSILON) + 2,
      };
      this.last = { framebuffer, modelview, place };
      return place;
    }

    // An actor-local point in framebuffer pixels.
    private project(transform: GrapheneMatrix, [vx, vy, vw, vh]: [number, number, number, number], x: number, y: number): [number, number] {
      const p = transform.transform_vec4(this.point.init(x, y, 0, 1));
      const w = p.get_w();
      return [(p.get_x() / w / 2 + 0.5) * vw + vx, (0.5 - p.get_y() / w / 2) * vh + vy];
    }

    private ensurePipeline(actor: EffectActor): CoglPipeline {
      if (this.pipeline) return this.pipeline;
      const pipeline = Cogl.Pipeline.new(actor.get_context().get_backend().get_cogl_context());
      pipeline.add_snippet(snippet());
      pipeline.set_layer_filters(0, Cogl.PipelineFilter.LINEAR, Cogl.PipelineFilter.LINEAR);
      this.pipeline = pipeline;
      this.locations.clear();
      for (const [name, values] of this.uniforms) this.uniform(name, values);
      return pipeline;
    }

    // Sizes the buffer for `place`, reallocating only when it no longer fits
    // or is far too big (a hover resizes the clone every frame), and points
    // the rendering into it and the drawing out of it there.
    private fit(actor: EffectActor, pipeline: CoglPipeline, place: Place): void {
      this.place = place;
      const [w, h] = this.size;
      const fits = w >= place.width && h >= place.height && w <= place.width * 2 && h <= place.height * 2;
      if (!fits || !this.offscreen) {
        this.size = [Math.ceil(place.width * 1.25), Math.ceil(place.height * 1.25)];
        const cogl = actor.get_context().get_backend().get_cogl_context();
        const offscreen = Cogl.Offscreen.new_with_texture(Cogl.Texture2D.new_with_size(cogl, this.size[0], this.size[1]));
        offscreen.allocate();
        offscreen.orthographic(0, 0, this.size[0], this.size[1], -1, 1);
        pipeline.set_layer_texture(0, offscreen.get_texture());
        this.offscreen = offscreen;
      }
      const { densityX, densityY, shiftX, shiftY } = place;
      const modelview = new Graphene.Matrix().init_scale(densityX, densityY, 1);
      modelview.translate(new Graphene.Point3D({ x: shiftX, y: shiftY, z: 0 }));
      this.offscreen.set_modelview_matrix(modelview);
      const left = -shiftX / densityX;
      const top = -shiftY / densityY;
      this.uniform("fboMap", [left, top, this.size[0] / densityX, this.size[1] / densityY]);
      this.box.init(left, top, left + place.width / densityX, top + place.height / densityY);
    }

    // Records a uniform, and sets it on the pipeline once there is one.
    private uniform(name: string, values: number[]): void {
      this.uniforms.set(name, values);
      const pipeline = this.pipeline;
      if (!pipeline) return;
      let location = this.locations.get(name);
      if (location === undefined) {
        location = pipeline.get_uniform_location(name);
        this.locations.set(name, location);
      }
      pipeline.set_uniform_float(location, values.length, 1, values);
    }
  },
);

export interface RoundedClip {
  // `rect` is the window's frame within the actor, as [left, top, right,
  // bottom]; `radius` the corner radius. Both in actor units.
  update(rect: [number, number, number, number], radius: number): void;
}

export function makeRoundedClip(): { effect: unknown; clip: RoundedClip } {
  const effect = new SharpRoundedClipEffect();
  return { effect, clip: { update: (rect, radius): void => effect.update(rect, radius) } };
}
