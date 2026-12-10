// SPDX-License-Identifier: GPL-3.0-or-later

import Clutter, { type ClutterClone } from "gi://Clutter";
import Meta from "gi://Meta";
import Pango from "gi://Pango";
import Shell from "gi://Shell";
import St, { type StLabel, type StWidget } from "gi://St";
import * as Main from "resource:///org/gnome/shell/ui/main.js";
import type { FocusLayout } from "./FocusLayout.js";
import { Logger } from "./Logger.js";
import { makeRoundedClip, type RoundedClip } from "./RoundedClip.js";
import type { MetaWindow, MetaWindowActor, WorkAreaRect } from "./types.js";
import { drawnFrame } from "./VisualFrame.js";

// Focus mode (PR-57): on one (workspace, monitor), one window is centred and
// every other tiled window there is shown as a small square, live thumbnail
// in a strip along one side, with its app's icon.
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
const HOVER_MS = 150;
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
  // A square of the slot's size, which takes the pointer. Moving and scaling
  // it moves the whole thumbnail; FocusMode never transforms the window actor
  // itself.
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
  // The side of the square the box is laid out for.
  size: number;
  // The frame and buffer rects the clone was fitted to.
  frame: WorkAreaRect;
  buffer: WorkAreaRect;
  signals: Array<{ target: { disconnect(id: number): void }; id: number }>;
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
}

export interface FocusModeHooks {
  animationsEnabled(): boolean;
  // Index of the active workspace: thumbnails live in global.window_group,
  // which every workspace shares, so a state's thumbnails are shown only
  // while its workspace is the active one.
  activeWorkspaceId(): number;
  // The window's next animated placement starts drawn at `rect`.
  animateFrom(window: MetaWindow, rect: WorkAreaRect): void;
}

export interface FocusModeInfo {
  workspaceId: number;
  monitorIndex: number;
  centred: MetaWindow;
  thumbnails: MetaWindow[];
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
  // display `restacked`, connected while any thumbnail may exist.
  private restackedId: number | null = null;
  // Main.uiGroup `child-added`, connected with `restacked`: where the
  // workspace-switch slide adds its layers (addToSlide).
  private uiGroupChildAddedId: number | null = null;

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
      if (state.centred === window || state.thumbs.has(window)) {
        return { workspaceId: state.workspaceId, monitorIndex: state.monitorIndex };
      }
    }
    return null;
  }

  isThumbnail(window: MetaWindow): boolean {
    for (const state of this.states.values()) {
      if (state.thumbs.has(window)) return true;
    }
    return false;
  }

  // Every active state, for the debug snapshot.
  describe(): FocusModeInfo[] {
    return [...this.states.values()].map((s) => ({
      workspaceId: s.workspaceId,
      monitorIndex: s.monitorIndex,
      centred: s.centred,
      thumbnails: s.order.filter((w) => s.thumbs.has(w)),
    }));
  }

  // `order` seeds the thumbnails' slots (a state restored after unlock);
  // windows not in it are placed most recently used first, as usual.
  enter(workspaceId: number, monitorIndex: number, centred: MetaWindow, order: MetaWindow[] = []): void {
    const k = key(workspaceId, monitorIndex);
    if (this.states.has(k)) return;
    this.states.set(k, { workspaceId, monitorIndex, centred, shown: null, order: [...order], thumbs: new Map() });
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
    this.states.delete(k);
    this.log.info("off: workspace %d monitor %d (%s)", workspaceId, monitorIndex, reason);
  }

  exitAll(reason: string): void {
    for (const state of [...this.states.values()]) {
      this.exit(state.workspaceId, state.monitorIndex, reason);
    }
  }

  // Shows the windows of states that ended. Called by the relayout right
  // before it applies the frames: each window is shown at its square frame
  // and its placement told to start from its thumbnail, in the same turn, so
  // no frame is painted in between.
  flushReleases(): void {
    const thumbs = this.pendingReleases;
    this.pendingReleases = [];
    for (const thumb of thumbs) this.releaseFromThumbnail(thumb);
    this.disconnectIfIdle();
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
      if (members.size < 2) {
        this.exit(state.workspaceId, state.monitorIndex, "fewer than two windows");
      } else if (!members.has(state.centred)) {
        // The centred window left (sent to another workspace, followed
        // there): the most recently used one left takes its place, so no
        // window is named in two states and the slide finds its clone.
        state.centred = this.mostRecentFirst([...members])[0];
      }
    }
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
      if (state.thumbs.has(window) && state.centred !== window) {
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
    }
    this.pendingReleases = this.pendingReleases.filter((t) => {
      if (t.window !== window) return true;
      this.release(t, false);
      return false;
    });
  }

  // Brings one key's actors in line with its state: the centred window shown,
  // every other member a thumbnail in `layout`'s slots, in the state's slot
  // order. Called by the Coordinator's relayout, before it applies frames.
  sync(workspaceId: number, monitorIndex: number, members: MetaWindow[], layout: FocusLayout): void {
    const state = this.states.get(key(workspaceId, monitorIndex));
    if (!state) return;
    const animate = this.hooks.animationsEnabled();
    const memberSet = new Set(members);

    for (const [window, thumb] of [...state.thumbs]) {
      if (!memberSet.has(window)) {
        this.releaseFromThumbnail(thumb);
        state.thumbs.delete(window);
      }
    }

    // Promotion: shown at its square frame, its placement to the centred
    // frame starting from where its thumbnail is drawn.
    const promoted = state.thumbs.get(state.centred);
    if (promoted) {
      state.thumbs.delete(state.centred);
      // A maximized or fullscreen window keeps its frame and is not placed,
      // so no placement would take up a hint.
      const keepsFrame = Boolean(promoted.window.maximized_horizontally || promoted.window.maximized_vertically) ||
        promoted.window.is_fullscreen?.() === true;
      const from = animate && !keepsFrame ? this.drawnRect(promoted) : null;
      this.release(promoted, true);
      if (from) this.hooks.animateFrom(promoted.window, from);
    }

    const others = this.slotOrder(state, memberSet, members);
    const visible = workspaceId === this.hooks.activeWorkspaceId();
    others.forEach((window, i) => {
      const slot = layout.slots[i];
      if (!slot) return;
      let thumb = state.thumbs.get(window);
      if (!thumb) {
        thumb = this.makeThumbnail(window, slot) ?? undefined;
        if (!thumb) return;
        state.thumbs.set(window, thumb);
      }
      thumb.box.visible = visible;
      this.moveTo(thumb, slot, animate);
    });
    this.restackState(state);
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
    }
  }

  // Ends every state and shows every window at once: nothing is animated,
  // and nothing waits for a relayout (disable, lock).
  endAllNow(reason: string): void {
    this.exitAll(reason);
    const thumbs = this.pendingReleases;
    this.pendingReleases = [];
    for (const thumb of thumbs) this.release(thumb, true);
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
    if (this.states.size === 0 && this.pendingReleases.length === 0 && this.restackedId !== null) {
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
  // window is drawn now, and eases to its slot from there.
  private makeThumbnail(window: MetaWindow, slot: WorkAreaRect): Thumb | null {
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
    box.set_pivot_point(0, 0);
    const content = new St.Widget();
    content.set_size(size, size);
    content.set_pivot_point(0.5, 0.5);
    box.add_child(content);

    const shadow = new St.Widget();
    content.add_child(shadow);
    const clone = new Clutter.Clone({ source: actor });
    clone.set_pivot_point(0, 0);
    content.add_child(clone);
    let clip: RoundedClip | null = null;
    try {
      const rounded = makeRoundedClip();
      clone.add_effect_with_name("gnome-tiling-rounded", rounded.effect);
      clip = rounded.clip;
    } catch (e) {
      // Square corners, then: the shadow still sets it apart.
      this.log.warn("rounded corners unavailable: %s", String(e));
    }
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
      window, actor, box, content, shadow, clone, clip, icon, caption, close,
      size, frame, buffer, signals: [],
    };
    this.layoutBox(thumb);
    this.setDrawnAt(thumb, drawn);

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
    thumb.signals.push({ target: box, id: box.connect("notify::hover", () => this.setHover(thumb)) });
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
    const { frame, buffer, size, content, shadow, clone, clip, icon, caption, close } = thumb;
    const scale = frame.width > 0 && frame.height > 0
      ? Math.min(size / frame.width, size / frame.height)
      : 1;
    const w = Math.round(frame.width * scale);
    const h = Math.round(frame.height * scale);
    const x = Math.round((size - w) / 2);
    const y = Math.round((size - h) / 2);
    const radius = Math.min(CORNER_RADIUS_PX, w / 2, h / 2);

    content.set_size(size, size);
    // The clone is sized to its source by hand: a hidden source does not
    // pass its relayouts on, so a clone left to follow it keeps the window's
    // size from when it was hidden, and draws the grown window cropped.
    const sourceW = thumb.actor.width || buffer.width;
    const sourceH = thumb.actor.height || buffer.height;
    clone.set_size(sourceW, sourceH);
    clone.set_scale(scale, scale);
    clone.set_position(
      Math.round(x - (frame.x - buffer.x) * scale),
      Math.round(y - (frame.y - buffer.y) * scale),
    );
    if (clip && scale > 0) {
      const left = frame.x - buffer.x;
      const top = frame.y - buffer.y;
      clip.update(
        [sourceW, sourceH],
        [left, top, left + frame.width, top + frame.height],
        radius / scale,
      );
    }
    // The shadow's own box is inset, so its background never shows past the
    // clone's anti-aliased corners.
    shadow.set_style(`background-color: rgba(0, 0, 0, 0.9); border-radius: ${radius}px; box-shadow: ${SHADOW};`);
    shadow.set_position(x + 2, y + 2);
    shadow.set_size(Math.max(0, w - 4), Math.max(0, h - 4));

    const px = iconSize(size);
    if (icon) {
      icon.set_size(px, px);
      icon.set_position(Math.round((size - px) / 2), Math.round(size - px / 2));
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

  // Grows the thumbnail under the pointer and shows its caption and close
  // button; puts it back when the pointer leaves.
  private setHover(thumb: Thumb): void {
    const { box, content, caption, close } = thumb;
    if (isDestroyed(box)) return;
    const hover = box.hover;
    const scale = hover ? HOVER_SCALE : 1;
    caption.visible = hover;
    close.visible = hover;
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
    if (hover) {
      for (const widget of [caption, close]) {
        widget.opacity = 0;
        widget.ease({ opacity: 255, duration: HOVER_MS, mode: Clutter.AnimationMode.EASE_OUT_QUAD });
      }
    }
  }

  // Where, inside the box, the window's frame is drawn: the clone's frame
  // rect, through the content's hover scale about its centre.
  private innerRect(thumb: Thumb): WorkAreaRect {
    const { content, clone, frame, buffer, size } = thumb;
    const hs = content.scale_x;
    const c = size / 2;
    const x = clone.x + (frame.x - buffer.x) * clone.scale_x;
    const y = clone.y + (frame.y - buffer.y) * clone.scale_y;
    return {
      x: c + (x - c) * hs,
      y: c + (y - c) * hs,
      width: frame.width * clone.scale_x * hs,
      height: frame.height * clone.scale_y * hs,
    };
  }

  // The window's frame as the thumbnail draws it right now, on the stage.
  private drawnRect(thumb: Thumb): WorkAreaRect {
    const { box } = thumb;
    const inner = this.innerRect(thumb);
    const k = box.scale_x;
    return {
      x: box.x + inner.x * k,
      y: box.y + inner.y * k,
      width: inner.width * k,
      height: inner.height * k,
    };
  }

  // Transforms the box so the window's frame is drawn over `rect`.
  private setDrawnAt(thumb: Thumb, rect: WorkAreaRect): void {
    const { box } = thumb;
    const inner = this.innerRect(thumb);
    const k = inner.width > 0 ? rect.width / inner.width : 1;
    box.set_scale(k, k);
    box.set_position(Math.round(rect.x - inner.x * k), Math.round(rect.y - inner.y * k));
  }

  private moveTo(thumb: Thumb, slot: WorkAreaRect, animate: boolean): void {
    if (isDestroyed(thumb.box)) return;
    if (slot.width !== thumb.size) {
      // The slots shrank or grew (a thumbnail came or went): lay the box out
      // for the new size, keeping it drawn where it is.
      const drawn = this.drawnRect(thumb);
      thumb.size = Math.max(1, slot.width);
      thumb.box.remove_all_transitions();
      thumb.box.set_size(thumb.size, thumb.size);
      this.layoutBox(thumb);
      this.setDrawnAt(thumb, drawn);
    }
    if (!animate) {
      thumb.box.remove_all_transitions();
      thumb.box.set_scale(1, 1);
      thumb.box.set_position(slot.x, slot.y);
      return;
    }
    thumb.box.ease({
      x: slot.x, y: slot.y, scale_x: 1, scale_y: 1,
      duration: ANIMATION_MS,
      mode: Clutter.AnimationMode.EASE_OUT_QUAD,
    });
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
    for (const thumb of state.thumbs.values()) {
      if (isDestroyed(thumb.box)) continue;
      try {
        global.window_group.set_child_below_sibling(thumb.box, anchor);
      } catch (e) {
        this.log.debug("restack failed: %s", String(e));
      }
    }
  }

  // Undoes a thumbnail: disconnects everything, destroys the box (and the
  // clone and icon in it) and, with `show`, makes the window visible again
  // at its own frame.
  private release(thumb: Thumb, show: boolean): void {
    for (const { target, id } of thumb.signals) {
      try {
        target.disconnect(id);
      } catch {
        // The box or the window's GObject is already gone.
      }
    }
    thumb.signals = [];
    if (!isDestroyed(thumb.box)) thumb.box.destroy();
    if (show && !isDestroyed(thumb.actor) && belongsOnScreen(thumb.window)) {
      thumb.actor.show();
    }
  }
}
