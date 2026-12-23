// SPDX-License-Identifier: GPL-3.0-or-later

import Clutter from "gi://Clutter";
import GObject from "gi://GObject";
import Meta from "gi://Meta";
import St from "gi://St";

import * as Main from "resource:///org/gnome/shell/ui/main.js";

import type { Logger } from "../model/Logger.js";
import type { MetaWindowActor, WorkAreaRect } from "../model/types.js";
import { slideGroups } from "../shell/ShellPrivate.js";
import { APPEAR_SCALE, FADE_MS } from "./Thumbnail.js";

// What a strip of thumbnails has around them, shared by focus mode
// and stacks: the overflow marks and the scroll area of a strip that
// does not fit, fading boxes out, keeping a strip just below the window it
// belongs to, and its copy in the workspace-switch slide.

const MARK_WIDTH_PX = 48;
const MARK_HEIGHT_PX = 24;
const MARK_STYLE =
  "background-color: rgba(30, 30, 30, 0.85); color: white; border-radius: 12px; " +
  "font-size: 9pt; font-weight: bold; padding: 0;";

// The "+N" at either end of an overflowing strip.
export type Mark = St.Widget & { label: string };
export interface Marks {
  before: Mark;
  after: Mark;
  // The strip's whole area, under the thumbnails: a scroll between them
  // scrolls it too.
  area: St.Widget;
}

// The marks and scroll area of one strip, children of `parent`. `page`
// scrolls it a page either way (a click on a mark), `scroll` handles a scroll
// event over it.
export function makeMarks(
  parent: Clutter.Actor,
  page: (direction: -1 | 1) => void,
  scroll: (event: unknown) => boolean,
): Marks {
  return {
    before: makeMark(parent, -1, page, scroll),
    after: makeMark(parent, 1, page, scroll),
    area: makeScrollArea(parent, scroll),
  };
}

function makeMark(
  parent: Clutter.Actor,
  direction: -1 | 1,
  page: (direction: -1 | 1) => void,
  scroll: (event: unknown) => boolean,
): Mark {
  const mark = new St.Button({ reactive: true, can_focus: false, label: "" });
  mark.name = `parquet-mark:${direction < 0 ? "before" : "after"}`;
  mark.set_style(MARK_STYLE);
  mark.connect("clicked", () => page(direction));
  mark.connect("scroll-event", (_actor: unknown, event: unknown) => scroll(event));
  parent.add_child(mark);
  return mark;
}

function makeScrollArea(parent: Clutter.Actor, scroll: (event: unknown) => boolean): St.Widget {
  const area = new St.Widget({ reactive: true, name: "parquet-strip" });
  area.connect("scroll-event", (_actor: unknown, event: unknown) => scroll(event));
  parent.add_child(area);
  return area;
}

// Places a strip's marks for its layout: each shows how many thumbnails are
// out of sight beyond it, and the area covers the strip.
export function placeMarks(
  marks: Marks,
  strip: WorkAreaRect,
  at: { before: WorkAreaRect; after: WorkAreaRect },
  counts: { before: number; after: number },
  visible: boolean,
): void {
  marks.area.set_position(strip.x, strip.y);
  marks.area.set_size(strip.width, strip.height);
  marks.area.visible = visible;
  placeMark(marks.before, at.before, counts.before, visible);
  placeMark(marks.after, at.after, counts.after, visible);
}

// Puts an overflow mark in the middle of its place, showing `count`, or
// hides it when nothing is out of sight that way.
function placeMark(mark: Mark, rect: WorkAreaRect, count: number, visible: boolean): void {
  const label = count > 0 ? `+${count}` : "";
  mark.label = label;
  const width = Math.min(rect.width, MARK_WIDTH_PX);
  const height = Math.min(rect.height, MARK_HEIGHT_PX);
  mark.set_size(width, height);
  mark.set_position(
    rect.x + Math.trunc((rect.width - width) / 2),
    rect.y + Math.trunc((rect.height - height) / 2),
  );
  mark.visible = visible && count > 0;
}

// Restyles a strip's marks: a stack's bar draws them in its own colors, focus
// mode's keep the dark pills they are made with.
export function styleMarks(marks: Marks, style: string): void {
  for (const mark of [marks.before, marks.after]) {
    mark.set_style(style);
  }
}

// Shows or hides a strip's marks with its workspace.
export function showMarks(marks: Marks, visible: boolean): void {
  for (const mark of [marks.before, marks.after]) {
    mark.visible = visible && mark.label !== "";
  }
  marks.area.visible = visible;
}

// Destroys a strip's marks, fading the visible ones out with `fader`.
export function dropMarks(marks: Marks, fader: Fader | null): void {
  marks.area.destroy();
  for (const mark of [marks.before, marks.after]) {
    if (fader && mark.visible) fader.fadeAway(mark);
    else mark.destroy();
  }
}

// How many thumbnails a scroll event moves a strip: a wheel notch one, a
// touchpad's travel as far, summed in `holder` across events. Events the
// shell emulates from smooth ones are skipped, as its own sliders do.
export function scrollSteps(holder: { scrollRemainder: number }, event: unknown): number {
  const e = event as Clutter.Event;
  if (e.is_pointer_emulated()) return 0;
  switch (e.get_scroll_direction()) {
    case Clutter.ScrollDirection.UP:
    case Clutter.ScrollDirection.LEFT:
      return -1;
    case Clutter.ScrollDirection.DOWN:
    case Clutter.ScrollDirection.RIGHT:
      return 1;
    case Clutter.ScrollDirection.SMOOTH: {
      const [dx, dy] = e.get_scroll_delta();
      holder.scrollRemainder += Math.abs(dy) >= Math.abs(dx) ? dy : dx;
      const steps = Math.trunc(holder.scrollRemainder);
      holder.scrollRemainder -= steps;
      return steps;
    }
    default:
      return 0;
  }
}

// Boxes fading out where they are, kept so they can be cut short (disable,
// lock) rather than outlive their owner.
export class Fader {
  private readonly fading = new Set<Clutter.Actor>();
  // The boxes whose copies fade in, until the boxes themselves are drawn.
  private readonly arriving = new Set<Clutter.Actor>();

  // Fades a thumbnail's box (or an overflow mark) out where it is,
  // shrinking a little as a strip's first thumbnails grow in, then destroys
  // it. A box inside another actor, a child of the window group, is taken out
  // first, to outlive it.
  fadeAway(box: St.Widget): void {
    const parent = box.get_parent();
    if (parent && parent !== global.window_group) {
      // What it is drawn as with its parent's, which may be fading in.
      const opacity = box.get_paint_opacity();
      const [x, y] = box.get_transformed_position();
      const [width, height] = box.get_transformed_size();
      parent.remove_child(box);
      // Just below where its parent stood, so what covers that covers it.
      global.window_group.insert_child_below(box, parent);
      box.set_position(x, y);
      box.set_size(width, height);
      box.set_scale(1, 1);
      box.opacity = opacity;
    }
    box.set_pivot_point(0.5, 0.5);
    this.fade(box);
  }

  // Fades a copy of `box` out as the overview opens: see copyOf for `drawn`.
  fadeCopy(box: Clutter.Actor, drawn: Clutter.Actor = box): void {
    const copy = this.copyOf(box, drawn);
    if (copy) this.fade(copy);
  }

  // Fades a copy of `box` in as the overview closes, there until takeArrived.
  // Does nothing for one that has its copy.
  fadeCopyIn(box: Clutter.Actor, drawn: Clutter.Actor = box): void {
    if (this.arriving.has(box)) return;
    const copy = this.copyOf(box, drawn);
    if (!copy) return;
    this.fading.add(copy);
    this.arriving.add(box);
    copy.connect("destroy", () => this.arriving.delete(box));
    copy.opacity = 0;
    copy.set_scale(APPEAR_SCALE, APPEAR_SCALE);
    copy.ease({
      opacity: 255,
      scale_x: 1,
      scale_y: 1,
      duration: FADE_MS,
      mode: Clutter.AnimationMode.EASE_OUT_QUAD,
    });
  }

  // Drops the copies once the boxes are drawn again, and returns the boxes
  // whose copies had faded in, which must not fade in a second time.
  takeArrived(): Set<Clutter.Actor> {
    const arrived = new Set(this.arriving);
    this.cutShort();
    return arrived;
  }

  // The window group is unmapped from the overview's showing to its hidden. A
  // clone can still paint its source, just as in the workspace-switch slide.
  // It goes just above the overview, so the panel and notifications still
  // cover it. `drawn` is the part of the box that shows, which it scales
  // about. Under a window it gets no copy, which would be drawn over that
  // window.
  private copyOf(box: Clutter.Actor, drawn: Clutter.Actor): Clutter.Clone | null {
    if (!box.visible || box.width <= 0 || box.height <= 0 || isCovered(box, drawn)) return null;
    const { x, y, width, height } = stageRect(box);
    const part = stageRect(drawn);
    const copy = new Clutter.Clone({
      source: box,
      name: `parquet-overview-copy:${box.name}`,
      reactive: false,
    });
    copy.set_position(x - box.translation_x, y - box.translation_y);
    copy.set_size(width, height);
    copy.set_pivot_point((part.x + part.width / 2 - x) / width, (part.y + part.height / 2 - y) / height);
    copy.opacity = box.opacity;
    // A window picked in the overview can move the boxes under it.
    box.bind_property("x", copy, "x", GObject.BindingFlags.DEFAULT);
    box.bind_property("y", copy, "y", GObject.BindingFlags.DEFAULT);
    box.bind_property("translation-x", copy, "translation-x", GObject.BindingFlags.SYNC_CREATE);
    box.bind_property("translation-y", copy, "translation-y", GObject.BindingFlags.SYNC_CREATE);
    Main.uiGroup.insert_child_above(copy, Main.layoutManager.overviewGroup);
    // Clutter lays an unmapped box out only once it has a mapped clone, which
    // draws nothing before that.
    if (!box.has_allocation()) box.allocate_preferred_size(box.x, box.y);
    let sourceId = box.connect("destroy", () => {
      sourceId = 0;
      if (this.fading.delete(copy)) copy.destroy();
    });
    copy.connect("destroy", () => {
      this.fading.delete(copy);
      if (sourceId !== 0) box.disconnect(sourceId);
    });
    return copy;
  }

  private fade(box: Clutter.Actor): void {
    this.fading.add(box);
    box.reactive = false;
    box.remove_all_transitions();
    box.ease({
      opacity: 0,
      scale_x: APPEAR_SCALE,
      scale_y: APPEAR_SCALE,
      duration: FADE_MS,
      mode: Clutter.AnimationMode.EASE_OUT_QUAD,
      onStopped: () => {
        if (this.fading.delete(box)) box.destroy();
      },
    });
  }

  // Destroys every box still fading.
  cutShort(): void {
    for (const box of [...this.fading]) {
      this.fading.delete(box);
      box.destroy();
    }
  }
}

// Where `actor`, a child of the window group or a child of one, is on the
// stage: from what was set on it when it was made with the group unmapped, and
// so not laid out yet.
function stageRect(actor: Clutter.Actor): WorkAreaRect {
  if (actor.has_allocation()) {
    const [x, y] = actor.get_transformed_position();
    const [width, height] = actor.get_transformed_size();
    return { x, y, width, height };
  }
  const parent = actor.get_parent();
  const outer = parent && parent !== global.window_group ? parent : null;
  return {
    x: actor.x + actor.translation_x + (outer?.x ?? 0) + (outer?.translation_x ?? 0),
    y: actor.y + actor.translation_y + (outer?.y ?? 0) + (outer?.translation_y ?? 0),
    width: actor.width,
    height: actor.height,
  };
}

// Whether a window stacked above `box`, a child of the window group, covers
// any of `drawn`, the part of it that shows.
function isCovered(box: Clutter.Actor, drawn: Clutter.Actor): boolean {
  const { x, y, width, height } = stageRect(drawn);
  for (let above = box.get_next_sibling(); above; above = above.get_next_sibling()) {
    if (!above.visible || !(above instanceof Meta.WindowActor)) continue;
    const frame = above.meta_window?.get_frame_rect();
    if (!frame) continue;
    if (
      x < frame.x + frame.width &&
      frame.x < x + width &&
      y < frame.y + frame.height &&
      frame.y < y + height
    ) {
      return true;
    }
  }
  return false;
}

// Keeps `actors` directly below `anchor` in the window group, the first of
// them lowest, so they are covered by what covers that window. See
// docs/mutter.md, "Window actors and visibility".
export function restackBelow(anchor: MetaWindowActor | null, actors: Clutter.Actor[], log: Logger): void {
  if (!anchor || anchor.is_destroyed()) return;
  for (const actor of actors) {
    try {
      global.window_group.set_child_below_sibling(actor, anchor);
    } catch (e) {
      log.debug("restack failed: %s", String(e));
    }
  }
}

// One workspace's layer of the shell's workspace-switch slide on one
// monitor.
export interface SlideLayer {
  workspaceId: number;
  monitor: { index: number; x: number; y: number };
  // The layer's clone of `actor` (a window actor), if it has one.
  cloneOf(actor: Clutter.Actor | null): Clutter.Actor | null;
  // Adds a copy of `box`, where it is on the stage, below `below` (a clone
  // in the layer), or on top without one.
  addCopy(box: Clutter.Actor, below: Clutter.Actor | null): void;
}

// A strip is not made of window actors, so the workspace-switch slide would
// not draw it. For each layer of `child`, if it is such a group, `fill` adds
// the strips of that workspace and monitor. See docs/mutter.md,
// "Workspace-switch slide".
export function forEachSlideLayer(child: Clutter.Actor, fill: (layer: SlideLayer) => void): void {
  for (const { workspaceId, monitor, actor: group } of slideGroups(child)) {
    fill({
      workspaceId,
      monitor,
      cloneOf: (actor) =>
        group.get_children().find((c) => c instanceof Clutter.Clone && c.source === actor) ?? null,
      addCopy: (box, below) => {
        const clone = new Clutter.Clone({ source: box });
        // A clone paints its source with its own opacity, not the source's.
        box.bind_property("opacity", clone, "opacity", GObject.BindingFlags.SYNC_CREATE);
        clone.set_size(box.width, box.height);
        clone.set_pivot_point(0, 0);
        clone.set_scale(box.scale_x, box.scale_y);
        clone.set_position(box.x + box.translation_x - monitor.x, box.y + box.translation_y - monitor.y);
        if (below) group.insert_child_below(clone, below);
        else group.add_child(clone);
      },
    });
  }
}
