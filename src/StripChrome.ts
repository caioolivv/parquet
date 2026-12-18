// SPDX-License-Identifier: GPL-3.0-or-later

import Clutter from "gi://Clutter";
import St, { type StWidget } from "gi://St";
import type { Logger } from "./Logger.js";
import { scaledMs } from "./AnimationSpeed.js";
import { APPEAR_SCALE, FADE_MS, isDestroyed } from "./Thumbnail.js";
import type { WorkAreaRect } from "./types.js";

// What a strip of thumbnails has around them, shared by focus mode (PR-57)
// and stacks (PR-39): the overflow marks and the scroll area of a strip that
// does not fit, fading boxes out, keeping a strip just below the window it
// belongs to, and its copy in the workspace-switch slide.

const MARK_WIDTH_PX = 48;
const MARK_HEIGHT_PX = 24;
const MARK_STYLE = "background-color: rgba(30, 30, 30, 0.85); color: white; border-radius: 12px; " +
  "font-size: 9pt; font-weight: bold; padding: 0;";

// The "+N" at either end of an overflowing strip.
export type Mark = StWidget & { label: string };
export interface Marks {
  before: Mark;
  after: Mark;
  // The strip's whole area, under the thumbnails: a scroll between them
  // scrolls it too.
  area: StWidget;
}

// The marks and scroll area of one strip. `page` scrolls it a page either
// way (a click on a mark), `scroll` handles a scroll event over it.
export function makeMarks(page: (direction: -1 | 1) => void, scroll: (event: unknown) => boolean): Marks {
  return { before: makeMark(-1, page, scroll), after: makeMark(1, page, scroll), area: makeScrollArea(scroll) };
}

function makeMark(direction: -1 | 1, page: (direction: -1 | 1) => void, scroll: (event: unknown) => boolean): Mark {
  const mark = new St.Button({ reactive: true, can_focus: false, label: "" });
  mark.name = `parquet-mark:${direction < 0 ? "before" : "after"}`;
  mark.set_style(MARK_STYLE);
  mark.connect("clicked", () => page(direction));
  mark.connect("scroll-event", (_actor: unknown, event: unknown) => scroll(event));
  global.window_group.add_child(mark);
  return mark;
}

function makeScrollArea(scroll: (event: unknown) => boolean): StWidget {
  const area = new St.Widget({ reactive: true, name: "parquet-strip" });
  area.connect("scroll-event", (_actor: unknown, event: unknown) => scroll(event));
  global.window_group.add_child(area);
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
  if (isDestroyed(mark)) return;
  const label = count > 0 ? `+${count}` : "";
  mark.label = label;
  const width = Math.min(rect.width, MARK_WIDTH_PX);
  const height = Math.min(rect.height, MARK_HEIGHT_PX);
  mark.set_size(width, height);
  mark.set_position(rect.x + Math.trunc((rect.width - width) / 2), rect.y + Math.trunc((rect.height - height) / 2));
  mark.visible = visible && count > 0;
}

// Restyles a strip's marks: a stack's bar draws them in its own colours
// (PR-39); focus mode's keep the dark pills they are made with.
export function styleMarks(marks: Marks, style: string): void {
  for (const mark of [marks.before, marks.after]) {
    if (!isDestroyed(mark)) mark.set_style(style);
  }
}

// Shows or hides a strip's marks with its workspace.
export function showMarks(marks: Marks, visible: boolean): void {
  for (const mark of [marks.before, marks.after]) {
    if (!isDestroyed(mark)) mark.visible = visible && mark.label !== "";
  }
  if (!isDestroyed(marks.area)) marks.area.visible = visible;
}

// Destroys a strip's marks, fading the visible ones out with `fader`.
export function dropMarks(marks: Marks, fader: Fader | null): void {
  if (!isDestroyed(marks.area)) marks.area.destroy();
  for (const mark of [marks.before, marks.after]) {
    if (isDestroyed(mark)) continue;
    if (fader && mark.visible) fader.fadeAway(mark);
    else mark.destroy();
  }
}

// How many thumbnails a scroll event moves a strip: a wheel notch one, a
// touchpad's travel as far, summed in `holder` across events. Events the
// shell emulates from smooth ones are skipped, as its own sliders do.
export function scrollSteps(holder: { scrollRemainder: number }, event: unknown): number {
  const e = event as {
    get_scroll_direction?(): number;
    get_scroll_delta?(): [number, number];
    is_pointer_emulated?(): boolean;
  };
  if (e.is_pointer_emulated?.() === true) return 0;
  switch (e.get_scroll_direction?.()) {
    case Clutter.ScrollDirection.UP:
    case Clutter.ScrollDirection.LEFT:
      return -1;
    case Clutter.ScrollDirection.DOWN:
    case Clutter.ScrollDirection.RIGHT:
      return 1;
    case Clutter.ScrollDirection.SMOOTH: {
      const [dx, dy] = e.get_scroll_delta?.() ?? [0, 0];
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
  private readonly fading = new Set<StWidget>();

  // Fades a thumbnail's box (or an overflow mark) out where it is,
  // shrinking a little as a strip's first thumbnails grow in, then destroys
  // it.
  fadeAway(box: StWidget): void {
    this.fading.add(box);
    box.reactive = false;
    box.remove_all_transitions();
    box.set_pivot_point(0.5, 0.5);
    box.ease({
      opacity: 0,
      scale_x: APPEAR_SCALE,
      scale_y: APPEAR_SCALE,
      duration: scaledMs(FADE_MS),
      mode: Clutter.AnimationMode.EASE_OUT_QUAD,
      onStopped: () => {
        if (this.fading.delete(box) && !isDestroyed(box)) box.destroy();
      },
    });
  }

  // Destroys every box still fading.
  cutShort(): void {
    for (const box of [...this.fading]) {
      this.fading.delete(box);
      if (!isDestroyed(box)) box.destroy();
    }
  }
}

// Keeps `actors` directly below `anchor` in the window group, the first of
// them lowest. An actor added to the group lands on top of everything, and
// Mutter only reorders window actors when it restacks, so anything else
// drifts to the top: a strip would cover a window over it that maximizes or
// goes fullscreen, and any dialog or floating window over it, and take their
// clicks. Just below its window, it is covered by what covers that window.
export function restackBelow(anchor: unknown, actors: StWidget[], log: Logger): void {
  if (!anchor || isDestroyed(anchor as { is_destroyed?(): boolean })) return;
  for (const actor of actors) {
    if (isDestroyed(actor)) continue;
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
  cloneOf(actor: unknown): unknown | null;
  // Adds a copy of `box`, where it is on the stage, below `below` (a clone
  // in the layer), or on top without one.
  addCopy(box: StWidget, below: unknown | null): void;
}

// The shell's workspace-switch slide (workspaceAnimation.js) draws each
// monitor as a MonitorGroup, added to Main.uiGroup above the window group,
// holding a WorkspaceGroup per workspace made of clones of window actors. A
// strip is not made of window actors, so it would be missing from the slide,
// and only appear once it ends (PR-57b). For each layer of `child`, if it is
// such a group, `fill` adds the strips of that workspace and monitor. The
// layer is destroyed, copies and all, when the slide ends. Reads the shell's
// private `_workspaceGroups` and `_monitor`: anything unexpected leaves the
// slide as the shell made it.
export function forEachSlideLayer(child: unknown, fill: (layer: SlideLayer) => void): void {
  const group = child as {
    has_style_class_name?(name: string): boolean;
    _workspaceGroups?: unknown[];
  };
  if (group.has_style_class_name?.("workspace-animation") !== true) return;
  for (const layer of group._workspaceGroups ?? []) {
    const ws = layer as {
      workspace?: { index(): number } | null;
      _monitor?: { index: number; x: number; y: number };
      get_children(): Array<{ source?: unknown }>;
      add_child(actor: unknown): void;
      insert_child_below(actor: unknown, sibling: unknown): void;
    };
    const monitor = ws._monitor;
    const workspaceId = ws.workspace?.index();
    if (!monitor || workspaceId === undefined) continue;
    fill({
      workspaceId,
      monitor,
      cloneOf: (actor) => ws.get_children().find((c) => c.source !== undefined && c.source === actor) ?? null,
      addCopy: (box, below) => {
        const clone = new Clutter.Clone({ source: box });
        clone.set_size(box.width, box.height);
        clone.set_pivot_point(0, 0);
        clone.set_scale(box.scale_x, box.scale_y);
        clone.set_position(box.x - monitor.x, box.y - monitor.y);
        if (below) ws.insert_child_below(clone, below);
        else ws.add_child(clone);
      },
    });
  }
}
