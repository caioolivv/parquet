// SPDX-License-Identifier: GPL-3.0-or-later

import GLib from "gi://GLib";
import Clutter, { type ClutterClone, type ClutterTimeline } from "gi://Clutter";
import Pango from "gi://Pango";
import Shell from "gi://Shell";
import St, { type StLabel, type StWidget } from "gi://St";
import { readAccentHex } from "./Accent.js";
import { scaledMs } from "./AnimationSpeed.js";
import type { Logger } from "./Logger.js";
import { work } from "./Stats.js";
import { makeRoundedClip, type RoundedClip } from "./RoundedClip.js";
import type { MetaWindow, MetaWindowActor, WorkAreaRect } from "./types.js";
import { drawnFrame } from "./VisualFrame.js";

// One live thumbnail of a window: a Clutter.Clone of its actor, with rounded
// corners, a drop shadow and its app's icon on the bottom edge, growing a
// little and showing its title and a close button under the pointer, as the
// overview's previews do. Focus mode's strip (PR-57) is made of these; the
// strip that owns one decides its slot, its selection and whether its window
// is hidden (WindowHider), which a thumbnail never does itself.
//
// The thumbnails are inspired by MosaicWM's miniatures
// (https://github.com/CleoMenezesJr/MosaicWM); no code is taken from it.

export type Actor = MetaWindowActor & {
  visible: boolean;
  width: number;
  height: number;
  show(): void;
  hide(): void;
};

// How a strip's thumbnails look, which depends on how large they are.
export interface ThumbnailStyle {
  // The icon's side, as a share of the slot's shorter side, within bounds.
  iconShare: number;
  iconMinPx: number;
  iconMaxPx: number;
  cornerRadiusPx: number;
  // How much a thumbnail grows under the pointer or selected.
  hoverScale: number;
  // Between the caption or close button and the clone's edge.
  insetPx: number;
  // The box's actor name, before the window's id: how the scenario tests
  // find a strip's thumbnails.
  namePrefix: string;
}

const SHADOW = "0 6px 18px rgba(0, 0, 0, 0.55)";
// The keyboard selection's border (PR-57c).
export const SELECTION_BORDER_PX = 4;
const HOVER_MS = 150;
// How long a thumbnail takes to fly between its window and its slot.
const ANIMATION_MS = 200;
// How long a thumbnail fades in or out where it is. Entering and leaving
// focus mode (PR-57c): the windows going to the strip fade out where they
// are and their thumbnails fade in at their slots, growing from
// APPEAR_SCALE; leaving, the thumbnails fade out the same way and each
// window fades in at its tile. Nothing flies across the screen: only the
// centred window moves, as any tiled window does.
export const FADE_MS = 150;
export const APPEAR_SCALE = 0.85;

export interface ThumbnailHooks {
  animationsEnabled(): boolean;
  // Whether the strip's keyboard selection is on this thumbnail, and
  // whether the pointer is over it while it is.
  selection(thumb: Thumbnail): { selected: boolean; pointed: boolean };
  // A scroll over the thumbnail.
  scroll(event: unknown): boolean;
}

export function iconSize(style: ThumbnailStyle, size: number): number {
  return Math.round(Math.min(style.iconMaxPx, Math.max(style.iconMinPx, size * style.iconShare)));
}

// How far the icon of a thumbnail `size` pixels across hangs below it, for
// the layout to leave room for.
export function iconOverhangFor(style: ThumbnailStyle, size: number): number {
  return Math.ceil(iconSize(style, size) / 2);
}

export function isDestroyed(actor: { is_destroyed?(): boolean }): boolean {
  return actor.is_destroyed?.() === true;
}

export function copyRect(r: WorkAreaRect): WorkAreaRect {
  return { x: r.x, y: r.y, width: r.width, height: r.height };
}

export function frameOf(window: MetaWindow): WorkAreaRect | null {
  const frame = window.get_frame_rect?.() ?? window.get_frame?.();
  return frame ? copyRect(frame) : null;
}

export function bufferOf(window: MetaWindow, frame: WorkAreaRect): WorkAreaRect {
  const buffer = window.get_buffer_rect?.();
  return buffer ? copyRect(buffer) : frame;
}

// Where the window is drawn now, its own animation included.
export function drawnNow(actor: Actor, frame: WorkAreaRect, buffer: WorkAreaRect): WorkAreaRect {
  return drawnFrame(frame, buffer, {
    translationX: actor.translation_x ?? 0,
    translationY: actor.translation_y ?? 0,
    scaleX: actor.scale_x ?? 1,
    scaleY: actor.scale_y ?? 1,
  });
}

export class Thumbnail {
  readonly window: MetaWindow;
  readonly actor: Actor;
  // The slot's size times `zoom`, which takes the pointer. Moving it moves
  // the whole thumbnail; a thumbnail never transforms the window actor
  // itself. It is never scaled: in flight it is laid out at the size it is
  // drawn, so the corners, shadow and icon keep their own size.
  readonly box: StWidget;
  // Everything drawn, at the box's size, scaled about its centre on hover:
  // the shadow, the clone, the icon, the caption and the close button.
  readonly content: StWidget;
  readonly close: StWidget;
  // The slot it is in, or flying to.
  slot: WorkAreaRect;
  // How far the thumbnail's own look (rounded corners, shadow, icon) has
  // come in, 0 to 1: a window becoming a thumbnail takes it on in flight
  // rather than at once.
  decor = 1;

  private readonly style: ThumbnailStyle;
  private readonly hooks: ThumbnailHooks;
  private readonly log: Logger;
  private readonly shadow: StWidget;
  private readonly clone: ClutterClone;
  private readonly clip: RoundedClip | null;
  private readonly icon: StWidget | null;
  private readonly caption: StLabel;
  // The keyboard selection's border, over the clone's rect.
  private readonly selectionBorder: StWidget;
  // The clone's corner radius, which the selection border follows.
  private radius = 0;
  // How much smaller than its window the clone draws it. The clone is
  // sized to that, not scaled to it (see layout).
  private cloneScale = 1;
  // The slot's size, which the icon is sized for.
  private slotW: number;
  private slotH: number;
  // The box's size as a multiple of the slot's: 1 in the slot, larger while
  // it flies in from where the window was drawn.
  private zoom = 1;
  private flight: ClutterTimeline | null = null;
  // The frame and buffer rects the clone was fitted to.
  private frame: WorkAreaRect;
  private buffer: WorkAreaRect;
  private signals: Array<{ target: { disconnect(id: number): void }; id: number }> = [];

  // A thumbnail of `window` for `slot`, added to the window group but not
  // placed: the caller puts it in its slot (placeInSlot) or where the window
  // is drawn (flyInFromWindow). Null when the window has no actor or frame.
  static create(
    window: MetaWindow,
    slot: WorkAreaRect,
    style: ThumbnailStyle,
    hooks: ThumbnailHooks,
    log: Logger,
  ): Thumbnail | null {
    const actor = window.get_compositor_private?.() as Actor | null;
    const frame = frameOf(window);
    if (!actor || isDestroyed(actor) || !frame) return null;
    return new Thumbnail(window, actor, frame, slot, style, hooks, log);
  }

  private constructor(
    window: MetaWindow,
    actor: Actor,
    frame: WorkAreaRect,
    slot: WorkAreaRect,
    style: ThumbnailStyle,
    hooks: ThumbnailHooks,
    log: Logger,
  ) {
    this.window = window;
    this.actor = actor;
    this.frame = frame;
    this.buffer = bufferOf(window, frame);
    this.style = style;
    this.hooks = hooks;
    this.log = log;
    this.slot = copyRect(slot);
    this.slotW = Math.max(1, slot.width);
    this.slotH = Math.max(1, slot.height);
    const id = Number(window.get_id?.() ?? -1);

    const box = new St.Widget({ reactive: true, track_hover: true, name: `${style.namePrefix}${id}` });
    box.set_size(this.slotW, this.slotH);
    const content = new St.Widget();
    content.set_size(this.slotW, this.slotH);
    content.set_pivot_point(0.5, 0.5);
    box.add_child(content);

    const shadow = new St.Widget();
    content.add_child(shadow);
    const clone = new Clutter.Clone({ source: actor });
    clone.set_pivot_point(0, 0);
    content.add_child(clone);
    // Added before the icon, so the border is drawn over the clone and under
    // the icon, the caption and the close button.
    const selection = new St.Widget();
    selection.visible = false;
    let clip: RoundedClip | null = null;
    try {
      const rounded = makeRoundedClip();
      clone.add_effect_with_name("parquet-rounded", rounded.effect);
      clip = rounded.clip;
    } catch (e) {
      // Square corners, then: the shadow still sets it apart.
      log.warn("rounded corners unavailable: %s", String(e));
    }
    content.add_child(selection);
    const icon = this.makeIcon();
    if (icon) content.add_child(icon);
    const caption = new St.Label({ style_class: "window-caption", text: window.get_title?.() ?? "" });
    caption.clutter_text.single_line_mode = true;
    caption.clutter_text.ellipsize = Pango.EllipsizeMode.END;
    caption.visible = false;
    content.add_child(caption);
    const close = new St.Button({ style_class: "window-close", icon_name: "preview-close-symbolic" });
    close.visible = false;
    content.add_child(close);

    global.window_group.add_child(box);

    this.box = box;
    this.content = content;
    this.shadow = shadow;
    this.clone = clone;
    this.clip = clip;
    this.icon = icon;
    this.caption = caption;
    this.close = close;
    this.selectionBorder = selection;
    this.connectSignals();
  }

  // Starts in its slot, looking like a thumbnail.
  placeInSlot(): void {
    this.layout();
    this.box.set_position(this.slot.x, this.slot.y);
  }

  // Starts exactly where the window is drawn now, still looking like a
  // window, to fly to its slot from there (moveTo).
  flyInFromWindow(): void {
    if (this.hooks.animationsEnabled()) this.decor = 0;
    this.layout();
    this.setDrawnAt(drawnNow(this.actor, this.frame, this.buffer));
  }

  private connectSignals(): void {
    const { box, close, window, actor, caption } = this;
    const activate = (event: unknown): boolean => {
      // St.Button takes its clicks through a gesture, which leaves the press
      // to bubble up here: a press on the close button is the button's.
      const target = global.stage.get_event_actor?.(event) ?? null;
      if (target !== null ? close.contains(target) : close.hover) return Clutter.EVENT_PROPAGATE;
      // Focus is the one way a thumbnail is chosen: clicking only focuses
      // its window, and the Coordinator's focus handler does the rest, as it
      // does for Alt+Tab, the dock, or an app activating itself.
      window.activate?.(global.get_current_time());
      return Clutter.EVENT_STOP;
    };
    this.signals.push({
      target: box,
      id: box.connect("button-press-event", (_actor: unknown, event: unknown) => activate(event)),
    });
    this.signals.push({
      target: box,
      id: box.connect("touch-event", (_actor: unknown, event: unknown) => {
        const type = (event as { type?(): number }).type?.();
        return type === Clutter.EventType.TOUCH_BEGIN ? activate(event) : Clutter.EVENT_PROPAGATE;
      }),
    });
    this.signals.push({
      target: close,
      id: close.connect("clicked", () => {
        this.log.debug("close %s from its thumbnail", window.get_title?.() ?? "unknown");
        window.delete?.(global.get_current_time());
      }),
    });
    this.signals.push({ target: box, id: box.connect("notify::hover", () => this.setHighlight()) });
    this.signals.push({
      target: box,
      id: box.connect("scroll-event", (_actor: unknown, event: unknown) => this.hooks.scroll(event)),
    });
    this.signals.push({
      target: window,
      id: window.connect("notify::title", () => {
        if (isDestroyed(caption)) return;
        caption.text = window.get_title?.() ?? "";
        this.layout();
      }),
    });
    this.signals.push({
      target: window,
      id: window.connect("size-changed", () => this.onSizeChanged()),
    });
    // The actor takes its new size only once the window's new buffer is
    // committed, after size-changed: the rounded clip maps the clone's own
    // pixels, so it is refitted then too.
    for (const prop of ["notify::width", "notify::height"]) {
      this.signals.push({ target: actor, id: actor.connect(prop, () => this.onSizeChanged()) });
    }
  }

  private makeIcon(): StWidget | null {
    try {
      const app = Shell.WindowTracker.get_default().get_window_app(this.window);
      const icon = app?.create_icon_texture(this.style.iconMaxPx) ?? null;
      icon?.add_style_class_name("icon-dropshadow");
      return icon;
    } catch (e) {
      this.log.debug("no icon for %s: %s", this.window.get_title?.() ?? "unknown", String(e));
      return null;
    }
  }

  // Fades in at its slot, growing a little; it takes the pointer once there.
  appear(): void {
    const { box } = this;
    if (isDestroyed(box)) return;
    box.reactive = false;
    box.set_pivot_point(0.5, 0.5);
    box.opacity = 0;
    box.set_scale(APPEAR_SCALE, APPEAR_SCALE);
    box.ease({
      opacity: 255,
      scale_x: 1,
      scale_y: 1,
      duration: scaledMs(FADE_MS),
      mode: Clutter.AnimationMode.EASE_OUT_QUAD,
      onStopped: () => this.land(),
    });
  }

  // The window changed size (it reached its frame, or resized itself): fit
  // the clone to it again. The box, and so the thumbnail's place and motion,
  // is unaffected.
  private onSizeChanged(): void {
    if (isDestroyed(this.box)) return;
    const frame = frameOf(this.window);
    if (!frame) return;
    this.frame = frame;
    this.buffer = bufferOf(this.window, frame);
    this.layout();
  }

  // The box's size, as it is laid out now.
  private boxSize(): { w: number; h: number } {
    return {
      w: Math.max(1, Math.round(this.slotW * this.zoom)),
      h: Math.max(1, Math.round(this.slotH * this.zoom)),
    };
  }

  // Lays the box out for its size: the window's frame fitted inside it,
  // centred, with its aspect ratio kept (a window of the slot's shape fills
  // it exactly), rounded and shadowed; the icon centred on its bottom edge,
  // half over it, as the overview places a window's icon; the caption above
  // the icon and the close button in the top right corner.
  layout(): void {
    const { frame, buffer, box, content, shadow, clone, clip, icon, caption, close, decor } = this;
    const { w: bw, h: bh } = this.boxSize();
    const scale = frame.width > 0 && frame.height > 0
      ? Math.min(bw / frame.width, bh / frame.height)
      : 1;
    const w = Math.round(frame.width * scale);
    const h = Math.round(frame.height * scale);
    const x = Math.round((bw - w) / 2);
    const y = Math.round((bh - h) / 2);
    const radius = Math.min(this.style.cornerRadiusPx * decor, w / 2, h / 2);

    box.set_size(bw, bh);
    content.set_size(bw, bh);
    // The clone is sized by hand: a hidden source does not pass its
    // relayouts on, so a clone left to follow it keeps the window's size
    // from when it was hidden, and draws the grown window cropped. It is
    // given the size it is drawn at, and draws its source scaled to fit,
    // rather than given the window's size and scaled down: the rounded
    // corners' effect paints it offscreen at its own size, which was the
    // window's whole buffer (a 2600px square, for each thumbnail, on a 4K
    // monitor at 150%, the shell rendering clients at twice the size), and
    // stalled the shell for up to a quarter of a second on entering.
    const sourceW = this.actor.width || buffer.width;
    const sourceH = this.actor.height || buffer.height;
    this.cloneScale = scale;
    clone.set_scale(1, 1);
    clone.set_size(sourceW * scale, sourceH * scale);
    clone.set_position(
      Math.round(x - (frame.x - buffer.x) * scale),
      Math.round(y - (frame.y - buffer.y) * scale),
    );
    if (clip && scale > 0) {
      const left = (frame.x - buffer.x) * scale;
      const top = (frame.y - buffer.y) * scale;
      clip.update([left, top, left + frame.width * scale, top + frame.height * scale], radius);
    }
    // The shadow's own box is inset, so its background never shows past the
    // clone's anti-aliased corners.
    shadow.set_style(`background-color: rgba(0, 0, 0, 0.9); border-radius: ${radius}px; box-shadow: ${SHADOW};`);
    shadow.set_position(x + 2, y + 2);
    shadow.set_size(Math.max(0, w - 4), Math.max(0, h - 4));
    shadow.opacity = Math.round(255 * decor);
    shadow.visible = decor > 0;
    this.radius = radius;
    const out = SELECTION_BORDER_PX - 1;
    this.selectionBorder.set_position(x - out, y - out);
    this.selectionBorder.set_size(w + 2 * out, h + 2 * out);
    if (this.selectionBorder.visible) this.styleSelection();

    // Sized for the slot whatever the box's size, so it does not grow with
    // a thumbnail in flight.
    const px = iconSize(this.style, Math.min(this.slotW, this.slotH));
    if (icon) {
      icon.set_size(px, px);
      icon.set_position(Math.round((bw - px) / 2), Math.round(bh - px / 2));
      icon.opacity = Math.round(255 * decor);
    }
    const inset = this.style.insetPx;
    caption.ensure_style();
    const [, captionW] = caption.get_preferred_width(-1);
    const [, captionH] = caption.get_preferred_height(-1);
    const cw = Math.max(0, Math.min(captionW, w - 2 * inset));
    caption.set_size(cw, captionH);
    caption.set_position(
      Math.round((bw - cw) / 2),
      Math.round((icon ? bh - px / 2 : y + h) - captionH - inset),
    );
    close.ensure_style();
    const [, closeW] = close.get_preferred_width(-1);
    close.set_position(Math.round(x + w - closeW - inset), y + inset);
  }

  // Grows the thumbnail under the pointer, or selected from the keyboard
  // (PR-57c), and shows its caption; the close button only under the
  // pointer, the accent border only on the selection. Puts it back when
  // neither holds.
  setHighlight(): void {
    const { box, content, caption, close, selectionBorder } = this;
    if (isDestroyed(box)) return;
    const hover = box.hover;
    const { selected, pointed } = this.hooks.selection(this);
    const highlighted = hover || selected;
    const wasHighlighted = caption.visible;
    const scale = highlighted ? this.style.hoverScale : 1;
    caption.visible = highlighted;
    const closeShown = hover || (selected && pointed);
    const showClose = closeShown && !close.visible;
    close.visible = closeShown;
    if (selected) this.styleSelection();
    selectionBorder.visible = selected;
    content.remove_all_transitions();
    if (!this.hooks.animationsEnabled()) {
      content.set_scale(scale, scale);
      return;
    }
    content.ease({
      scale_x: scale, scale_y: scale,
      duration: scaledMs(HOVER_MS),
      mode: Clutter.AnimationMode.EASE_OUT_QUAD,
    });
    const fadeIn = [...(highlighted && !wasHighlighted ? [caption] : []), ...(showClose ? [close] : [])];
    for (const widget of fadeIn) {
      widget.opacity = 0;
      widget.ease({ opacity: 255, duration: scaledMs(HOVER_MS), mode: Clutter.AnimationMode.EASE_OUT_QUAD });
    }
  }

  private styleSelection(): void {
    const out = SELECTION_BORDER_PX - 1;
    this.selectionBorder.set_style(
      `border: ${SELECTION_BORDER_PX}px solid ${readAccentHex()}; border-radius: ${this.radius + out}px;`,
    );
  }

  // Where, inside the box, the window's frame is drawn: the clone's frame
  // rect, through the content's hover scale about its centre.
  private innerRect(): WorkAreaRect {
    const { content, clone, frame, buffer } = this;
    const { w: bw, h: bh } = this.boxSize();
    const hs = content.scale_x;
    const cx = bw / 2;
    const cy = bh / 2;
    const k = this.cloneScale;
    const x = clone.x + (frame.x - buffer.x) * k;
    const y = clone.y + (frame.y - buffer.y) * k;
    return {
      x: cx + (x - cx) * hs,
      y: cy + (y - cy) * hs,
      width: frame.width * k * hs,
      height: frame.height * k * hs,
    };
  }

  // The window's frame as the thumbnail draws it right now, on the stage.
  drawnRect(): WorkAreaRect {
    const { box } = this;
    const inner = this.innerRect();
    return { x: box.x + inner.x, y: box.y + inner.y, width: inner.width, height: inner.height };
  }

  // Sizes and places the box so the window's frame is drawn over `rect`.
  private setDrawnAt(rect: WorkAreaRect): void {
    const { box, frame, content } = this;
    // The clone fits the frame inside the box; `fit` is its scale at zoom 1.
    const hs = content.scale_x || 1;
    const fit = frame.width > 0 && frame.height > 0 ? Math.min(this.slotW / frame.width, this.slotH / frame.height) : 0;
    this.zoom = fit > 0
      ? Math.max(1 / Math.min(this.slotW, this.slotH), rect.width / (frame.width * hs * fit))
      : 1;
    this.layout();
    const inner = this.innerRect();
    box.set_position(Math.round(rect.x - inner.x), Math.round(rect.y - inner.y));
  }

  // Flies the box to `slot`. It is laid out afresh at every frame, at the
  // size it is drawn, rather than scaled: a box laid out for the slot and
  // scaled up to the window's size (seven times, for a window the screen's
  // width) scales its corners, shadow and icon with it. It takes no pointer
  // in flight, so it neither grows nor shows its title under a pointer it
  // crosses on the way.
  moveTo(slot: WorkAreaRect, animate: boolean): void {
    const { box } = this;
    if (isDestroyed(box)) return;
    this.stopFlight();
    this.slot = copyRect(slot);
    if (slot.width !== this.slotW || slot.height !== this.slotH) {
      // The slots shrank or grew (a thumbnail came or went): lay the box out
      // for the new size, keeping it drawn where it is.
      const drawn = this.drawnRect();
      this.slotW = Math.max(1, slot.width);
      this.slotH = Math.max(1, slot.height);
      this.setDrawnAt(drawn);
    }
    const from = { x: box.x, y: box.y, zoom: this.zoom, decor: this.decor };
    const arrived = from.x === slot.x && from.y === slot.y && from.zoom === 1 && from.decor === 1;
    // A hidden box (another workspace's) has no frames to animate in.
    if (!animate || arrived || !box.visible) {
      this.zoom = 1;
      this.decor = 1;
      this.layout();
      box.set_position(slot.x, slot.y);
      this.land();
      return;
    }
    box.reactive = false;
    const flight = new Clutter.Timeline({ duration: scaledMs(ANIMATION_MS), actor: box });
    flight.set_progress_mode(Clutter.AnimationMode.EASE_OUT_QUAD);
    const step = (): void => {
      if (isDestroyed(box)) return;
      const p = flight.get_progress();
      this.zoom = from.zoom + (1 - from.zoom) * p;
      this.decor = from.decor + (1 - from.decor) * p;
      this.layout();
      box.set_position(Math.round(from.x + (slot.x - from.x) * p), Math.round(from.y + (slot.y - from.y) * p));
    };
    flight.connect("new-frame", step);
    flight.connect("completed", () => {
      if (this.flight !== flight) return;
      this.flight = null;
      step();
      this.land();
    });
    this.flight = flight;
    flight.start();
  }

  // Whether a flight's timeline is running (PR-67).
  isFlying(): boolean {
    return this.flight !== null;
  }

  stopFlight(): void {
    const flight = this.flight;
    this.flight = null;
    flight?.stop();
  }

  // In its slot: it takes the pointer again, and the hover it missed. Read
  // from a fresh pick: the shell's own idea of what is under a pointer that
  // did not move goes stale while thumbnails move under it (a scroll), and
  // would leave a thumbnail that moved away highlighted.
  land(): void {
    const { box } = this;
    if (isDestroyed(box)) return;
    box.reactive = true;
    const [x, y] = global.get_pointer();
    const picked = global.stage.get_actor_at_pos?.(Clutter.PickMode.REACTIVE, x, y);
    if (picked === undefined) {
      box.sync_hover();
      return;
    }
    const over = picked !== null && box.contains(picked);
    if (box.hover !== over) box.hover = over;
  }

  // Swaps the live clone for a still image of its window, rounded the same
  // way. Without one (the shell cannot paint the window) the clone stays,
  // and goes blank when the window is held.
  freeze(): void {
    const { window, actor, content, clone, frame, buffer } = this;
    let image: unknown = null;
    const startedUs = GLib.get_monotonic_time();
    try {
      image = actor.paint_to_content?.(window.get_frame_rect?.() ?? null);
    } catch (e) {
      this.log.debug("no snapshot of %s: %s", window.get_title?.() ?? "unknown", String(e));
    }
    if (!image) return;
    work.snapshots += 1;
    work.snapshotUs += GLib.get_monotonic_time() - startedUs;
    const still = new St.Widget({ reactive: false, content: image });
    const k = this.cloneScale;
    const x = clone.x + (frame.x - buffer.x) * k;
    const y = clone.y + (frame.y - buffer.y) * k;
    const w = frame.width * k;
    const h = frame.height * k;
    still.set_position(Math.round(x), Math.round(y));
    still.set_size(Math.round(w), Math.round(h));
    try {
      const rounded = makeRoundedClip();
      still.add_effect_with_name("parquet-rounded", rounded.effect);
      rounded.clip.update([0, 0, Math.round(w), Math.round(h)], this.radius);
    } catch {
      // Square corners, then, for the fade's length.
    }
    content.insert_child_above(still, clone);
    clone.visible = false;
  }

  // Undoes the thumbnail: disconnects everything and destroys the box (and
  // the clone and icon in it). With `keepBox`, the box is left to the caller
  // (to fade it out). Showing the window again is its strip's business.
  release(keepBox = false): void {
    this.stopFlight();
    for (const { target, id } of this.signals) {
      try {
        target.disconnect(id);
      } catch {
        // The box or the window's GObject is already gone.
      }
    }
    this.signals = [];
    if (!keepBox && !isDestroyed(this.box)) this.box.destroy();
  }
}
