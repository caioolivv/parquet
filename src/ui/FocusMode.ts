// SPDX-License-Identifier: GPL-3.0-or-later

import Clutter from "gi://Clutter";
import GLib from "gi://GLib";
import Meta from "gi://Meta";
import St from "gi://St";

import * as Main from "resource:///org/gnome/shell/ui/main.js";

import { clampFirst, type FocusLayout, revealFirst } from "../model/FocusLayout.js";
import { Logger } from "../model/Logger.js";
import { work } from "../model/Stats.js";
import type { MetaWindow, MetaWindowActor, WorkAreaRect } from "../model/types.js";
import { belongsOnScreen, type WindowHider } from "../shell/WindowHider.js";
import {
  dropMarks,
  Fader,
  forEachSlideLayer,
  makeMarks,
  type Marks,
  placeMarks,
  restackBelow,
  scrollSteps,
  showMarks,
} from "./StripChrome.js";
import {
  appearBox,
  bufferOf,
  copyRect,
  drawnNow,
  FADE_MS,
  frameOf,
  iconOverhangFor,
  Thumbnail,
  type ThumbnailStyle,
} from "./Thumbnail.js";

// Focus mode: on one (workspace, monitor), one window is centered and the
// others are live square thumbnails in a strip (Thumbnail). The layout tree
// is untouched: every other window gets a square frame hidden behind the
// centered one, and promoting one or leaving the mode is an ordinary placement
// animated from where the thumbnail is drawn (LayoutApplier.animateFrom).

// How focus mode's thumbnails look: 200px by default.
const FOCUS_STYLE: ThumbnailStyle = {
  iconShare: 0.3,
  iconMinPx: 24,
  iconMaxPx: 64,
  cornerRadiusPx: 20,
  hoverScale: 1.05,
  insetPx: 6,
  namePrefix: "parquet-thumb:",
};

type Thumb = Thumbnail;

// A strip window scrolled out of sight: hidden, with no thumbnail,
// no clone and no square frame (the Coordinator gives it no frame at all,
// so it keeps its tile's until it is scrolled into view or the mode ends).
interface Parked {
  window: MetaWindow;
  actor: MetaWindowActor;
}

interface State {
  workspaceId: number;
  monitorIndex: number;
  centered: MetaWindow;
  // The centered window as of the last sync, to tell a promotion from it.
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
  // for it lets go.
  selectionEnded(): void;
  // The strip scrolled: lay its key out again, which mounts the thumbnails
  // scrolled into view and gives their windows their square frames.
  relayout(): void;
}

export interface FocusModeInfo {
  workspaceId: number;
  monitorIndex: number;
  centered: MetaWindow;
  thumbnails: MetaWindow[];
  selected?: MetaWindow | null;
}

function key(workspaceId: number, monitorIndex: number): string {
  return `${workspaceId}:${monitorIndex}`;
}

// How far the icon of a thumbnail `size` pixels square hangs below it, for
// the layout to leave room for.
export function iconOverhang(size: number): number {
  return iconOverhangFor(FOCUS_STYLE, size);
}

// Whether a promoted window keeps its own frame: a maximized or fullscreen
// one is not placed, so no placement would take up an animation hint or a
// reveal, and a reveal left set would hide its next placement.
function keepsFrame(window: MetaWindow): boolean {
  return window.maximized_horizontally || window.maximized_vertically || window.is_fullscreen();
}

export class FocusMode {
  private readonly log = new Logger("FocusMode");
  private readonly states = new Map<string, State>();
  private readonly hooks: FocusModeHooks;
  private readonly hider: WindowHider;
  // Thumbnails of states that ended, kept on screen until the relayout that
  // takes their windows back to their tiles (flushReleases): shown any
  // earlier, a window would be drawn at its hidden square frame for a frame.
  private pendingReleases: Thumb[] = [];
  // Likewise the windows of states that ended that were scrolled out of
  // sight: shown at their tiles by the same relayout.
  private pendingUnparks: Parked[] = [];
  // Boxes of a mode that ended, fading out (see retire).
  private readonly fader = new Fader();
  private readonly overviewFader = new Fader();
  private overviewIds: number[] = [];
  // Snapshots of windows going to the strip, fading out where they were.
  private readonly ghosts = new Set<St.Widget>();
  // display `restacked`, connected while any thumbnail may exist.
  private restackedId: number | null = null;
  // Main.uiGroup `child-added`, connected with `restacked`: where the
  // workspace-switch slide adds its layers (addToSlide).
  private uiGroupChildAddedId: number | null = null;
  // The thumbnail selected from the keyboard: one at most, in one
  // state. Cleared whenever that thumbnail or its state goes away.
  // `pointed`: the pointer is over the selected thumbnail, which then shows
  // its close button as on hover (the grab keeps the thumbnails' own hover
  // from changing while a selection holds the pointer).
  private selection: { state: State; window: MetaWindow; pointed: boolean } | null = null;

  constructor(hooks: FocusModeHooks, hider: WindowHider) {
    this.hooks = hooks;
    this.hider = hider;
  }

  isActive(workspaceId: number, monitorIndex: number): boolean {
    return this.states.has(key(workspaceId, monitorIndex));
  }

  isEmpty(): boolean {
    return this.states.size === 0;
  }

  // Thumbnail flights in progress: their timelines are the only sources
  // focus mode arms.
  pendingSources(): number {
    let armed = 0;
    for (const state of this.states.values()) {
      for (const thumb of state.thumbs.values()) if (thumb.isFlying()) armed += 1;
    }
    return armed;
  }

  centeredFor(workspaceId: number, monitorIndex: number): MetaWindow | null {
    return this.states.get(key(workspaceId, monitorIndex))?.centered ?? null;
  }

  // Picks the centered window outright: for the relayout when the one it had
  // is no longer there (closed, released), and for a focused window that
  // joins the key (opened or moved there). The one it replaces becomes a
  // thumbnail at the next sync. No-op without a state.
  setCentered(workspaceId: number, monitorIndex: number, window: MetaWindow): void {
    const state = this.states.get(key(workspaceId, monitorIndex));
    if (state) state.centered = window;
  }

  // The key whose state holds `window`, centered or as a thumbnail.
  keyOf(window: MetaWindow): { workspaceId: number; monitorIndex: number } | null {
    for (const state of this.states.values()) {
      if (state.centered === window || inStrip(state, window)) {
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
      centered: s.centered,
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
    if (previous && previous !== thumb) previous.setHighlight();
    if (thumb) thumb.setHighlight();
    else this.scrollTo(state, this.strip(workspaceId, monitorIndex).indexOf(window));
    this.log.debug("selected %s", window.get_title() ?? "unknown");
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
    if (thumb) thumb.setHighlight();
    this.log.debug("selection ended (%s)", reason);
    this.hooks.selectionEnded();
  }

  // The window whose thumbnail is drawn under the stage point (x, y), on
  // any shown strip.
  thumbnailAt(x: number, y: number, only?: State): MetaWindow | null {
    for (const state of only ? [only] : this.states.values()) {
      for (const thumb of state.thumbs.values()) {
        if (!thumb.box.visible) continue;
        if (hits(thumb.box, x, y)) return thumb.window;
      }
    }
    return null;
  }

  // The thumbnails on screen, with where each is drawn, for picking a window
  // from the top bar's button.
  shownThumbnails(): Array<{ window: MetaWindow; actor: unknown; rect: WorkAreaRect }> {
    return [...this.states.values()].flatMap((state) =>
      [...state.thumbs.values()].flatMap((thumb) => {
        if (!thumb.box.visible) return [];
        const box = thumb.box as unknown as {
          get_transformed_position(): [number, number];
          get_transformed_size(): [number, number];
        };
        const [x, y] = box.get_transformed_position();
        const [width, height] = box.get_transformed_size();
        return [{ window: thumb.window, actor: thumb.box as unknown, rect: { x, y, width, height } }];
      }),
    );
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
    if (thumb) thumb.setHighlight();
  }

  // The window whose close button is shown under the stage point (x, y), on
  // the selected thumbnail.
  closeButtonAt(x: number, y: number): MetaWindow | null {
    const thumb = this.selectedThumb();
    if (!thumb || !thumb.close.visible) return null;
    return hits(thumb.close, x, y) ? thumb.window : null;
  }

  private selectedThumb(): Thumb | null {
    const sel = this.selection;
    return sel ? (sel.state.thumbs.get(sel.window) ?? null) : null;
  }

  // Ends the selection once its state, or its thumbnail, is gone.
  private checkSelection(): void {
    const sel = this.selection;
    if (!sel) return;
    const current = this.states.get(key(sel.state.workspaceId, sel.state.monitorIndex));
    if (current !== sel.state || !inStrip(sel.state, sel.window))
      this.clearSelection("its thumbnail is gone");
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
  enter(workspaceId: number, monitorIndex: number, centered: MetaWindow, order: MetaWindow[] = []): void {
    const k = key(workspaceId, monitorIndex);
    if (this.states.has(k)) return;
    this.states.set(k, {
      workspaceId,
      monitorIndex,
      centered,
      shown: null,
      order: [...order],
      thumbs: new Map(),
      parked: new Map(),
      first: 0,
      capacity: Number.MAX_SAFE_INTEGER,
      scrollRemainder: 0,
      marks: null,
      stripArea: null,
      followPointer: false,
    });
    if (this.restackedId === null) {
      this.overviewIds = [
        Main.overview.connect("showing", () => this.fadeOverviewOut()),
        Main.overview.connect("shown", () => this.overviewFader.cutShort()),
        Main.overview.connect("hiding", () => {
          this.overviewFader.cutShort();
          this.fadeOverviewIn();
        }),
        Main.overview.connect("hidden", () => this.finishOverviewFade()),
      ];
      this.restackedId = global.display.connect("restacked", () => this.restack());
      this.uiGroupChildAddedId = Main.uiGroup.connect(
        "child-added",
        (_group: Clutter.Actor, child: Clutter.Actor) => {
          try {
            this.addToSlide(child);
          } catch (e) {
            this.log.debug("workspace slide: %s", String(e));
          }
        },
      );
    }
    this.log.info(
      "on: workspace %d monitor %d, centered %s",
      workspaceId,
      monitorIndex,
      centered.get_title() ?? "unknown",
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
      const reveal = this.hooks.animationsEnabled() && belongsOnScreen(p.window) && !p.actor.is_destroyed();
      if (reveal) this.hooks.revealOnNextPlacement(p.window);
      this.unpark(p, true);
    }
    this.disconnectIfIdle();
  }

  // A thumbnail of a mode that ended fades out in its slot as a still of its
  // window, while the window is placed at its tile unanimated and fades in
  // once its client has redrawn there. The live clone cannot stay: the window
  // is hidden, clone and all, until then. Growing it out of its thumbnail
  // would draw it stretched, for every window at once.
  private retire(thumb: Thumb): void {
    const { box, window } = thumb;
    if (!this.hooks.animationsEnabled() || !box.visible || !belongsOnScreen(window)) {
      this.release(thumb, true);
      return;
    }
    thumb.stopFlight();
    thumb.freeze();
    this.hooks.revealOnNextPlacement(window);
    this.release(thumb, true, true);
    this.fader.fadeAway(box);
  }

  // A thumbnail scrolled out of sight fades out in its slot. Its window
  // stays hidden, at its square frame, parked by the caller.
  private scrollOut(thumb: Thumb, animate: boolean): void {
    if (!animate || !thumb.box.visible) {
      this.release(thumb, false);
      return;
    }
    this.release(thumb, false, true);
    this.fader.fadeAway(thumb.box);
  }

  // Hides a strip window scrolled out of sight. With `ghostBelow` (the
  // centered window, as the mode starts), it fades out where it is drawn,
  // under that one.
  private park(window: MetaWindow, ghostBelow: MetaWindow | null): Parked | null {
    const actor = window.get_compositor_private() as MetaWindowActor | null;
    if (!actor || actor.is_destroyed()) return null;
    if (ghostBelow && actor.visible) this.cloneGhost(window, actor, ghostBelow);
    const p: Parked = { window, actor };
    this.hider.hide(window, p, "focus");
    return p;
  }

  // Lets a parked window go: shown again with `show`, if it belongs on
  // screen.
  private unpark(p: Parked, show: boolean): void {
    this.hider.release(p.window, p, show);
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
    state.marks ??= makeMarks(
      global.window_group,
      (direction) => this.scrollBy(state, direction * Math.max(1, state.capacity)),
      (event) => this.onScroll(state, event),
    );
    const after = Math.max(0, count - state.first - layout.slots.length);
    placeMarks(state.marks, layout.strip, layout.marks, { before: state.first, after }, visible);
  }

  private dropMarks(state: State, fade: boolean): void {
    const marks = state.marks;
    if (!marks) return;
    state.marks = null;
    dropMarks(marks, fade ? this.fader : null);
  }

  // Drops thumbnails of windows no longer in their key's tree, re-picks a
  // centered window that left, and ends states left with fewer than two
  // windows. The sync does the same for the active workspace only; this keeps
  // other workspaces' states from holding a window that left.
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
      } else if (!members.has(state.centered)) {
        // The centered window left (sent to another workspace, followed
        // there): the most recently used one left takes its place, so no
        // window is named in two states and the slide finds its clone.
        state.centered = this.mostRecentFirst([...members])[0];
      }
    }
    this.checkSelection();
  }

  // Monitors changed. A state whose monitor is gone (its index is now past
  // the last one) moves, thumbnails and all, to the key its centered window
  // was merged into. If that key has a state of its own, the moved state
  // ends instead, and its windows join that one's strip at the next sync.
  rehome(
    monitorCount: number,
    whereIs: (window: MetaWindow) => { workspaceId: number; monitorIndex: number },
  ): void {
    for (const state of [...this.states.values()]) {
      if (state.monitorIndex < monitorCount) continue;
      const to = whereIs(state.centered);
      const from = key(state.workspaceId, state.monitorIndex);
      if (this.states.has(key(to.workspaceId, to.monitorIndex))) {
        this.exit(state.workspaceId, state.monitorIndex, "its monitor is gone");
        continue;
      }
      this.states.delete(from);
      state.workspaceId = to.workspaceId;
      state.monitorIndex = to.monitorIndex;
      this.states.set(key(to.workspaceId, to.monitorIndex), state);
      this.log.info(
        "moved: %s -> workspace %d monitor %d (its monitor is gone)",
        from,
        to.workspaceId,
        to.monitorIndex,
      );
    }
  }

  // Follows workspaces that changed index; a state whose workspace is gone
  // ends.
  renumberWorkspaces(indexOf: (workspaceId: number) => number | null): void {
    for (const state of [...this.states.values()]) {
      if (indexOf(state.workspaceId) === null) {
        this.exit(state.workspaceId, state.monitorIndex, "its workspace is gone");
      }
    }
    // All out, then all back in, so none lands on one not yet moved.
    const states = [...this.states.values()];
    this.states.clear();
    for (const state of states) {
      state.workspaceId = indexOf(state.workspaceId) ?? state.workspaceId;
      this.states.set(key(state.workspaceId, state.monitorIndex), state);
    }
  }

  // Shows a thumbnail's window again, its next placement starting from where
  // the thumbnail is drawn, so it grows out of it rather than jumping out
  // from behind the centered window. The relayout that places it must follow
  // in the same turn (it does: every caller runs inside one).
  private releaseFromThumbnail(thumb: Thumb): void {
    const from = this.hooks.animationsEnabled() ? thumb.drawnRect() : null;
    this.release(thumb, true);
    if (from && belongsOnScreen(thumb.window)) this.hooks.animateFrom(thumb.window, from);
  }

  // Makes `window` the centered window of the state it belongs to, if it is a
  // thumbnail there. The swap itself happens at the next sync. Returns
  // whether anything changed.
  promote(window: MetaWindow): boolean {
    for (const state of this.states.values()) {
      if (inStrip(state, window) && state.centered !== window) {
        this.log.debug("promote %s", window.get_title() ?? "unknown");
        state.centered = window;
        return true;
      }
    }
    return false;
  }

  // A window left tiling: its thumbnail is dropped. A closed one is not
  // shown, as its actor may already be destroyed; one released by a rule
  // stays open, and is shown (`show`) without waiting for a placement.
  forget(window: MetaWindow, show: boolean): void {
    for (const state of this.states.values()) {
      const thumb = state.thumbs.get(window);
      if (thumb) {
        this.release(thumb, show);
        state.thumbs.delete(window);
      }
      const p = state.parked.get(window);
      if (p) {
        state.parked.delete(window);
        this.unpark(p, show);
      }
    }
    this.pendingReleases = this.pendingReleases.filter((t) => {
      if (t.window !== window) return true;
      this.release(t, show);
      return false;
    });
    this.pendingUnparks = this.pendingUnparks.filter((p) => {
      if (p.window !== window) return true;
      this.unpark(p, show);
      return false;
    });
    this.checkSelection();
  }

  // Brings one key's actors in line with its state: the centered window shown,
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

    this.dropDeparted(state, memberSet);
    this.releasePromoted(state, animate);

    // Read before slotOrder sets `shown` to the centered window, as `entering` is.
    const swappedOut = state.shown !== state.centered ? state.shown : null;
    const others = this.slotOrder(state, memberSet, members);
    const visible = workspaceId === this.hooks.activeWorkspaceId();
    state.capacity = Math.max(1, layout.capacity);
    state.stripArea = copyRect(layout.strip);
    if (entering) state.first = 0;
    // The window swapped out takes the promoted one's slot, kept in view.
    const swappedAt = swappedOut ? others.indexOf(swappedOut) : -1;
    state.first =
      swappedAt >= 0
        ? revealFirst(state.first, swappedAt, others.length, state.capacity)
        : clampFirst(state.first, others.length, state.capacity);

    // Under the overview nobody sees a flight: straight to the slot, where
    // the fade below finds the box.
    const inSight = animate && !Main.overview.visible;
    others.forEach((window, i) => {
      this.syncSlot(state, window, layout.slots[i - state.first] ?? null, inSight, visible, entering);
    });
    this.syncMarks(state, layout, others.length, visible);
    if (state.followPointer) {
      state.followPointer = false;
      this.followPointer(state);
    }
    this.restackState(state);
    this.checkSelection();
    this.fadeOverviewIn();
  }

  // Drops the thumbnails and parked windows of windows no longer in the key,
  // each shown again at its tile.
  private dropDeparted(state: State, memberSet: Set<MetaWindow>): void {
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
  }

  // Shows the window promoted to the center, from its thumbnail or from out
  // of sight.
  private releasePromoted(state: State, animate: boolean): void {
    // Promotion: shown at its square frame, its placement to the centered
    // frame starting from where its thumbnail is drawn.
    const promoted = state.thumbs.get(state.centered);
    if (promoted) {
      state.thumbs.delete(state.centered);
      const from = animate && !keepsFrame(promoted.window) ? promoted.drawnRect() : null;
      this.release(promoted, true);
      if (from) this.hooks.animateFrom(promoted.window, from);
    }
    // One scrolled out of sight (Alt+Tab, the dock) has nowhere to grow
    // from: it fades in at the centered frame once drawn there.
    const promotedParked = state.parked.get(state.centered);
    if (promotedParked) {
      state.parked.delete(state.centered);
      const w = promotedParked.window;
      if (animate && !keepsFrame(w) && belongsOnScreen(w)) this.hooks.revealOnNextPlacement(w);
      this.unpark(promotedParked, true);
    }
  }

  // Puts one strip window in its slot as a thumbnail, or parks it when its
  // slot is out of sight (`slot` null).
  private syncSlot(
    state: State,
    window: MetaWindow,
    slot: WorkAreaRect | null,
    animate: boolean,
    visible: boolean,
    entering: boolean,
  ): void {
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
        const ghostBelow = !thumb && entering && animate && visible ? state.centered : null;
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
      thumb =
        this.makeThumbnail(window, slot, entering && appear ? state.centered : null, p !== undefined) ??
        undefined;
      if (!thumb) return;
      state.thumbs.set(window, thumb);
    }
    thumb.box.visible = visible;
    thumb.moveTo(slot, animate);
    if (appear) thumb.appear();
    // A selection that scrolled it into view shows on it now.
    if (made && this.selection?.state === state && this.selection.window === window) thumb.setHighlight();
  }

  // The thumbnails' order after a sync. The window that was centered takes the
  // slot of the one that replaced it (the first if that had none); windows
  // that left free their slots and the rest close up; windows that joined go
  // at the end, most recently used first.
  private slotOrder(state: State, memberSet: Set<MetaWindow>, members: MetaWindow[]): MetaWindow[] {
    const previous = state.shown;
    if (previous !== state.centered) {
      const i = state.order.indexOf(state.centered);
      const stays = previous !== null && memberSet.has(previous);
      if (i >= 0) {
        if (stays) state.order[i] = previous;
        else state.order.splice(i, 1);
      } else if (stays) {
        state.order.unshift(previous);
      }
    }
    const order = state.order.filter((w) => memberSet.has(w) && w !== state.centered);
    const placed = new Set(order);
    for (const window of this.mostRecentFirst(members)) {
      if (window !== state.centered && !placed.has(window)) order.push(window);
    }
    state.order = order;
    state.shown = state.centered;
    return order;
  }

  // Shows or hides each state's thumbnails with its workspace.
  onActiveWorkspaceChanged(): void {
    this.overviewFader.cutShort();
    const active = this.hooks.activeWorkspaceId();
    for (const state of this.states.values()) {
      for (const thumb of state.thumbs.values()) {
        thumb.box.visible = state.workspaceId === active;
      }
      if (state.marks) showMarks(state.marks, state.workspaceId === active);
    }
    this.fadeOverviewIn();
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
    this.fader.cutShort();
    this.overviewFader.cutShort();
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
      tabList = global.display.get_tab_list(Meta.TabList.NORMAL, workspace);
    } catch (e) {
      this.log.debug("get_tab_list failed: %s", String(e));
    }
    const rank = new Map(tabList.map((w, i) => [w, i]));
    return [...windows].sort(
      (a, b) => (rank.get(a) ?? Number.MAX_SAFE_INTEGER) - (rank.get(b) ?? Number.MAX_SAFE_INTEGER),
    );
  }

  private disconnectIfIdle(): void {
    if (
      this.states.size === 0 &&
      this.pendingReleases.length === 0 &&
      this.pendingUnparks.length === 0 &&
      this.restackedId !== null
    ) {
      global.display.disconnect(this.restackedId);
      this.restackedId = null;
      for (const id of this.overviewIds) Main.overview.disconnect(id);
      this.overviewIds = [];
      this.overviewFader.cutShort();
      if (this.uiGroupChildAddedId !== null) Main.uiGroup.disconnect(this.uiGroupChildAddedId);
      this.uiGroupChildAddedId = null;
    }
  }

  private fadeOverviewOut(): void {
    this.overviewFader.cutShort();
    if (!this.hooks.animationsEnabled()) return;
    for (const box of this.activeBoxes()) this.overviewFader.fadeCopy(box);
  }

  // Along with the overview's own closing, as entering the mode fades the
  // strip in along with the windows' motion. Also after a sync while it
  // closes: picking a window in it changes the strip.
  private fadeOverviewIn(): void {
    if (!Main.overview.closing || !this.hooks.animationsEnabled()) return;
    for (const box of this.activeBoxes()) this.overviewFader.fadeCopyIn(box);
  }

  // The thumbnails and marks of the active workspace's strips.
  private activeBoxes(): St.Widget[] {
    const active = this.hooks.activeWorkspaceId();
    return [...this.states.values()]
      .filter((state) => state.workspaceId === active)
      .flatMap((state) => [
        ...[...state.thumbs.values()].map((thumb) => thumb.box),
        ...(state.marks ? [state.marks.before, state.marks.after] : []),
      ]);
  }

  // The real boxes are drawn again (see docs/mutter.md, "Window actors and
  // visibility") and take their copies' place. One without a copy, as a
  // window covered it, fades in now.
  private finishOverviewFade(): void {
    const arrived = this.overviewFader.takeArrived();
    if (!this.hooks.animationsEnabled()) return;
    for (const state of this.states.values()) {
      if (state.workspaceId !== this.hooks.activeWorkspaceId()) continue;
      for (const thumb of state.thumbs.values()) {
        if (thumb.box.visible && !arrived.has(thumb.box)) {
          thumb.box.remove_all_transitions();
          thumb.appear();
        }
      }
      if (state.marks) {
        for (const mark of [state.marks.before, state.marks.after]) {
          if (!mark.visible || arrived.has(mark)) continue;
          mark.remove_all_transitions();
          appearBox(mark, () => {
            mark.reactive = true;
          });
        }
      }
    }
  }

  // Thumbnails are not window actors, so the workspace-switch slide would not
  // draw them. Each state's are copied into its workspace's layer, just below
  // the centered window's clone as in the window group. A restack during the
  // slide may put them above it, which is harmless since they do not overlap.
  // See docs/mutter.md, "Workspace-switch slide".
  private addToSlide(child: Clutter.Actor): void {
    forEachSlideLayer(child, (layer) => {
      const state = this.states.get(key(layer.workspaceId, layer.monitor.index));
      if (!state) return;
      const anchor = layer.cloneOf(state.centered.get_compositor_private());
      for (const thumb of state.thumbs.values()) {
        layer.addCopy(thumb.box, anchor);
      }
      this.log.debug(
        "workspace slide: %d thumbnails on workspace %d monitor %d",
        state.thumbs.size,
        layer.workspaceId,
        layer.monitor.index,
      );
    });
  }

  // Hides `window` behind a thumbnail that starts where the window is drawn
  // and eases to its slot. With `appearBelow` (as the mode starts) or `inSlot`
  // (scrolled into view) it starts in its slot instead; with `appearBelow` the
  // window fades out where it is, under that one.
  private makeThumbnail(
    window: MetaWindow,
    slot: WorkAreaRect,
    appearBelow: MetaWindow | null = null,
    inSlot = false,
  ): Thumb | null {
    const actor = window.get_compositor_private() as MetaWindowActor | null;
    const frame = frameOf(window);
    if (!actor || actor.is_destroyed()) return null;
    // Where the window is drawn, its own animation included.
    const drawn = drawnNow(actor, frame, bufferOf(window));
    const thumb = Thumbnail.create(
      window,
      slot,
      FOCUS_STYLE,
      {
        animationsEnabled: () => this.hooks.animationsEnabled(),
        selection: (t) => ({
          selected: this.selection?.window === t.window && this.selectedThumb() === t,
          pointed: this.selection?.pointed === true,
        }),
        scroll: (event) => {
          const state = this.stateOf(window);
          return state ? this.onScroll(state, event) : Clutter.EVENT_PROPAGATE;
        },
      },
      this.log,
    );
    if (!thumb) return null;
    if (appearBelow || inSlot) {
      thumb.placeInSlot();
      // A stack's hidden member was not drawn, so it has nothing to fade out.
      if (appearBelow && actor.visible) this.ghost(window, actor, drawn, appearBelow);
    } else {
      // It flies in from the window, still looking like one.
      thumb.flyInFromWindow();
    }
    this.hider.hide(window, thumb, "focus");
    this.log.debug("thumbnail for %s", window.get_title() ?? "unknown");
    return thumb;
  }

  // A still image of the window, where it is drawn, fading out: the window
  // itself is hidden at once, and resized to its square frame behind the
  // centered one. Stacked just below `below`'s actor, as thumbnails are, so
  // the centered window grows over it. Without a snapshot (the shell cannot
  // paint the window) it just goes.
  private ghost(window: MetaWindow, actor: MetaWindowActor, drawn: WorkAreaRect, below: MetaWindow): void {
    let content: Clutter.Content | null = null;
    const startedUs = GLib.get_monotonic_time();
    try {
      content = actor.paint_to_content(window.get_frame_rect());
    } catch (e) {
      this.log.debug("no snapshot of %s: %s", window.get_title() ?? "unknown", String(e));
    }
    if (!content) return;
    work.snapshots += 1;
    work.snapshotUs += GLib.get_monotonic_time() - startedUs;
    const ghost = new St.Widget({ reactive: false, content, name: `parquet-ghost:${window.get_id()}` });
    ghost.set_position(Math.round(drawn.x), Math.round(drawn.y));
    ghost.set_size(Math.round(drawn.width), Math.round(drawn.height));
    this.fadeGhost(ghost, actor, below);
  }

  // A window scrolled out of sight as the mode starts fades out through a
  // live clone instead of a still: it keeps its frame (it gets no square
  // one), so the clone shows it as it was, and costs no copy of the window,
  // which with many windows would be most of the mode's start.
  private cloneGhost(window: MetaWindow, actor: MetaWindowActor, below: MetaWindow): void {
    const frame = frameOf(window);
    if (frame.width <= 0 || frame.height <= 0) return;
    const buffer = bufferOf(window);
    const drawn = drawnNow(actor, frame, buffer);
    const kx = drawn.width / frame.width;
    const ky = drawn.height / frame.height;
    const ghost = new St.Widget({ reactive: false, name: `parquet-ghost:${window.get_id()}` });
    const clone = new Clutter.Clone({ source: actor });
    ghost.add_child(clone);
    const width = Math.round((actor.width || buffer.width) * kx);
    const height = Math.round((actor.height || buffer.height) * ky);
    clone.set_size(width, height);
    ghost.set_size(width, height);
    ghost.set_position(
      Math.round(drawn.x - (frame.x - buffer.x) * kx),
      Math.round(drawn.y - (frame.y - buffer.y) * ky),
    );
    this.fadeGhost(ghost, actor, below);
  }

  // Stacks a ghost just below `below`'s actor and fades it out.
  private fadeGhost(ghost: St.Widget, actor: MetaWindowActor, below: MetaWindow): void {
    const parent = actor.get_parent() ?? global.window_group;
    parent.add_child(ghost);
    const anchor = below.get_compositor_private() as MetaWindowActor | null;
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

  // The strip scrolled under a pointer that did not move: the highlight
  // goes at once to the thumbnail arriving under it, by the slots they are
  // flying to, and each one's landing confirms it. During a keyboard
  // selection (whose grab keeps hover from changing) the selection goes
  // there instead, as the pointer's moves take it.
  private followPointer(state: State): void {
    const [x, y] = global.get_pointer();
    const sel = this.selection;
    if (sel?.state === state) {
      const under = [...state.thumbs.values()].find((t) => within(t.slot, x, y));
      if (under && under.window !== sel.window)
        this.select(state.workspaceId, state.monitorIndex, under.window, true);
      return;
    }
    for (const thumb of state.thumbs.values()) {
      if (!thumb.box.visible) continue;
      const over = within(thumb.slot, x, y);
      if (thumb.box.hover !== over) thumb.box.hover = over;
    }
  }

  // Keeps every thumbnail directly below its centered window in the window
  // group, so what covers that window covers them too. See docs/mutter.md,
  // "Window actors and visibility".
  private restack(): void {
    for (const state of this.states.values()) this.restackState(state);
  }

  private restackState(state: State): void {
    // Each goes directly below the anchor, over the ones before it: the
    // scroll area first, under everything else of the strip.
    const marks = state.marks ? [state.marks.before, state.marks.after] : [];
    const area = state.marks ? [state.marks.area] : [];
    restackBelow(
      state.centered.get_compositor_private(),
      [...area, ...[...state.thumbs.values()].map((t) => t.box), ...marks],
      this.log,
    );
  }

  // Undoes a thumbnail: disconnects everything, destroys the box (and the
  // clone and icon in it) and, with `show`, makes the window visible again
  // at its own frame.
  // With `keepBox`, the box is left to the caller (see retire).
  private release(thumb: Thumb, show: boolean, keepBox = false): void {
    if (keepBox) thumb.detach();
    else thumb.destroy();
    this.hider.release(thumb.window, thumb, show);
  }
}

function within(r: WorkAreaRect, x: number, y: number): boolean {
  return x >= r.x && x < r.x + r.width && y >= r.y && y < r.y + r.height;
}

// Whether the stage point (x, y) falls in the actor's drawn extents.
function hits(actor: unknown, x: number, y: number): boolean {
  const a = actor as {
    get_transformed_position(): [number, number];
    get_transformed_size(): [number, number];
  };
  const [ax, ay] = a.get_transformed_position();
  const [aw, ah] = a.get_transformed_size();
  return x >= ax && x < ax + aw && y >= ay && y < ay + ah;
}
