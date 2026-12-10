// SPDX-License-Identifier: GPL-3.0-or-later

import Clutter, { type ClutterClone, type ClutterTimeline } from "gi://Clutter";
import Meta from "gi://Meta";
import Pango from "gi://Pango";
import Shell from "gi://Shell";
import St, { type StLabel, type StWidget } from "gi://St";
import * as Main from "resource:///org/gnome/shell/ui/main.js";
import { readAccentHex } from "./Accent.js";
import { clampFirst, revealFirst, type FocusLayout } from "./FocusLayout.js";
import { Logger } from "./Logger.js";
import { makeRoundedClip, type RoundedClip } from "./RoundedClip.js";
import type { MetaWindow, MetaWindowActor, WorkAreaRect } from "./types.js";
import { drawnFrame } from "./VisualFrame.js";

// Focus mode (PR-57): on one (workspace, monitor), one window is centred and
// every other tiled window there is shown as a small square, live thumbnail
// in a strip along one side, with its app's icon. The thumbnails are
// inspired by MosaicWM's miniatures (https://github.com/CleoMenezesJr/MosaicWM);
// no code is taken from it.
//
// The layout tree is never touched. While the mode is on, the Coordinator
// gives the centred window its frame and every other window of that key a
// square frame of its own, hidden behind the centred one: each app draws
// itself square, and its clone fills a square thumbnail. Promoting a
// thumbnail, or leaving the mode, is then an ordinary animated placement,
// told to start from where the thumbnail is drawn (LayoutApplier.animateFrom).
//
// A thumbnail is a Clutter.Clone of the window actor, with the actor hidden by
// `visible = false`. Measured on GNOME Shell 51 (the spike in the ROADMAP):
// such a clone keeps updating, for Wayland and XWayland clients alike. Hiding
// by opacity is ruled out twice: the clone paints the actor's children, so a
// hidden surface container hides the clone too, and an actor at opacity 0
// reads as "the shell is mapping it" to WindowTransition (PR-51). Mutter shows
// window actors again on its own (a workspace switch away and back does), so
// each hidden actor is re-hidden from its notify::visible.

const ANIMATION_MS = 200;
// Entering and leaving the mode (PR-57c): the windows going to the strip
// fade out where they are and their thumbnails fade in at their slots,
// growing from APPEAR_SCALE; leaving, the thumbnails fade out the same way
// and each window fades in at its tile. Nothing flies across the screen:
// only the centred window moves, as any tiled window does.
const FADE_MS = 150;
const APPEAR_SCALE = 0.85;
const CLONE_NAME_PREFIX = "gnome-tiling-thumb:";
// The app icon over a thumbnail's bottom edge, as a share of the thumbnail,
// within these bounds in pixels.
const ICON_SHARE = 0.3;
const ICON_MIN_PX = 24;
const ICON_MAX_PX = 64;
// How a thumbnail is told apart from a real window: rounded corners and a
// drop shadow.
const CORNER_RADIUS_PX = 20;
const SHADOW = "0 6px 18px rgba(0, 0, 0, 0.55)";
// Under the pointer a thumbnail grows a little, and shows its window's title
// and a close button, as the overview's window previews do.
const HOVER_SCALE = 1.05;
// The selection border's width. It is drawn around the clone, overlapping
// its edge by a pixel so the clone's anti-aliased edge never shows past it.
const SELECTION_BORDER_PX = 4;
const HOVER_MS = 150;
// An overflow mark's pill, within its place at the end of the strip.
const MARK_WIDTH_PX = 48;
const MARK_HEIGHT_PX = 24;
const MARK_STYLE = "background-color: rgba(30, 30, 30, 0.85); color: white; border-radius: 12px; " +
  "font-size: 9pt; font-weight: bold; padding: 0;";
// Space between the frame's edge and the close button or the caption.
const INSET_PX = 6;

type Actor = MetaWindowActor & {
  visible: boolean;
  width: number;
  height: number;
  show(): void;
  hide(): void;
};

interface Thumb {
  window: MetaWindow;
  actor: Actor;
  // A square, the slot's size times `zoom`, which takes the pointer. Moving
  // it moves the whole thumbnail; FocusMode never transforms the window
  // actor itself. It is never scaled: in flight it is laid out at the size
  // it is drawn, so the corners, shadow and icon keep their own size.
  box: StWidget;
  // Everything drawn, in a square of the box's size scaled about its centre
  // on hover: the shadow, the clone, the icon, the caption and the close
  // button.
  content: StWidget;
  shadow: StWidget;
  clone: ClutterClone;
  clip: RoundedClip | null;
  icon: StWidget | null;
  caption: StLabel;
  close: StWidget;
  // The keyboard selection's border (PR-57c), over the clone's rect.
  selection: StWidget;
  // The clone's corner radius, which the selection border follows.
  radius: number;
  // How much smaller than its window the clone draws it. The clone is
  // sized to that, not scaled to it (see layoutBox).
  cloneScale: number;
  // The slot's side, which the icon is sized for.
  size: number;
  // The box's side as a multiple of `size`: 1 in the slot, larger while it
  // flies in from where the window was drawn.
  zoom: number;
  // How far the thumbnail's own look (rounded corners, shadow, icon) has
  // come in, 0 to 1: a window becoming a thumbnail takes it on in flight
  // rather than at once.
  decor: number;
  // The flight to the slot, while it runs.
  flight: ClutterTimeline | null;
  // The slot it is in, or flying to.
  slot: WorkAreaRect;
  // The frame and buffer rects the clone was fitted to.
  frame: WorkAreaRect;
  buffer: WorkAreaRect;
  signals: Array<{ target: { disconnect(id: number): void }; id: number }>;
}

// A strip window scrolled out of sight (PR-57c): hidden, with no thumbnail,
// no clone and no square frame (the Coordinator gives it no frame at all,
// so it keeps its tile's until it is scrolled into view or the mode ends).
interface Parked {
  window: MetaWindow;
  actor: Actor;
  signals: Array<{ target: { disconnect(id: number): void }; id: number }>;
}

// The "+N" at either end of an overflowing strip.
type Mark = StWidget & { label: string };
interface Marks {
  before: Mark;
  after: Mark;
  // The strip's whole area, under the thumbnails: a scroll between them
  // scrolls it too.
  area: StWidget;
}

interface State {
  workspaceId: number;
  monitorIndex: number;
  centred: MetaWindow;
  // The centred window as of the last sync, to tell a promotion from it.
  shown: MetaWindow | null;
  // Who sits in which slot, first slot first. A new thumbnail joins at the
  // end; a promoted one leaves its slot to the window it replaces, so
  // focusing a thumbnail swaps the two and every other thumbnail stays put.
  order: MetaWindow[];
  thumbs: Map<MetaWindow, Thumb>;
  // Strip windows scrolled out of sight. A strip window is in `thumbs` or
  // here, never both: inStrip() asks both.
  parked: Map<MetaWindow, Parked>;
  // Where the strip is scrolled to: the index in `order` of the first
  // thumbnail shown. 0 as the mode starts.
  first: number;
  // How many thumbnails the last sync's layout showed at once.
  capacity: number;
  // A smooth scroll's travel not yet turned into a step.
  scrollRemainder: number;
  // The strip's area, as the last sync laid it out: a scroll over it
  // scrolls it.
  stripArea: WorkAreaRect | null;
  // Set by a scroll, for the sync that follows: the highlight then follows
  // the pointer to the thumbnail arriving under it.
  followPointer: boolean;
  marks: Marks | null;
}

function inStrip(state: State, window: MetaWindow): boolean {
  return state.thumbs.has(window) || state.parked.has(window);
}

export interface FocusModeHooks {
  animationsEnabled(): boolean;
  // Index of the active workspace: thumbnails live in global.window_group,
  // which every workspace shares, so a state's thumbnails are shown only
  // while its workspace is the active one.
  activeWorkspaceId(): number;
  // The window's next animated placement starts drawn at `rect`.
  animateFrom(window: MetaWindow, rect: WorkAreaRect): void;
  // The window, shown again at its hidden square frame, is to be placed at
  // its tile unanimated and faded in there once its client has redrawn at
  // it.
  revealOnNextPlacement(window: MetaWindow): void;
  // The keyboard selection ended, for any reason: whoever holds the keyboard
  // for it lets go (PR-57c).
  selectionEnded(): void;
  // The strip scrolled: lay its key out again, which mounts the thumbnails
  // scrolled into view and gives their windows their square frames.
  relayout(): void;
}

export interface FocusModeInfo {
  workspaceId: number;
  monitorIndex: number;
  centred: MetaWindow;
  thumbnails: MetaWindow[];
  selected?: MetaWindow | null;
}

function key(workspaceId: number, monitorIndex: number): string {
  return `${workspaceId}:${monitorIndex}`;
}

function copyRect(r: WorkAreaRect): WorkAreaRect {
  return { x: r.x, y: r.y, width: r.width, height: r.height };
}

function frameOf(window: MetaWindow): WorkAreaRect | null {
  const frame = window.get_frame_rect?.() ?? window.get_frame?.();
  return frame ? copyRect(frame) : null;
}

function bufferOf(window: MetaWindow, frame: WorkAreaRect): WorkAreaRect {
  const buffer = window.get_buffer_rect?.();
  return buffer ? copyRect(buffer) : frame;
}

function iconSize(size: number): number {
  return Math.round(Math.min(ICON_MAX_PX, Math.max(ICON_MIN_PX, size * ICON_SHARE)));
}

// How far the icon of a thumbnail `size` pixels square hangs below it, for
// the layout to leave room for.
export function iconOverhang(size: number): number {
  return Math.ceil(iconSize(size) / 2);
}

// Whether Mutter would have this window's actor shown: on the active
// workspace and not minimized. Mutter shows and hides window actors itself as
// workspaces change, so a window released while it is elsewhere is left
// hidden for Mutter to show when its workspace comes back.
function belongsOnScreen(window: MetaWindow): boolean {
  if (window.minimized) return false;
  const active = global.workspace_manager.get_active_workspace();
  return window.is_on_all_workspaces?.() === true || window.get_workspace() === active;
}

// Whether a promoted window keeps its own frame: a maximized or fullscreen
// one is not placed, so no placement would take up an animation hint or a
// reveal, and a reveal left set would hide its next placement.
function keepsFrame(window: MetaWindow): boolean {
  return Boolean(window.maximized_horizontally || window.maximized_vertically) || window.is_fullscreen?.() === true;
}

function isDestroyed(actor: { is_destroyed?(): boolean }): boolean {
  return actor.is_destroyed?.() === true;
}

export class FocusMode {
  private readonly log = new Logger("FocusMode");
  private readonly states = new Map<string, State>();
  private readonly hooks: FocusModeHooks;
  // Thumbnails of states that ended, kept on screen until the relayout that
  // takes their windows back to their tiles (flushReleases): shown any
  // earlier, a window would be drawn at its hidden square frame for a frame.
  private pendingReleases: Thumb[] = [];
  // Likewise the windows of states that ended that were scrolled out of
  // sight: shown at their tiles by the same relayout.
  private pendingUnparks: Parked[] = [];
  // Boxes of a mode that ended, fading out (see retire).
  private readonly fading = new Set<StWidget>();
  // Snapshots of windows going to the strip, fading out where they were.
  private readonly ghosts = new Set<StWidget>();
  // display `restacked`, connected while any thumbnail may exist.
  private restackedId: number | null = null;
  // Main.uiGroup `child-added`, connected with `restacked`: where the
  // workspace-switch slide adds its layers (addToSlide).
  private uiGroupChildAddedId: number | null = null;
  // The thumbnail selected from the keyboard (PR-57c): one at most, in one
  // state. Cleared whenever that thumbnail or its state goes away.
  // `pointed`: the pointer is over the selected thumbnail, which then shows
  // its close button as on hover (the grab keeps the thumbnails' own hover
  // from changing while a selection holds the pointer).
  private selection: { state: State; window: MetaWindow; pointed: boolean } | null = null;

  constructor(hooks: FocusModeHooks) {
    this.hooks = hooks;
  }

  isActive(workspaceId: number, monitorIndex: number): boolean {
    return this.states.has(key(workspaceId, monitorIndex));
  }

  isEmpty(): boolean {
    return this.states.size === 0;
  }

  centredFor(workspaceId: number, monitorIndex: number): MetaWindow | null {
    return this.states.get(key(workspaceId, monitorIndex))?.centred ?? null;
  }

  // Picks the centred window outright: for the relayout when the one it had
  // is no longer there (closed, released), and for a focused window that
  // joins the key (opened or moved there). The one it replaces becomes a
  // thumbnail at the next sync. No-op without a state.
  setCentred(workspaceId: number, monitorIndex: number, window: MetaWindow): void {
    const state = this.states.get(key(workspaceId, monitorIndex));
    if (state) state.centred = window;
  }

  // The key whose state holds `window`, centred or as a thumbnail.
  keyOf(window: MetaWindow): { workspaceId: number; monitorIndex: number } | null {
    for (const state of this.states.values()) {
      if (state.centred === window || inStrip(state, window)) {
        return { workspaceId: state.workspaceId, monitorIndex: state.monitorIndex };
      }
    }
    return null;
  }

  isThumbnail(window: MetaWindow): boolean {
    for (const state of this.states.values()) {
      if (inStrip(state, window)) return true;
    }
    return false;
  }

  // Whether `window` is a strip window scrolled out of sight, which the
  // Coordinator then gives no frame.
  isParked(window: MetaWindow): boolean {
    for (const state of this.states.values()) {
      if (state.parked.has(window)) return true;
    }
    return false;
  }

  // The index in strip() of the first thumbnail shown on that key.
  scrollOffset(workspaceId: number, monitorIndex: number): number {
    return this.states.get(key(workspaceId, monitorIndex))?.first ?? 0;
  }

  // Every active state, for the debug snapshot.
  describe(): FocusModeInfo[] {
    return [...this.states.values()].map((s) => ({
      workspaceId: s.workspaceId,
      monitorIndex: s.monitorIndex,
      centred: s.centred,
      thumbnails: s.order.filter((w) => inStrip(s, w)),
      selected: this.selection?.state === s ? this.selection.window : null,
    }));
  }

  // One key's strip windows in slot order, first slot first, those
  // scrolled out of sight included, for the keyboard selection. Empty
  // without a state.
  strip(workspaceId: number, monitorIndex: number): MetaWindow[] {
    const state = this.states.get(key(workspaceId, monitorIndex));
    return state ? state.order.filter((w) => inStrip(state, w)) : [];
  }

  // Selects `window`'s thumbnail on that key, highlighting it, or returns
  // false if it is not on that strip. One scrolled out of sight is scrolled
  // into view first, and highlighted once the relayout mounts it.
  select(workspaceId: number, monitorIndex: number, window: MetaWindow, pointed = false): boolean {
    const state = this.states.get(key(workspaceId, monitorIndex));
    if (!state || !inStrip(state, window)) return false;
    const thumb = state.thumbs.get(window) ?? null;
    const previous = this.selectedThumb();
    this.selection = { state, window, pointed };
    if (previous && previous !== thumb) this.setHighlight(previous);
    if (thumb) this.setHighlight(thumb);
    else this.scrollTo(state, this.strip(workspaceId, monitorIndex).indexOf(window));
    this.log.debug("selected %s", window.get_title?.() ?? "unknown");
    return true;
  }

  selected(): { workspaceId: number; monitorIndex: number; window: MetaWindow } | null {
    const sel = this.selection;
    if (!sel) return null;
    return { workspaceId: sel.state.workspaceId, monitorIndex: sel.state.monitorIndex, window: sel.window };
  }

  // Ends the keyboard selection, if any, and tells the hook.
  clearSelection(reason: string): void {
    if (!this.selection) return;
    const thumb = this.selectedThumb();
    this.selection = null;
    if (thumb) this.setHighlight(thumb);
    this.log.debug("selection ended (%s)", reason);
    this.hooks.selectionEnded();
  }

  // The window whose thumbnail is drawn under the stage point (x, y), on
  // any shown strip.
  thumbnailAt(x: number, y: number, only?: State): MetaWindow | null {
    for (const state of only ? [only] : this.states.values()) {
      for (const thumb of state.thumbs.values()) {
        if (isDestroyed(thumb.box) || !thumb.box.visible) continue;
        if (hits(thumb.box, x, y)) return thumb.window;
      }
    }
    return null;
  }

  // The pointer moved to stage point (x, y) during a selection: a thumbnail
  // of the selection's strip under it takes the selection over, as hover
  // would. Elsewhere the selection stays where it is, without its close
  // button.
  pointerMoved(x: number, y: number): void {
    const sel = this.selection;
    if (!sel) return;
    const window = this.thumbnailAt(x, y, sel.state);
    if (window && window !== sel.window) {
      this.select(sel.state.workspaceId, sel.state.monitorIndex, window, true);
      return;
    }
    const pointed = window === sel.window;
    if (pointed === sel.pointed) return;
    sel.pointed = pointed;
    const thumb = this.selectedThumb();
    if (thumb) this.setHighlight(thumb);
  }

  // The window whose close button is shown under the stage point (x, y), on
  // the selected thumbnail.
  closeButtonAt(x: number, y: number): MetaWindow | null {
    const thumb = this.selectedThumb();
    if (!thumb || isDestroyed(thumb.close) || !thumb.close.visible) return null;
    return hits(thumb.close, x, y) ? thumb.window : null;
  }

  private selectedThumb(): Thumb | null {
    const sel = this.selection;
    return sel ? sel.state.thumbs.get(sel.window) ?? null : null;
  }

  // Ends the selection once its state, or its thumbnail, is gone.
  private checkSelection(): void {
    const sel = this.selection;
    if (!sel) return;
    const current = this.states.get(key(sel.state.workspaceId, sel.state.monitorIndex));
    if (current !== sel.state || !inStrip(sel.state, sel.window)) this.clearSelection("its thumbnail is gone");
  }

  // Scrolls the strip `delta` thumbnails along, as far as it goes.
  private scrollBy(state: State, delta: number): void {
    state.followPointer = true;
    this.setFirst(state, state.first + delta);
  }

  // Scrolls the strip as little as brings strip window `index` into view.
  private scrollTo(state: State, index: number): void {
    if (index < 0) return;
    const count = state.order.filter((w) => inStrip(state, w)).length;
    this.setFirst(state, revealFirst(state.first, index, count, state.capacity));
  }

  private setFirst(state: State, first: number): void {
    const count = state.order.filter((w) => inStrip(state, w)).length;
    const next = clampFirst(first, count, state.capacity);
    if (next === state.first) return;
    this.log.debug("strip scrolled to %d of %d", next, count);
    state.first = next;
    this.hooks.relayout();
  }

  // A scroll over the strip (a thumbnail or an overflow mark) of `state`:
  // a wheel notch, or a touchpad's travel of the same length, scrolls one
  // thumbnail along.
  private onScroll(state: State, event: unknown): boolean {
    const delta = scrollSteps(state, event);
    if (delta !== 0) this.scrollBy(state, delta);
    return Clutter.EVENT_STOP;
  }

  // A scroll at stage point (x, y) during a keyboard selection, which
  // holds the pointer. Over the selection's strip it scrolls the strip, as
  // it would without one, and the selection goes to the thumbnail arriving
  // under the pointer, as the pointer's moves take it; elsewhere it does
  // nothing.
  scrollDuringSelection(event: unknown, x: number, y: number): void {
    const sel = this.selection;
    if (!sel?.state.stripArea || !within(sel.state.stripArea, x, y)) return;
    const delta = scrollSteps(sel.state, event);
    if (delta !== 0) this.scrollBy(sel.state, delta);
  }

  // `order` seeds the thumbnails' slots (a state restored after unlock);
  // windows not in it are placed most recently used first, as usual.
  enter(workspaceId: number, monitorIndex: number, centred: MetaWindow, order: MetaWindow[] = []): void {
    const k = key(workspaceId, monitorIndex);
    if (this.states.has(k)) return;
    this.states.set(k, {
      workspaceId, monitorIndex, centred, shown: null, order: [...order], thumbs: new Map(),
      parked: new Map(), first: 0, capacity: Number.MAX_SAFE_INTEGER, scrollRemainder: 0, marks: null,
      stripArea: null, followPointer: false,
    });
    if (this.restackedId === null) {
      this.restackedId = global.display.connect("restacked", () => this.restack());
      this.uiGroupChildAddedId = Main.uiGroup.connect("child-added", (_group: unknown, child: unknown) => {
        try {
          this.addToSlide(child);
        } catch (e) {
          this.log.debug("workspace slide: %s", String(e));
        }
      });
    }
    this.log.info(
      "on: workspace %d monitor %d, centred %s",
      workspaceId, monitorIndex, centred.get_title?.() ?? "unknown",
    );
  }

  // Leaves the mode for one key. Its thumbnails stay up until the next
  // relayout, which flushes them as it sends their windows back to their
  // tiles, each growing out of its thumbnail. The caller requests that
  // relayout.
  exit(workspaceId: number, monitorIndex: number, reason: string): void {
    const k = key(workspaceId, monitorIndex);
    const state = this.states.get(k);
    if (!state) return;
    this.pendingReleases.push(...state.thumbs.values());
    this.pendingUnparks.push(...state.parked.values());
    this.dropMarks(state, true);
    this.states.delete(k);
    this.log.info("off: workspace %d monitor %d (%s)", workspaceId, monitorIndex, reason);
    this.checkSelection();
  }

  exitAll(reason: string): void {
    for (const state of [...this.states.values()]) {
      this.exit(state.workspaceId, state.monitorIndex, reason);
    }
  }

  // Takes the windows of states that ended back to their tiles. Called by
  // the relayout right before it applies the frames (see retire).
  flushReleases(): void {
    const thumbs = this.pendingReleases;
    this.pendingReleases = [];
    for (const thumb of thumbs) this.retire(thumb);
    const parked = this.pendingUnparks;
    this.pendingUnparks = [];
    // Never shown at a square frame, they fade in at their tiles as the
    // thumbnails' windows do, without a still of their own to fade out.
    for (const p of parked) {
      const reveal = this.hooks.animationsEnabled() && belongsOnScreen(p.window) && !isDestroyed(p.actor);
      if (reveal) this.hooks.revealOnNextPlacement(p.window);
      this.unpark(p, true);
    }
    this.disconnectIfIdle();
  }

  // A thumbnail of a mode that ended fades out in its slot, showing a still
  // image of its window, while the window is shown again: the relayout
  // places it at its tile unanimated, and it fades in there once its client
  // has redrawn at the tile. The thumbnail cannot keep its live clone: the
  // window is hidden, clone and all, until that redraw. Growing the window
  // out of its thumbnail instead drew it stretched on the way, and with
  // every window at once, more than one frame can carry.
  private retire(thumb: Thumb): void {
    const { box, window } = thumb;
    if (!this.hooks.animationsEnabled() || isDestroyed(box) || !box.visible || !belongsOnScreen(window)) {
      this.release(thumb, true);
      return;
    }
    this.stopFlight(thumb);
    this.freeze(thumb);
    this.hooks.revealOnNextPlacement(window);
    this.release(thumb, true, true);
    this.fadeAway(box);
  }

  // Fades a thumbnail's box (or an overflow mark) out where it is,
  // shrinking a little as the mode's first thumbnails grow in, then
  // destroys it.
  private fadeAway(box: StWidget): void {
    this.fading.add(box);
    box.reactive = false;
    box.remove_all_transitions();
    box.set_pivot_point(0.5, 0.5);
    box.ease({
      opacity: 0,
      scale_x: APPEAR_SCALE,
      scale_y: APPEAR_SCALE,
      duration: FADE_MS,
      mode: Clutter.AnimationMode.EASE_OUT_QUAD,
      onStopped: () => {
        if (this.fading.delete(box) && !isDestroyed(box)) box.destroy();
      },
    });
  }

  // A thumbnail scrolled out of sight fades out in its slot. Its window
  // stays hidden, at its square frame, parked by the caller.
  private scrollOut(thumb: Thumb, animate: boolean): void {
    if (!animate || isDestroyed(thumb.box) || !thumb.box.visible) {
      this.release(thumb, false);
      return;
    }
    this.release(thumb, false, true);
    this.fadeAway(thumb.box);
  }

  // Hides a strip window scrolled out of sight. With `ghostBelow` (the
  // centred window, as the mode starts), it fades out where it is drawn,
  // under that one.
  private park(window: MetaWindow, ghostBelow: MetaWindow | null): Parked | null {
    const actor = window.get_compositor_private?.() as Actor | null;
    if (!actor || isDestroyed(actor)) return null;
    if (ghostBelow && actor.visible) this.cloneGhost(window, actor, ghostBelow);
    const p: Parked = { window, actor, signals: [] };
    // Mutter shows window actors again on its own (a workspace switch).
    p.signals.push({
      target: actor,
      id: actor.connect("notify::visible", () => {
        if (actor.visible) actor.hide();
      }),
    });
    actor.remove_all_transitions?.();
    actor.hide();
    return p;
  }

  // Lets a parked window go: shown again with `show`, if it belongs on
  // screen.
  private unpark(p: Parked, show: boolean): void {
    for (const { target, id } of p.signals) {
      try {
        target.disconnect(id);
      } catch {
        // The actor is already gone.
      }
    }
    p.signals = [];
    if (show && !isDestroyed(p.actor) && belongsOnScreen(p.window)) p.actor.show();
  }

  // The state holding `window` in its strip.
  private stateOf(window: MetaWindow): State | null {
    for (const state of this.states.values()) {
      if (inStrip(state, window)) return state;
    }
    return null;
  }

  // Shows the overflow marks of a strip that does not fit, each with how
  // many thumbnails are out of sight beyond it; drops them when it fits.
  private syncMarks(state: State, layout: FocusLayout, count: number, visible: boolean): void {
    if (!layout.marks) {
      this.dropMarks(state, this.hooks.animationsEnabled());
      return;
    }
    state.marks ??= { before: this.makeMark(state, -1), after: this.makeMark(state, 1), area: this.makeScrollArea(state) };
    state.marks.area.set_position(layout.strip.x, layout.strip.y);
    state.marks.area.set_size(layout.strip.width, layout.strip.height);
    state.marks.area.visible = visible;
    const after = Math.max(0, count - state.first - layout.slots.length);
    placeMark(state.marks.before, layout.marks.before, state.first, visible);
    placeMark(state.marks.after, layout.marks.after, after, visible);
  }

  // An overflow mark: a click scrolls the strip a page that way, and a
  // scroll over it scrolls it as over a thumbnail.
  private makeMark(state: State, direction: -1 | 1): Mark {
    const mark = new St.Button({ reactive: true, can_focus: false, label: "" });
    mark.name = `gnome-tiling-mark:${direction < 0 ? "before" : "after"}`;
    mark.set_style(MARK_STYLE);
    mark.connect("clicked", () => this.scrollBy(state, direction * Math.max(1, state.capacity)));
    mark.connect("scroll-event", (_actor: unknown, event: unknown) => this.onScroll(state, event));
    global.window_group.add_child(mark);
    return mark;
  }

  private makeScrollArea(state: State): StWidget {
    const area = new St.Widget({ reactive: true, name: "gnome-tiling-strip" });
    area.connect("scroll-event", (_actor: unknown, event: unknown) => this.onScroll(state, event));
    global.window_group.add_child(area);
    return area;
  }

  private dropMarks(state: State, fade: boolean): void {
    const marks = state.marks;
    if (!marks) return;
    state.marks = null;
    if (!isDestroyed(marks.area)) marks.area.destroy();
    for (const mark of [marks.before, marks.after]) {
      if (isDestroyed(mark)) continue;
      if (fade && mark.visible) this.fadeAway(mark);
      else mark.destroy();
    }
  }

  // Swaps the thumbnail's live clone for a still image of its window,
  // rounded the same way. Without one (the shell cannot paint the window)
  // the clone stays, and goes blank when the window is held.
  private freeze(thumb: Thumb): void {
    const { window, actor, content, clone, frame, buffer } = thumb;
    let image: unknown = null;
    try {
      image = actor.paint_to_content?.(window.get_frame_rect?.() ?? null);
    } catch (e) {
      this.log.debug("no snapshot of %s: %s", window.get_title?.() ?? "unknown", String(e));
    }
    if (!image) return;
    const still = new St.Widget({ reactive: false, content: image });
    const k = thumb.cloneScale;
    const x = clone.x + (frame.x - buffer.x) * k;
    const y = clone.y + (frame.y - buffer.y) * k;
    const w = frame.width * k;
    const h = frame.height * k;
    still.set_position(Math.round(x), Math.round(y));
    still.set_size(Math.round(w), Math.round(h));
    try {
      const rounded = makeRoundedClip();
      still.add_effect_with_name("gnome-tiling-rounded", rounded.effect);
      rounded.clip.update([0, 0, Math.round(w), Math.round(h)], thumb.radius);
    } catch {
      // Square corners, then, for the fade's length.
    }
    content.insert_child_above(still, clone);
    clone.visible = false;
  }

  // Drops thumbnails whose windows are no longer in their key's tree (moved
  // to another monitor or workspace), on every state, re-picks a centred
  // window that left, and ends any state left with fewer than two windows.
  // The relayout's sync does the same for the states it lays out, which are
  // on the active workspace only; this keeps a state on another workspace
  // from holding on to a window that left it. `membersOf` gives a key's tree
  // windows.
  prune(membersOf: (workspaceId: number, monitorIndex: number) => MetaWindow[]): void {
    for (const state of [...this.states.values()]) {
      const members = new Set(membersOf(state.workspaceId, state.monitorIndex));
      for (const [window, thumb] of [...state.thumbs]) {
        if (members.has(window)) continue;
        this.releaseFromThumbnail(thumb);
        state.thumbs.delete(window);
      }
      for (const [window, p] of [...state.parked]) {
        if (members.has(window)) continue;
        state.parked.delete(window);
        this.unpark(p, true);
      }
      if (members.size < 2) {
        this.exit(state.workspaceId, state.monitorIndex, "fewer than two windows");
      } else if (!members.has(state.centred)) {
        // The centred window left (sent to another workspace, followed
        // there): the most recently used one left takes its place, so no
        // window is named in two states and the slide finds its clone.
        state.centred = this.mostRecentFirst([...members])[0];
      }
    }
    this.checkSelection();
  }

  // Monitors changed. A state whose monitor is gone (its index is now past
  // the last one) moves, thumbnails and all, to the key its centred window
  // was merged into. If that key has a state of its own, the moved state
  // ends instead, and its windows join that one's strip at the next sync.
  rehome(
    monitorCount: number,
    whereIs: (window: MetaWindow) => { workspaceId: number; monitorIndex: number },
  ): void {
    for (const state of [...this.states.values()]) {
      if (state.monitorIndex < monitorCount) continue;
      const to = whereIs(state.centred);
      const from = key(state.workspaceId, state.monitorIndex);
      if (this.states.has(key(to.workspaceId, to.monitorIndex))) {
        this.exit(state.workspaceId, state.monitorIndex, "its monitor is gone");
        continue;
      }
      this.states.delete(from);
      state.workspaceId = to.workspaceId;
      state.monitorIndex = to.monitorIndex;
      this.states.set(key(to.workspaceId, to.monitorIndex), state);
      this.log.info("moved: %s -> workspace %d monitor %d (its monitor is gone)", from, to.workspaceId, to.monitorIndex);
    }
  }

  // Shows a thumbnail's window again, its next placement starting from where
  // the thumbnail is drawn, so it grows out of it rather than jumping out
  // from behind the centred window. The relayout that places it must follow
  // in the same turn (it does: every caller runs inside one).
  private releaseFromThumbnail(thumb: Thumb): void {
    const from = this.hooks.animationsEnabled() && !isDestroyed(thumb.box) ? this.drawnRect(thumb) : null;
    this.release(thumb, true);
    if (from && belongsOnScreen(thumb.window)) this.hooks.animateFrom(thumb.window, from);
  }

  // Makes `window` the centred window of the state it belongs to, if it is a
  // thumbnail there. The swap itself happens at the next sync. Returns
  // whether anything changed.
  promote(window: MetaWindow): boolean {
    for (const state of this.states.values()) {
      if (inStrip(state, window) && state.centred !== window) {
        this.log.debug("promote %s", window.get_title?.() ?? "unknown");
        state.centred = window;
        return true;
      }
    }
    return false;
  }

  // A window is gone (closed, released). Its thumbnail is dropped without
  // showing anything: the actor may already be destroyed.
  forget(window: MetaWindow): void {
    for (const state of this.states.values()) {
      const thumb = state.thumbs.get(window);
      if (thumb) {
        this.release(thumb, false);
        state.thumbs.delete(window);
      }
      const p = state.parked.get(window);
      if (p) {
        state.parked.delete(window);
        this.unpark(p, false);
      }
    }
    this.pendingReleases = this.pendingReleases.filter((t) => {
      if (t.window !== window) return true;
      this.release(t, false);
      return false;
    });
    this.pendingUnparks = this.pendingUnparks.filter((p) => {
      if (p.window !== window) return true;
      this.unpark(p, false);
      return false;
    });
    this.checkSelection();
  }

  // Brings one key's actors in line with its state: the centred window shown,
  // every other member a thumbnail in `layout`'s slots, in the state's slot
  // order. Called by the Coordinator's relayout, before it applies frames.
  sync(workspaceId: number, monitorIndex: number, members: MetaWindow[], layout: FocusLayout): void {
    const state = this.states.get(key(workspaceId, monitorIndex));
    if (!state) return;
    const animate = this.hooks.animationsEnabled();
    const memberSet = new Set(members);
    // The mode's first sync: its thumbnails appear in their slots rather
    // than flying there (see retire, its way out).
    const entering = state.shown === null;

    for (const [window, thumb] of [...state.thumbs]) {
      if (!memberSet.has(window)) {
        this.releaseFromThumbnail(thumb);
        state.thumbs.delete(window);
      }
    }
    for (const [window, p] of [...state.parked]) {
      if (!memberSet.has(window)) {
        state.parked.delete(window);
        this.unpark(p, true);
      }
    }

    // Promotion: shown at its square frame, its placement to the centred
    // frame starting from where its thumbnail is drawn.
    const promoted = state.thumbs.get(state.centred);
    if (promoted) {
      state.thumbs.delete(state.centred);
      const from = animate && !keepsFrame(promoted.window) ? this.drawnRect(promoted) : null;
      this.release(promoted, true);
      if (from) this.hooks.animateFrom(promoted.window, from);
    }
    // One scrolled out of sight (Alt+Tab, the dock) has nowhere to grow
    // from: it fades in at the centred frame once drawn there.
    const promotedParked = state.parked.get(state.centred);
    if (promotedParked) {
      state.parked.delete(state.centred);
      const w = promotedParked.window;
      if (animate && !keepsFrame(w) && belongsOnScreen(w)) this.hooks.revealOnNextPlacement(w);
      this.unpark(promotedParked, true);
    }

    const swappedOut = state.shown !== state.centred ? state.shown : null;
    const others = this.slotOrder(state, memberSet, members);
    const visible = workspaceId === this.hooks.activeWorkspaceId();
    state.capacity = Math.max(1, layout.capacity);
    state.stripArea = copyRect(layout.strip);
    if (entering) state.first = 0;
    // The window swapped out takes the promoted one's slot, kept in view.
    const swappedAt = swappedOut ? others.indexOf(swappedOut) : -1;
    state.first = swappedAt >= 0
      ? revealFirst(state.first, swappedAt, others.length, state.capacity)
      : clampFirst(state.first, others.length, state.capacity);

    others.forEach((window, i) => {
      const slot = layout.slots[i - state.first] ?? null;
      if (!slot) {
        // Out of sight. A window there as the mode starts fades out where it
        // is, through a live clone: it keeps its frame, so no still is
        // needed.
        const thumb = state.thumbs.get(window);
        if (thumb) {
          state.thumbs.delete(window);
          this.scrollOut(thumb, animate);
        }
        if (!state.parked.has(window)) {
          const ghostBelow = !thumb && entering && animate && visible ? state.centred : null;
          const p = this.park(window, ghostBelow);
          if (p) state.parked.set(window, p);
        }
        return;
      }
      let thumb = state.thumbs.get(window);
      let appear = false;
      const made = !thumb;
      if (!thumb) {
        // Scrolled into view: it appears in its slot, as the mode's first
        // thumbnails do, its window resizing to its square frame meanwhile.
        const p = state.parked.get(window);
        if (p) {
          state.parked.delete(window);
          this.unpark(p, false);
        }
        appear = (entering || p !== undefined) && animate && visible;
        thumb = this.makeThumbnail(window, slot, entering && appear ? state.centred : null, p !== undefined) ?? undefined;
        if (!thumb) return;
        state.thumbs.set(window, thumb);
      }
      thumb.box.visible = visible;
      this.moveTo(thumb, slot, animate);
      if (appear) this.appear(thumb);
      // A selection that scrolled it into view shows on it now.
      if (made && this.selection?.state === state && this.selection.window === window) this.setHighlight(thumb);
    });
    this.syncMarks(state, layout, others.length, visible);
    if (state.followPointer) {
      state.followPointer = false;
      this.followPointer(state);
    }
    this.restackState(state);
    this.checkSelection();
  }

  // The thumbnails' order after a sync, kept in the state. The window that
  // was centred takes over the slot of the one that replaced it, or the first
  // slot when that one had none (it opened or moved in centred); windows that
  // left free their slots, and the rest close up behind them; windows that
  // joined are added at the end, most recently used first (as all of them
  // are when the mode starts).
  private slotOrder(state: State, memberSet: Set<MetaWindow>, members: MetaWindow[]): MetaWindow[] {
    const previous = state.shown;
    if (previous !== state.centred) {
      const i = state.order.indexOf(state.centred);
      const stays = previous !== null && memberSet.has(previous);
      if (i >= 0) {
        if (stays) state.order[i] = previous;
        else state.order.splice(i, 1);
      } else if (stays) {
        state.order.unshift(previous);
      }
    }
    const order = state.order.filter((w) => memberSet.has(w) && w !== state.centred);
    const placed = new Set(order);
    for (const window of this.mostRecentFirst(members)) {
      if (window !== state.centred && !placed.has(window)) order.push(window);
    }
    state.order = order;
    state.shown = state.centred;
    return order;
  }

  // Shows or hides each state's thumbnails with its workspace.
  onActiveWorkspaceChanged(): void {
    const active = this.hooks.activeWorkspaceId();
    for (const state of this.states.values()) {
      for (const thumb of state.thumbs.values()) {
        thumb.box.visible = state.workspaceId === active;
      }
      for (const mark of state.marks ? [state.marks.before, state.marks.after] : []) {
        if (!isDestroyed(mark)) mark.visible = state.workspaceId === active && mark.label !== "";
      }
      if (state.marks && !isDestroyed(state.marks.area)) state.marks.area.visible = state.workspaceId === active;
    }
  }

  // Ends every state and shows every window at once: nothing is animated,
  // and nothing waits for a relayout (disable, lock).
  endAllNow(reason: string): void {
    this.exitAll(reason);
    const thumbs = this.pendingReleases;
    this.pendingReleases = [];
    for (const thumb of thumbs) this.release(thumb, true);
    const parked = this.pendingUnparks;
    this.pendingUnparks = [];
    for (const p of parked) this.unpark(p, true);
    for (const box of [...this.fading]) {
      this.fading.delete(box);
      if (!isDestroyed(box)) box.destroy();
    }
    for (const ghost of [...this.ghosts]) {
      this.ghosts.delete(ghost);
      ghost.destroy();
    }
    this.disconnectIfIdle();
  }

  // Most recently used first, as GNOME's own window switcher orders them.
  mostRecentFirst(windows: MetaWindow[]): MetaWindow[] {
    if (windows.length < 2) return windows;
    const workspace = windows[0].get_workspace();
    let tabList: MetaWindow[] = [];
    try {
      tabList = global.display.get_tab_list?.(Meta.TabList.NORMAL, workspace) ?? [];
    } catch (e) {
      this.log.debug("get_tab_list failed: %s", String(e));
    }
    const rank = new Map(tabList.map((w, i) => [w, i]));
    return [...windows].sort(
      (a, b) => (rank.get(a) ?? Number.MAX_SAFE_INTEGER) - (rank.get(b) ?? Number.MAX_SAFE_INTEGER),
    );
  }

  private disconnectIfIdle(): void {
    if (this.states.size === 0 && this.pendingReleases.length === 0 && this.pendingUnparks.length === 0 &&
      this.restackedId !== null) {
      global.display.disconnect(this.restackedId);
      this.restackedId = null;
      if (this.uiGroupChildAddedId !== null) Main.uiGroup.disconnect(this.uiGroupChildAddedId);
      this.uiGroupChildAddedId = null;
    }
  }

  // The shell's workspace-switch slide (workspaceAnimation.js) draws each
  // monitor as a MonitorGroup, added to Main.uiGroup above the window group,
  // holding a WorkspaceGroup per workspace made of clones of window actors.
  // The thumbnails are not window actors, so they would be missing from the
  // slide, and only appear once it ends (PR-57b). Each state's thumbnails are
  // cloned into its workspace's layer, just below the centred window's clone
  // as in the window group. That holds when the slide starts: a restack
  // during it re-stacks the window clones and may put the thumbnails' above
  // the centred one, which is harmless since they do not overlap. The layer
  // is destroyed, clones and all, when the slide ends. Reads the shell's
  // private `_workspaceGroups` and `_monitor`: anything unexpected leaves the
  // slide as the shell made it.
  private addToSlide(child: unknown): void {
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
      const state = this.states.get(key(workspaceId, monitor.index));
      if (!state) continue;
      const centred = state.centred.get_compositor_private?.();
      const anchor = ws.get_children().find((c) => c.source !== undefined && c.source === centred) ?? null;
      for (const thumb of state.thumbs.values()) {
        if (isDestroyed(thumb.box)) continue;
        const clone = new Clutter.Clone({ source: thumb.box });
        clone.set_size(thumb.box.width, thumb.box.height);
        clone.set_pivot_point(0, 0);
        clone.set_scale(thumb.box.scale_x, thumb.box.scale_y);
        clone.set_position(thumb.box.x - monitor.x, thumb.box.y - monitor.y);
        if (anchor) ws.insert_child_below(clone, anchor);
        else ws.add_child(clone);
      }
      this.log.debug("workspace slide: %d thumbnails on workspace %d monitor %d", state.thumbs.size, workspaceId, monitor.index);
    }
  }

  // Hides `window` behind a thumbnail that starts drawn exactly where the
  // window is drawn now, and eases to its slot from there. With
  // `appearBelow` (the centred window, as the mode starts) it starts in its
  // slot instead, and the window fades out where it is, under that one.
  // With `inSlot` (a window scrolled into view, already hidden) it starts in
  // its slot, with nothing to fade out.
  private makeThumbnail(
    window: MetaWindow,
    slot: WorkAreaRect,
    appearBelow: MetaWindow | null = null,
    inSlot = false,
  ): Thumb | null {
    const actor = window.get_compositor_private?.() as Actor | null;
    const frame = frameOf(window);
    if (!actor || isDestroyed(actor) || !frame) return null;
    const buffer = bufferOf(window, frame);
    const id = Number(window.get_id?.() ?? -1);

    // Where the window is drawn, its own animation included.
    const drawn = drawnFrame(frame, buffer, {
      translationX: actor.translation_x ?? 0,
      translationY: actor.translation_y ?? 0,
      scaleX: actor.scale_x ?? 1,
      scaleY: actor.scale_y ?? 1,
    });

    const size = Math.max(1, slot.width);
    const box = new St.Widget({ reactive: true, track_hover: true, name: `${CLONE_NAME_PREFIX}${id}` });
    box.set_size(size, size);
    const content = new St.Widget();
    content.set_size(size, size);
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
      clone.add_effect_with_name("gnome-tiling-rounded", rounded.effect);
      clip = rounded.clip;
    } catch (e) {
      // Square corners, then: the shadow still sets it apart.
      this.log.warn("rounded corners unavailable: %s", String(e));
    }
    content.add_child(selection);
    const icon = this.makeIcon(window);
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

    const thumb: Thumb = {
      window, actor, box, content, shadow, clone, clip, icon, caption, close, selection,
      radius: 0, cloneScale: 1, size, zoom: 1, decor: 1, flight: null, slot: copyRect(slot), frame, buffer, signals: [],
    };
    if (appearBelow || inSlot) {
      this.layoutBox(thumb);
      box.set_position(slot.x, slot.y);
      if (appearBelow) this.ghost(window, actor, drawn, appearBelow);
    } else {
      // It flies in from the window, still looking like one.
      if (this.hooks.animationsEnabled()) thumb.decor = 0;
      this.layoutBox(thumb);
      this.setDrawnAt(thumb, drawn);
    }

    const activate = (event: unknown): boolean => {
      // St.Button takes its clicks through a gesture, which leaves the press
      // to bubble up here: a press on the close button is the button's.
      const target = global.stage.get_event_actor?.(event) ?? null;
      if (target !== null ? close.contains(target) : close.hover) return Clutter.EVENT_PROPAGATE;
      // Focus is the one way a thumbnail is promoted: clicking only focuses
      // its window, and the Coordinator's focus handler does the rest, as it
      // does for Alt+Tab, the dock, or an app activating itself.
      window.activate?.(global.get_current_time());
      return Clutter.EVENT_STOP;
    };
    thumb.signals.push({
      target: box,
      id: box.connect("button-press-event", (_actor: unknown, event: unknown) => activate(event)),
    });
    thumb.signals.push({
      target: box,
      id: box.connect("touch-event", (_actor: unknown, event: unknown) => {
        const type = (event as { type?(): number }).type?.();
        return type === Clutter.EventType.TOUCH_BEGIN ? activate(event) : Clutter.EVENT_PROPAGATE;
      }),
    });
    thumb.signals.push({
      target: close,
      id: close.connect("clicked", () => {
        this.log.debug("close %s from its thumbnail", window.get_title?.() ?? "unknown");
        window.delete?.(global.get_current_time());
      }),
    });
    thumb.signals.push({ target: box, id: box.connect("notify::hover", () => this.setHighlight(thumb)) });
    thumb.signals.push({
      target: box,
      id: box.connect("scroll-event", (_actor: unknown, event: unknown) => {
        const state = this.stateOf(window);
        return state ? this.onScroll(state, event) : Clutter.EVENT_PROPAGATE;
      }),
    });
    thumb.signals.push({
      target: window,
      id: window.connect("notify::title", () => {
        if (isDestroyed(caption)) return;
        caption.text = window.get_title?.() ?? "";
        this.layoutBox(thumb);
      }),
    });
    thumb.signals.push({
      target: actor,
      id: actor.connect("notify::visible", () => {
        if (actor.visible) actor.hide();
      }),
    });
    thumb.signals.push({
      target: window,
      id: window.connect("size-changed", () => this.onSizeChanged(thumb)),
    });
    // The actor takes its new size only once the window's new buffer is
    // committed, after size-changed: the rounded clip maps the clone's own
    // pixels, so it is refitted then too.
    for (const prop of ["notify::width", "notify::height"]) {
      thumb.signals.push({ target: actor, id: actor.connect(prop, () => this.onSizeChanged(thumb)) });
    }

    actor.remove_all_transitions?.();
    actor.hide();
    this.log.debug("thumbnail for %s", window.get_title?.() ?? "unknown");
    return thumb;
  }

  private makeIcon(window: MetaWindow): StWidget | null {
    try {
      const app = Shell.WindowTracker.get_default().get_window_app(window);
      const icon = app?.create_icon_texture(ICON_MAX_PX) ?? null;
      icon?.add_style_class_name("icon-dropshadow");
      return icon;
    } catch (e) {
      this.log.debug("no icon for %s: %s", window.get_title?.() ?? "unknown", String(e));
      return null;
    }
  }

  // A thumbnail of a mode just entered fades in at its slot, growing a
  // little; it takes the pointer once there.
  private appear(thumb: Thumb): void {
    const { box } = thumb;
    if (isDestroyed(box)) return;
    box.reactive = false;
    box.set_pivot_point(0.5, 0.5);
    box.opacity = 0;
    box.set_scale(APPEAR_SCALE, APPEAR_SCALE);
    box.ease({
      opacity: 255,
      scale_x: 1,
      scale_y: 1,
      duration: FADE_MS,
      mode: Clutter.AnimationMode.EASE_OUT_QUAD,
      onStopped: () => this.land(thumb),
    });
  }

  // A still image of the window, where it is drawn, fading out: the window
  // itself is hidden at once, and resized to its square frame behind the
  // centred one. Stacked just below `below`'s actor, as thumbnails are, so
  // the centred window grows over it. Without a snapshot (the shell cannot
  // paint the window) it just goes.
  private ghost(window: MetaWindow, actor: Actor, drawn: WorkAreaRect, below: MetaWindow): void {
    let content: unknown = null;
    try {
      content = actor.paint_to_content?.(window.get_frame_rect?.() ?? null);
    } catch (e) {
      this.log.debug("no snapshot of %s: %s", window.get_title?.() ?? "unknown", String(e));
    }
    if (!content) return;
    const ghost = new St.Widget({ reactive: false, content, name: `gnome-tiling-ghost:${window.get_id?.() ?? 0}` });
    ghost.set_position(Math.round(drawn.x), Math.round(drawn.y));
    ghost.set_size(Math.round(drawn.width), Math.round(drawn.height));
    this.fadeGhost(ghost, actor, below);
  }

  // A window scrolled out of sight as the mode starts fades out through a
  // live clone instead of a still: it keeps its frame (it gets no square
  // one), so the clone shows it as it was, and costs no copy of the window
  // (PR-57c: the stills were most of the mode's start with many windows).
  private cloneGhost(window: MetaWindow, actor: Actor, below: MetaWindow): void {
    const frame = frameOf(window);
    if (!frame || frame.width <= 0 || frame.height <= 0) return;
    const buffer = bufferOf(window, frame);
    const drawn = drawnFrame(frame, buffer, {
      translationX: actor.translation_x ?? 0,
      translationY: actor.translation_y ?? 0,
      scaleX: actor.scale_x ?? 1,
      scaleY: actor.scale_y ?? 1,
    });
    const kx = drawn.width / frame.width;
    const ky = drawn.height / frame.height;
    const ghost = new St.Widget({ reactive: false, name: `gnome-tiling-ghost:${window.get_id?.() ?? 0}` });
    const clone = new Clutter.Clone({ source: actor });
    ghost.add_child(clone);
    const width = Math.round((actor.width || buffer.width) * kx);
    const height = Math.round((actor.height || buffer.height) * ky);
    clone.set_size(width, height);
    ghost.set_size(width, height);
    ghost.set_position(Math.round(drawn.x - (frame.x - buffer.x) * kx), Math.round(drawn.y - (frame.y - buffer.y) * ky));
    this.fadeGhost(ghost, actor, below);
  }

  // Stacks a ghost just below `below`'s actor and fades it out.
  private fadeGhost(ghost: StWidget, actor: Actor, below: MetaWindow): void {
    const parent = actor.get_parent?.() ?? global.window_group;
    parent.add_child(ghost);
    const anchor = below.get_compositor_private?.();
    try {
      if (anchor && anchor !== actor) parent.set_child_below_sibling(ghost, anchor);
      else parent.set_child_above_sibling(ghost, actor);
    } catch (e) {
      this.log.debug("ghost restack failed: %s", String(e));
    }
    this.ghosts.add(ghost);
    ghost.ease({
      opacity: 0,
      duration: FADE_MS,
      mode: Clutter.AnimationMode.EASE_OUT_QUAD,
      onStopped: () => {
        if (this.ghosts.delete(ghost)) ghost.destroy();
      },
    });
  }

  // The window changed size (it reached its square frame, or resized
  // itself): fit the clone to it again. The box, and so the thumbnail's
  // place and motion, is unaffected.
  private onSizeChanged(thumb: Thumb): void {
    if (isDestroyed(thumb.box)) return;
    const frame = frameOf(thumb.window);
    if (!frame) return;
    thumb.frame = frame;
    thumb.buffer = bufferOf(thumb.window, frame);
    this.layoutBox(thumb);
  }

  // Lays the box out for its size: the window's frame fitted inside it,
  // centred, with its aspect ratio kept (a square window fills it exactly),
  // rounded and shadowed; the icon centred on its bottom edge, half
  // over it, as the overview places a window's icon; the caption above the
  // icon and the close button in the top right corner.
  private layoutBox(thumb: Thumb): void {
    const { frame, buffer, box, content, shadow, clone, clip, icon, caption, close, selection, decor } = thumb;
    const size = side(thumb);
    const scale = frame.width > 0 && frame.height > 0
      ? Math.min(size / frame.width, size / frame.height)
      : 1;
    const w = Math.round(frame.width * scale);
    const h = Math.round(frame.height * scale);
    const x = Math.round((size - w) / 2);
    const y = Math.round((size - h) / 2);
    const radius = Math.min(CORNER_RADIUS_PX * decor, w / 2, h / 2);

    box.set_size(size, size);
    content.set_size(size, size);
    // The clone is sized by hand: a hidden source does not pass its
    // relayouts on, so a clone left to follow it keeps the window's size
    // from when it was hidden, and draws the grown window cropped. It is
    // given the size it is drawn at, and draws its source scaled to fit,
    // rather than given the window's size and scaled down: the rounded
    // corners' effect paints it offscreen at its own size, which was the
    // window's whole buffer (a 2600px square, for each thumbnail, on a 4K
    // monitor at 150%, the shell rendering clients at twice the size), and
    // stalled the shell for up to a quarter of a second on entering.
    const sourceW = thumb.actor.width || buffer.width;
    const sourceH = thumb.actor.height || buffer.height;
    thumb.cloneScale = scale;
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
    thumb.radius = radius;
    const out = SELECTION_BORDER_PX - 1;
    selection.set_position(x - out, y - out);
    selection.set_size(w + 2 * out, h + 2 * out);
    if (selection.visible) this.styleSelection(thumb);

    // Sized for the slot whatever the box's size, so it does not grow with
    // a thumbnail in flight.
    const px = iconSize(thumb.size);
    if (icon) {
      icon.set_size(px, px);
      icon.set_position(Math.round((size - px) / 2), Math.round(size - px / 2));
      icon.opacity = Math.round(255 * decor);
    }
    caption.ensure_style();
    const [, captionW] = caption.get_preferred_width(-1);
    const [, captionH] = caption.get_preferred_height(-1);
    const cw = Math.max(0, Math.min(captionW, w - 2 * INSET_PX));
    caption.set_size(cw, captionH);
    caption.set_position(
      Math.round((size - cw) / 2),
      Math.round((icon ? size - px / 2 : y + h) - captionH - INSET_PX),
    );
    close.ensure_style();
    const [, closeW] = close.get_preferred_width(-1);
    close.set_position(Math.round(x + w - closeW - INSET_PX), y + INSET_PX);
  }

  // Grows the thumbnail under the pointer, or selected from the keyboard
  // (PR-57c), and shows its caption; the close button only under the
  // pointer, the accent border only on the selection. Puts it back when
  // neither holds.
  private setHighlight(thumb: Thumb): void {
    const { box, content, caption, close, selection } = thumb;
    if (isDestroyed(box)) return;
    const hover = box.hover;
    const selected = this.selection?.window === thumb.window && this.selectedThumb() === thumb;
    const highlighted = hover || selected;
    const wasHighlighted = caption.visible;
    const scale = highlighted ? HOVER_SCALE : 1;
    caption.visible = highlighted;
    const closeShown = hover || (selected && this.selection?.pointed === true);
    const showClose = closeShown && !close.visible;
    close.visible = closeShown;
    if (selected) this.styleSelection(thumb);
    selection.visible = selected;
    content.remove_all_transitions();
    if (!this.hooks.animationsEnabled()) {
      content.set_scale(scale, scale);
      return;
    }
    content.ease({
      scale_x: scale, scale_y: scale,
      duration: HOVER_MS,
      mode: Clutter.AnimationMode.EASE_OUT_QUAD,
    });
    const fadeIn = [...(highlighted && !wasHighlighted ? [caption] : []), ...(showClose ? [close] : [])];
    if (fadeIn.length > 0) {
      for (const widget of fadeIn) {
        widget.opacity = 0;
        widget.ease({ opacity: 255, duration: HOVER_MS, mode: Clutter.AnimationMode.EASE_OUT_QUAD });
      }
    }
  }

  private styleSelection(thumb: Thumb): void {
    const out = SELECTION_BORDER_PX - 1;
    thumb.selection.set_style(
      `border: ${SELECTION_BORDER_PX}px solid ${readAccentHex()}; border-radius: ${thumb.radius + out}px;`,
    );
  }

  // Where, inside the box, the window's frame is drawn: the clone's frame
  // rect, through the content's hover scale about its centre.
  private innerRect(thumb: Thumb): WorkAreaRect {
    const { content, clone, frame, buffer } = thumb;
    const size = side(thumb);
    const hs = content.scale_x;
    const c = size / 2;
    const k = thumb.cloneScale;
    const x = clone.x + (frame.x - buffer.x) * k;
    const y = clone.y + (frame.y - buffer.y) * k;
    return {
      x: c + (x - c) * hs,
      y: c + (y - c) * hs,
      width: frame.width * k * hs,
      height: frame.height * k * hs,
    };
  }

  // The window's frame as the thumbnail draws it right now, on the stage.
  private drawnRect(thumb: Thumb): WorkAreaRect {
    const { box } = thumb;
    const inner = this.innerRect(thumb);
    return { x: box.x + inner.x, y: box.y + inner.y, width: inner.width, height: inner.height };
  }

  // Sizes and places the box so the window's frame is drawn over `rect`.
  private setDrawnAt(thumb: Thumb, rect: WorkAreaRect): void {
    const { box, frame, content } = thumb;
    // The clone fits the frame's longer side to the box's side.
    const hs = content.scale_x || 1;
    thumb.zoom = frame.width > 0 && frame.height > 0
      ? Math.max(1 / thumb.size, (rect.width * Math.max(frame.width, frame.height)) / (frame.width * hs * thumb.size))
      : 1;
    this.layoutBox(thumb);
    const inner = this.innerRect(thumb);
    box.set_position(Math.round(rect.x - inner.x), Math.round(rect.y - inner.y));
  }

  // Flies the box to `slot`. It is laid out afresh at every frame, at the
  // size it is drawn, rather than scaled: a box laid out for the slot and
  // scaled up to the window's size (seven times, for a window the screen's
  // width) scales its corners, shadow and icon with it. It takes no pointer
  // in flight, so it neither grows nor shows its title under a pointer it
  // crosses on the way.
  private moveTo(thumb: Thumb, slot: WorkAreaRect, animate: boolean): void {
    const { box } = thumb;
    if (isDestroyed(box)) return;
    this.stopFlight(thumb);
    thumb.slot = copyRect(slot);
    if (slot.width !== thumb.size) {
      // The slots shrank or grew (a thumbnail came or went): lay the box out
      // for the new size, keeping it drawn where it is.
      const drawn = this.drawnRect(thumb);
      thumb.size = Math.max(1, slot.width);
      this.setDrawnAt(thumb, drawn);
    }
    const from = { x: box.x, y: box.y, zoom: thumb.zoom, decor: thumb.decor };
    const arrived = from.x === slot.x && from.y === slot.y && from.zoom === 1 && from.decor === 1;
    // A hidden box (another workspace's) has no frames to animate in.
    if (!animate || arrived || !box.visible) {
      thumb.zoom = 1;
      thumb.decor = 1;
      this.layoutBox(thumb);
      box.set_position(slot.x, slot.y);
      this.land(thumb);
      return;
    }
    box.reactive = false;
    const flight = new Clutter.Timeline({ duration: ANIMATION_MS, actor: box });
    flight.set_progress_mode(Clutter.AnimationMode.EASE_OUT_QUAD);
    const step = (): void => {
      if (isDestroyed(box)) return;
      const p = flight.get_progress();
      thumb.zoom = from.zoom + (1 - from.zoom) * p;
      thumb.decor = from.decor + (1 - from.decor) * p;
      this.layoutBox(thumb);
      box.set_position(Math.round(from.x + (slot.x - from.x) * p), Math.round(from.y + (slot.y - from.y) * p));
    };
    flight.connect("new-frame", step);
    flight.connect("completed", () => {
      if (thumb.flight !== flight) return;
      thumb.flight = null;
      step();
      this.land(thumb);
    });
    thumb.flight = flight;
    flight.start();
  }

  private stopFlight(thumb: Thumb): void {
    const flight = thumb.flight;
    thumb.flight = null;
    flight?.stop();
  }

  // In its slot: it takes the pointer again, and the hover it missed. Read
  // from a fresh pick: the shell's own idea of what is under a pointer that
  // did not move goes stale while thumbnails move under it (a scroll), and
  // would leave a thumbnail that moved away highlighted.
  private land(thumb: Thumb): void {
    const { box } = thumb;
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

  // The strip scrolled under a pointer that did not move: the highlight
  // goes at once to the thumbnail arriving under it, by the slots they are
  // flying to, and each one's landing confirms it. During a keyboard
  // selection (whose grab keeps hover from changing) the selection goes
  // there instead, as the pointer's moves take it.
  private followPointer(state: State): void {
    const [x, y] = global.get_pointer();
    const sel = this.selection;
    if (sel?.state === state) {
      const under = [...state.thumbs.values()].find((t) => !isDestroyed(t.box) && within(t.slot, x, y));
      if (under && under.window !== sel.window) this.select(state.workspaceId, state.monitorIndex, under.window, true);
      return;
    }
    for (const thumb of state.thumbs.values()) {
      if (isDestroyed(thumb.box) || !thumb.box.visible) continue;
      const over = within(thumb.slot, x, y);
      if (thumb.box.hover !== over) thumb.box.hover = over;
    }
  }

  // Keeps every thumbnail directly below its centred window in the window
  // group. An actor added to the group lands on top of everything, and
  // Mutter only reorders window actors when it restacks, so anything else
  // drifts to the top: thumbnails would cover a centred window that
  // maximizes or goes fullscreen, and any dialog or floating window over the
  // strip, and take their clicks. Just below the centred window, they are
  // covered by what covers it.
  private restack(): void {
    for (const state of this.states.values()) this.restackState(state);
  }

  private restackState(state: State): void {
    const anchor = state.centred.get_compositor_private?.();
    if (!anchor || isDestroyed(anchor)) return;
    // Each goes directly below the anchor, over the ones before it: the
    // scroll area first, under everything else of the strip.
    const marks = state.marks ? [state.marks.before, state.marks.after] : [];
    const area = state.marks ? [state.marks.area] : [];
    for (const box of [...area, ...[...state.thumbs.values()].map((t) => t.box), ...marks]) {
      if (isDestroyed(box)) continue;
      try {
        global.window_group.set_child_below_sibling(box, anchor);
      } catch (e) {
        this.log.debug("restack failed: %s", String(e));
      }
    }
  }

  // Undoes a thumbnail: disconnects everything, destroys the box (and the
  // clone and icon in it) and, with `show`, makes the window visible again
  // at its own frame.
  // With `keepBox`, the box is left to the caller (see retire).
  private release(thumb: Thumb, show: boolean, keepBox = false): void {
    this.stopFlight(thumb);
    for (const { target, id } of thumb.signals) {
      try {
        target.disconnect(id);
      } catch {
        // The box or the window's GObject is already gone.
      }
    }
    thumb.signals = [];
    if (!keepBox && !isDestroyed(thumb.box)) thumb.box.destroy();
    if (show && !isDestroyed(thumb.actor) && belongsOnScreen(thumb.window)) {
      thumb.actor.show();
    }
  }
}

// How many thumbnails a scroll event moves the strip: a wheel notch one, a
// touchpad's travel as far, summed in the state across events. Events the
// shell emulates from smooth ones are skipped, as its own sliders do.
function scrollSteps(state: State, event: unknown): number {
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
      state.scrollRemainder += Math.abs(dy) >= Math.abs(dx) ? dy : dx;
      const steps = Math.trunc(state.scrollRemainder);
      state.scrollRemainder -= steps;
      return steps;
    }
    default:
      return 0;
  }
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

// The box's side, as it is laid out now.
function side(thumb: Thumb): number {
  return Math.max(1, Math.round(thumb.size * thumb.zoom));
}

function within(r: WorkAreaRect, x: number, y: number): boolean {
  return x >= r.x && x < r.x + r.width && y >= r.y && y < r.y + r.height;
}

// Whether the stage point (x, y) falls in the actor's drawn extents.
function hits(actor: unknown, x: number, y: number): boolean {
  const a = actor as { get_transformed_position(): [number, number]; get_transformed_size(): [number, number] };
  const [ax, ay] = a.get_transformed_position();
  const [aw, ah] = a.get_transformed_size();
  return x >= ax && x < ax + aw && y >= ay && y < ay + ah;
}
