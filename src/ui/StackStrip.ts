// SPDX-License-Identifier: GPL-3.0-or-later

import Clutter from "gi://Clutter";
import Gio from "gi://Gio";
import St from "gi://St";

import * as Main from "resource:///org/gnome/shell/ui/main.js";

import { type LeafNode, membersOf } from "../model/LayoutTree.js";
import { Logger } from "../model/Logger.js";
import { sameRect } from "../model/Rect.js";
import { clampFirst, revealFirst, type StackLayout } from "../model/StripLayout.js";
import {
  BACKDROP_OPACITY,
  BAR_RADIUS_PX,
  schemeFor,
  TAB_RADIUS_PX,
  tabPalette,
  type TabPalette,
} from "../model/TabStyle.js";
import { transientAncestor } from "../model/Transients.js";
import type { MetaWindow, MetaWindowActor, WorkAreaRect } from "../model/types.js";
import { type Follow, followActor } from "./ActorFollow.js";
import { StackTab } from "./StackTab.js";
import {
  dropMarks,
  Fader,
  forEachSlideLayer,
  makeMarks,
  type Marks,
  placeMarks,
  restackBelow,
  scrollSteps,
  styleMarks,
} from "./StripChrome.js";
import { FADE_MS } from "./Thumbnail.js";

// The bar of tabs along the top of a stack's tile, drawn as libadwaita's tab
// bar, one tab per window, the shown one tinted. Clicking a tab focuses its
// window, which the Coordinator's focus handler then shows. Tabs narrower
// than a minimum give way to overflow marks and the bar scrolls.

// A separator's inset from the top and bottom of the tabs beside it.
const SEPARATOR_INSET_PX = 6;

// The actor's transform, which fit() copies to a holder.
const TRANSFORM = ["translation-x", "translation-y", "scale-x", "scale-y"] as const;

// The window's actor the bar follows, and what follows it.
interface Followed {
  window: MetaWindow;
  actor: MetaWindowActor;
  bindings: Follow[];
  windowId: number;
  actorIds: number[];
}

// One stack's bar as the relayout lays it out.
export interface StackStripEntry {
  leaf: LeafNode;
  workspaceId: number;
  monitorIndex: number;
  layout: StackLayout;
  // A member had a tile of its own until now.
  fromTile: boolean;
}

// Where a new bar's fade starts. 1 shows nothing either, and at 0 a recording
// of a Ctrl-drop misses the dropped window for a frame, though the screen has
// it. See docs/mutter.md, "Window actors and visibility".
const FADE_FROM = 1;

export interface StackStripHooks {
  animationsEnabled(): boolean;
  // Whether a transition of ours holds the window, and so is what scales it.
  isAnimating(window: MetaWindow): boolean;
  afterCommit(window: MetaWindow, ready: () => void): (() => void) | null;
  activeWorkspaceId(): number;
  // The bar scrolled: lay it out again.
  relayout(): void;
  pressStack(actor: Clutter.Actor, leaf: LeafNode, clicked: MetaWindow | null, event: Clutter.Event): void;
}

interface Strip {
  leaf: LeafNode;
  workspaceId: number;
  monitorIndex: number;
  // Holds the bar and all that goes on it, in the coordinates of the shown
  // window's frame, and goes where that actor is drawn, through every move,
  // resize and cascade; a transition's scale it does not take (see fit).
  holder: Clutter.Actor;
  bar: St.Widget;
  // A new holder waiting for the placement that will move its window.
  entrance: { cancel?: () => void } | null;
  active: boolean;
  followed: Followed | null;
  // The last layout, and how far the shown window's frame sits inside its
  // actor (the client's shadow), which the holder's transform adds.
  layout: StackLayout;
  margin: { x: number; y: number };
  // How wide the window's frame is drawn against the layout's: 1 once it is at
  // its tile, another while it waits at its old size for its client or a
  // crossfade scales it.
  xScale: number;
  tabs: Map<MetaWindow, StackTab>;
  // One between each two tabs in sight, first to last.
  separators: St.Widget[];
  // Index in the stack of the first tab in sight.
  first: number;
  capacity: number;
  count: number;
  scrollRemainder: number;
  marks: Marks | null;
  // The window the bar last scrolled into sight.
  shown: MetaWindow | null;
}

export class StackStrips {
  private readonly log = new Logger("StackStrip");
  private readonly hooks: StackStripHooks;
  private readonly strips = new Map<LeafNode, Strip>();
  private readonly fader = new Fader();
  private readonly overviewFader = new Fader();
  private restackedId: number | null = null;
  private uiGroupChildAddedId: number | null = null;
  private focusId: number | null = null;
  private animationsId: number | null = null;
  private overviewIds: number[] = [];
  private desktop: Gio.Settings | null = null;
  private schemeId: number | null = null;
  private palette: TabPalette = tabPalette("light");

  constructor(hooks: StackStripHooks) {
    this.hooks = hooks;
  }

  // Brings the bars in line with `entries`, every stack the relayout lays
  // out: new stacks get a bar, and the bars of stacks that are gone
  // (unstacked, or on a key in focus mode) go.
  sync(entries: StackStripEntry[]): void {
    if (entries.length > 0) this.connectIfNeeded();
    const animate = this.hooks.animationsEnabled();
    const active = this.hooks.activeWorkspaceId();
    const kept = this.claim(entries);
    const before = [...this.strips.values()];
    // Keyed again below, each bar by the tile it is on now.
    this.strips.clear();
    for (const entry of entries) {
      let strip = kept.get(entry.leaf);
      // A bar kept from another tile moved here and does not appear.
      const appearing = !strip && entry.fromTile;
      if (!strip) {
        const holder = this.makeHolder();
        strip = {
          leaf: entry.leaf,
          workspaceId: entry.workspaceId,
          monitorIndex: entry.monitorIndex,
          holder,
          bar: this.makeBar(holder),
          entrance: null,
          active: entry.workspaceId === active,
          followed: null,
          layout: entry.layout,
          margin: { x: 0, y: 0 },
          xScale: 1,
          tabs: new Map(),
          separators: [],
          first: 0,
          capacity: Number.MAX_SAFE_INTEGER,
          count: 0,
          scrollRemainder: 0,
          marks: null,
          shown: null,
        };
        const created = strip;
        created.bar.connect("button-press-event", (_actor, event) => {
          if (event.get_button() !== Clutter.BUTTON_PRIMARY) return Clutter.EVENT_PROPAGATE;
          this.hooks.pressStack(created.holder, created.leaf, null, event);
          return Clutter.EVENT_STOP;
        });
      }
      this.strips.set(entry.leaf, strip);
      strip.leaf = entry.leaf;
      strip.workspaceId = entry.workspaceId;
      strip.monitorIndex = entry.monitorIndex;
      this.syncStrip(strip, entry.layout, entry.workspaceId === active, animate, appearing);
    }
    const staying = new Set(kept.values());
    for (const strip of before) {
      if (!staying.has(strip)) this.drop(strip, animate);
    }
    this.fadeOverviewIn();
  }

  // Which bar each of `entries` keeps: the one of its tile, while that still
  // holds a window it has a tab for. A swap moves a stack to another tile
  // whole, so a bar left without goes with the window it last showed.
  private claim(entries: StackStripEntry[]): Map<LeafNode, Strip> {
    const kept = new Map<LeafNode, Strip>();
    const free = new Set(this.strips.values());
    const take = (leaf: LeafNode, fits: (strip: Strip) => boolean): void => {
      if (kept.has(leaf)) return;
      const strip = [...free].find(fits);
      if (!strip) return;
      free.delete(strip);
      kept.set(leaf, strip);
    };
    const shows = (leaf: LeafNode, strip: Strip): boolean =>
      strip.shown !== null && membersOf(leaf).includes(strip.shown);
    for (const { leaf } of entries) {
      take(leaf, (strip) => strip.leaf === leaf && membersOf(leaf).some((w) => strip.tabs.has(w)));
    }
    for (const { leaf } of entries) take(leaf, (strip) => shows(leaf, strip));
    for (const { leaf } of entries) take(leaf, (strip) => strip.leaf === leaf);
    return kept;
  }

  // Not reactive: its children are, and it has no size of its own to take
  // clicks with.
  private makeHolder(): Clutter.Actor {
    const holder = new Clutter.Actor({ name: "parquet-stack-strip", reactive: false, visible: false });
    global.window_group.add_child(holder);
    return holder;
  }

  private makeBar(holder: Clutter.Actor): St.Widget {
    const bar = new St.Widget({ reactive: true, name: "parquet-stack-bar" });
    holder.add_child(bar);
    return bar;
  }

  // Where `rect`, in the stage's coordinates once the window is at its tile,
  // is in the holder's: relative to the tile's window, from its frame's
  // corner, and as wide as the window is now. A window waits for its client's
  // commit at its old size, and a bar laid out for the new one would stick out
  // past it.
  private local(strip: Strip, rect: WorkAreaRect): WorkAreaRect {
    const { window } = strip.layout;
    return {
      x: Math.round((rect.x - window.x) * strip.xScale),
      y: rect.y - window.y,
      width: Math.max(1, Math.round(rect.width * strip.xScale)),
      height: rect.height,
    };
  }

  // Reads the window's shadow margin and drawn width into the strip; whether
  // the width changed.
  private measure(strip: Strip): boolean {
    const window = strip.leaf.window;
    const frame = window.get_frame_rect();
    const buffer = window.get_buffer_rect();
    const width = strip.layout.window.width;
    const followed = strip.followed?.window === window ? strip.followed.actor : null;
    const scale = followed && this.hooks.isAnimating(window) ? followed.scale_x : 1;
    const xScale = frame.width > 0 && width > 0 ? (frame.width * scale) / width : 1;
    const changed = xScale !== strip.xScale;
    strip.margin = { x: frame.x - buffer.x, y: frame.y - buffer.y };
    strip.xScale = xScale;
    return changed;
  }

  // Makes the holder follow the actor of the window the stack shows, or,
  // while it has none, stand at the tile.
  private follow(strip: Strip, visible: boolean, actor: MetaWindowActor | null): void {
    const window = strip.leaf.window;
    if (strip.followed?.window !== window) {
      this.unfollow(strip);
      if (actor) {
        strip.followed = {
          window,
          actor,
          bindings: followActor(actor, strip.holder, TRANSFORM),
          // The client committed a size, or a shadow appeared or went: the
          // bar is fitted in the turn of the commit, before the holder's
          // transform, which starts from the old size, is painted.
          windowId: window.connect("size-changed", () => this.fit(strip)),
          actorIds: [
            ...TRANSFORM.map((property) => actor.connect(`notify::${property}`, () => this.fit(strip))),
            // The old actor can emit destroy after the handoff. See docs/mutter.md, "Window actors and visibility".
            actor.connect("destroy", () => {
              if (strip.followed?.actor === actor) this.unfollow(strip);
            }),
          ],
        };
      }
    }
    if (strip.followed) {
      this.fit(strip);
      return;
    }
    const { holder } = strip;
    holder.set_position(strip.layout.window.x, strip.layout.window.y);
    holder.set_scale(1, 1);
    holder.set_translation(0, 0, 0);
    holder.visible = visible;
  }

  // Draws the holder over the window unscaled: a resize's crossfade scales the
  // window about its top-left corner, and the bar over it keeps its height,
  // its gap and its text's shape, laid out at the width the window is drawn.
  // The shell's own effects (open, minimize) scale the bar with the window.
  private fit(strip: Strip): void {
    if (!strip.followed) return;
    const { actor, window } = strip.followed;
    // A swap has put another window in the tile and its relayout is still to
    // run: a layout measured off that one would be drawn over this one.
    const changed = strip.leaf.window === window && this.measure(strip);
    const { holder, margin } = strip;
    const upright = this.hooks.isAnimating(window);
    holder.set_scale(upright ? 1 : actor.scale_x, upright ? 1 : actor.scale_y);
    // Keep the tabs in frame coordinates even when another actor has a
    // different shadow. In-flight glides then share the same origin.
    holder.translation_x = actor.translation_x + margin.x * actor.scale_x;
    holder.translation_y = actor.translation_y + margin.y * actor.scale_y;
    if (changed) this.placeChrome(strip, false);
  }

  private unfollow(strip: Strip): void {
    const followed = strip.followed;
    if (!followed) return;
    strip.followed = null;
    for (const binding of followed.bindings) binding.unbind();
    followed.window.disconnect(followed.windowId);
    if (!followed.actor.is_destroyed()) {
      for (const id of followed.actorIds) followed.actor.disconnect(id);
    }
    // Nothing to be drawn as until the next sync says where it stands.
    strip.holder.visible = false;
  }

  private syncStrip(
    strip: Strip,
    layout: StackLayout,
    visible: boolean,
    animate: boolean,
    appearing: boolean,
  ): void {
    // Placement can replace its transition below; subscribe again once it
    // knows which transition actually owns the window.
    if (strip.entrance) {
      strip.entrance.cancel?.();
      delete strip.entrance.cancel;
    }
    if (!animate || (visible && !strip.active)) this.finishEntrance(strip);
    strip.active = visible;
    const members = membersOf(strip.leaf);
    strip.count = members.length;
    strip.capacity = Math.max(1, layout.capacity);
    // A window newly shown (a click, Alt+Tab, the keys) is scrolled into
    // sight; otherwise the bar stays where the user scrolled it.
    strip.first = clampFirst(strip.first, members.length, strip.capacity);
    if (strip.leaf.window !== strip.shown) {
      strip.shown = strip.leaf.window;
      strip.first = revealFirst(strip.first, members.indexOf(strip.shown), members.length, strip.capacity);
    }

    // Release chrome in the old holder's coordinates, before following
    // another window changes its transform ahead of its allocation.
    const inSight = new Set(members.slice(strip.first, strip.first + strip.capacity));
    const compositor = strip.leaf.window.get_compositor_private() as MetaWindowActor | null;
    const actor = compositor && !compositor.is_destroyed() ? compositor : null;
    // The old window can already be hidden, for example on leaving the
    // workspace. Fade with the visibility of the window taking its place.
    const fade = animate && (actor?.visible ?? visible);
    for (const [window, tab] of [...strip.tabs]) {
      if (inSight.has(window)) continue;
      strip.tabs.delete(window);
      this.release(tab, fade);
    }
    if (strip.marks && !layout.marks) {
      dropMarks(strip.marks, fade ? this.fader : null);
      strip.marks = null;
    }

    // Tabs glide to their slots when only the tabs changed; when the tile
    // or the window's width did, the holder's own move or resize is the
    // animation.
    const tileMoved = !sameRect(strip.layout.window, layout.window);
    const wasScale = strip.xScale;
    strip.layout = layout;
    this.measure(strip);
    this.follow(strip, visible, actor);
    const resized = tileMoved || strip.xScale !== wasScale;

    const fresh = this.addTabs(strip, members, inSight);
    if (layout.marks) {
      strip.marks ??= makeMarks(
        strip.holder,
        (direction) => this.scrollBy(strip, direction * strip.capacity),
        (event) => this.onScroll(strip, event),
      );
    }
    this.placeChrome(strip, animate && !resized);
    // A bar that appears fades in whole: its tabs fading too would lag behind it.
    if (animate && strip.holder.visible) {
      if (appearing && visible && !Main.overview.visible) {
        strip.holder.opacity = FADE_FROM;
        strip.entrance = {};
      } else if (!strip.entrance) for (const tab of fresh) tab.appear(this.contentOpacity(strip));
    }
    this.styleStrip(strip);
    this.orderChildren(strip);
    this.restackStrip(strip);
  }

  // Makes the tabs in sight that the strip lacks, and returns them.
  private addTabs(strip: Strip, members: MetaWindow[], inSight: Set<MetaWindow>): StackTab[] {
    const fresh: StackTab[] = [];
    members.forEach((window, i) => {
      const slot = strip.layout.slots[i - strip.first];
      if (!slot || !inSight.has(window) || strip.tabs.has(window)) return;
      const tab = new StackTab(
        strip.holder,
        window,
        this.local(strip, slot),
        {
          isShown: (): boolean => window === strip.leaf.window,
          palette: (): TabPalette => this.palette,
          scroll: (event): boolean => this.onScroll(strip, event),
          hovered: (): void => this.styleSeparators(strip),
          press: (event): void => this.hooks.pressStack(strip.holder, strip.leaf, window, event),
        },
        this.log,
      );
      strip.tabs.set(window, tab);
      fresh.push(tab);
    });
    return fresh;
  }

  // Puts the bar, the tabs, the separators and the marks at the layout's
  // places, the tabs gliding there when `animate`.
  private placeChrome(strip: Strip, animate: boolean): void {
    const { layout } = strip;
    const members = membersOf(strip.leaf);
    const at = this.local(strip, layout.strip);
    strip.bar.set_position(at.x, at.y);
    strip.bar.set_size(at.width, at.height);
    const slots: WorkAreaRect[] = [];
    members.forEach((window, i) => {
      const slot = layout.slots[i - strip.first];
      const tab = strip.tabs.get(window);
      if (!slot || !tab) return;
      const spot = this.local(strip, slot);
      slots.push(spot);
      tab.moveTo(spot, animate);
    });
    this.placeSeparators(strip, slots);
    if (strip.marks && layout.marks) {
      const after = Math.max(0, members.length - strip.first - layout.slots.length);
      placeMarks(
        strip.marks,
        at,
        { before: this.local(strip, layout.marks.before), after: this.local(strip, layout.marks.after) },
        { before: strip.first, after },
        true,
      );
    }
  }

  // A separator in the gap between each two tabs, `slots` first to last.
  private placeSeparators(strip: Strip, slots: WorkAreaRect[]): void {
    const wanted = Math.max(0, slots.length - 1);
    while (strip.separators.length > wanted) strip.separators.pop()?.destroy();
    while (strip.separators.length < wanted) {
      const separator = new St.Widget({ reactive: false });
      strip.holder.add_child(separator);
      strip.separators.push(separator);
    }
    strip.separators.forEach((separator, i) => {
      const left = slots[i];
      const height = Math.max(1, left.height - 2 * SEPARATOR_INSET_PX);
      separator.set_position(left.x + left.width, left.y + Math.trunc((left.height - height) / 2));
      separator.set_size(1, height);
    });
  }

  // The bar's colors, each tab's tint and close button, the marks, and
  // the separators.
  private styleStrip(strip: Strip): void {
    const p = this.palette;
    const focused = this.isFocused(strip);
    const opacity = this.contentOpacity(strip);
    strip.bar.set_style(
      `background-color: ${focused ? p.bar : p.backdropBar}; border-radius: ${BAR_RADIUS_PX}px; ` +
        `box-shadow: inset 0 -1px ${p.shade};`,
    );
    for (const tab of strip.tabs.values()) {
      tab.setHighlight();
      tab.setOpacity(opacity);
    }
    if (strip.marks) {
      styleMarks(
        strip.marks,
        `background-color: transparent; color: ${p.fg}; border-radius: ${TAB_RADIUS_PX}px; ` +
          "font-size: 9pt; font-weight: bold; padding: 0;",
      );
      for (const mark of [strip.marks.before, strip.marks.after]) {
        mark.opacity = opacity;
      }
    }
    this.styleSeparators(strip);
  }

  // Hidden beside the tab shown and the one under the pointer, as
  // libadwaita hides them.
  private styleSeparators(strip: Strip): void {
    const tabs = this.tabsInOrder(strip);
    const opacity = this.contentOpacity(strip);
    strip.separators.forEach((separator, i) => {
      const quiet = [tabs[i], tabs[i + 1]].some(
        (t) => t !== undefined && (t.window === strip.leaf.window || t.hover),
      );
      separator.set_style(`background-color: ${this.palette.separator};`);
      separator.opacity = quiet ? 0 : opacity;
    });
  }

  private tabsInOrder(strip: Strip): StackTab[] {
    const members = membersOf(strip.leaf);
    return members.map((w) => strip.tabs.get(w)).filter((t): t is StackTab => t !== undefined);
  }

  // Whether the stack's window or a dialog of it has the focus: libadwaita
  // draws the bar of a window that does not as :backdrop.
  private isFocused(strip: Strip): boolean {
    const focused = global.display.focus_window;
    const shown = strip.leaf.window;
    return focused !== null && (focused === shown || transientAncestor(focused, (w) => w === shown) !== null);
  }

  private contentOpacity(strip: Strip): number {
    return this.isFocused(strip) ? 255 : Math.round(255 * BACKDROP_OPACITY);
  }

  private restyleAll(): void {
    for (const strip of this.strips.values()) this.styleStrip(strip);
  }

  private onScroll(strip: Strip, event: unknown): boolean {
    const delta = scrollSteps(strip, event);
    if (delta !== 0) this.scrollBy(strip, delta);
    return Clutter.EVENT_STOP;
  }

  private scrollBy(strip: Strip, delta: number): void {
    const next = clampFirst(strip.first + delta, strip.count, strip.capacity);
    if (next === strip.first) return;
    strip.first = next;
    this.hooks.relayout();
  }

  // Drops every bar at once (disable).
  destroy(): void {
    for (const strip of [...this.strips.values()]) this.drop(strip, false);
    this.fader.cutShort();
    this.disconnect();
  }

  private drop(strip: Strip, animate: boolean): void {
    // Another bar can have its tile by now.
    if (this.strips.get(strip.leaf) === strip) this.strips.delete(strip.leaf);
    strip.entrance?.cancel?.();
    strip.entrance = null;
    // What fades is taken out of the holder, which goes at once.
    const fade = animate && strip.holder.visible;
    for (const tab of strip.tabs.values()) this.release(tab, fade);
    strip.tabs.clear();
    // The separators go with the holder.
    strip.separators = [];
    if (fade) this.fader.fadeAway(strip.bar);
    if (strip.marks) dropMarks(strip.marks, fade ? this.fader : null);
    strip.marks = null;
    this.unfollow(strip);
    strip.holder.destroy();
    if (this.strips.size === 0) this.disconnect();
  }

  private release(tab: StackTab, fade: boolean): void {
    if (!fade) {
      tab.destroy();
      return;
    }
    tab.detach();
    this.fader.fadeAway(tab.box);
  }

  // Keeps each holder just below the window its stack shows, so what covers
  // that window covers its bar too.
  private restack(): void {
    for (const strip of this.strips.values()) this.restackStrip(strip);
  }

  private restackStrip(strip: Strip): void {
    restackBelow(strip.leaf.window.get_compositor_private(), [strip.holder], this.log);
  }

  // Each of the holder's children above the one before it: the bar at the
  // bottom, then the scroll area, the separators, the tabs and the marks.
  private orderChildren(strip: Strip): void {
    const marks = strip.marks ? [strip.marks.area, strip.marks.before, strip.marks.after] : [];
    const tabs = [...strip.tabs.values()].map((t) => t.box);
    for (const child of [strip.bar, ...marks.slice(0, 1), ...strip.separators, ...tabs, ...marks.slice(1)]) {
      strip.holder.set_child_above_sibling(child, null);
    }
  }

  private connectIfNeeded(): void {
    if (this.restackedId !== null) return;
    this.restackedId = global.display.connect("restacked", () => this.restack());
    this.focusId = global.display.connect("notify::focus-window", () => this.restyleAll());
    this.animationsId = St.Settings.get().connect("notify::enable-animations", () => {
      if (!this.hooks.animationsEnabled()) {
        for (const strip of this.strips.values()) this.finishEntrance(strip);
      }
    });
    this.overviewIds = [
      Main.overview.connect("showing", () => this.fadeOverviewOut()),
      Main.overview.connect("shown", () => this.overviewFader.cutShort()),
      Main.overview.connect("hiding", () => {
        this.overviewFader.cutShort();
        this.fadeOverviewIn();
      }),
      Main.overview.connect("hidden", () => this.finishOverviewFade()),
    ];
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
    try {
      const desktop = new Gio.Settings({ schema_id: "org.gnome.desktop.interface" });
      const read = (): void => {
        this.palette = tabPalette(schemeFor(desktop.get_string("color-scheme")));
      };
      read();
      this.schemeId = desktop.connect("changed::color-scheme", () => {
        read();
        this.restyleAll();
      });
      this.desktop = desktop;
    } catch (e) {
      this.log.debug("no color scheme, light tabs: %s", String(e));
    }
  }

  private disconnect(): void {
    if (this.restackedId !== null) global.display.disconnect(this.restackedId);
    this.restackedId = null;
    if (this.focusId !== null) global.display.disconnect(this.focusId);
    this.focusId = null;
    if (this.animationsId !== null) St.Settings.get().disconnect(this.animationsId);
    this.animationsId = null;
    for (const id of this.overviewIds) Main.overview.disconnect(id);
    this.overviewIds = [];
    this.overviewFader.cutShort();
    if (this.uiGroupChildAddedId !== null) Main.uiGroup.disconnect(this.uiGroupChildAddedId);
    this.uiGroupChildAddedId = null;
    if (this.desktop && this.schemeId !== null) this.desktop.disconnect(this.schemeId);
    this.desktop = null;
    this.schemeId = null;
  }

  private fadeOverviewOut(): void {
    this.overviewFader.cutShort();
    if (!this.hooks.animationsEnabled()) return;
    for (const strip of this.strips.values()) {
      const { holder, bar, workspaceId } = strip;
      if (workspaceId !== this.hooks.activeWorkspaceId()) continue;
      // The holder is as large as the window; only the bar is drawn.
      this.overviewFader.fadeCopy(holder, bar);
      // The copy has taken over a bar still fading in, which must not come
      // back from the overview faint.
      this.finishEntrance(strip);
    }
  }

  // The overview draws its own copies of the windows and keeps the window
  // group, bars included, off screen until it is gone: copies of the bars
  // fade in meanwhile, also those a sync brings while it closes.
  private fadeOverviewIn(): void {
    if (!Main.overview.closing || !this.hooks.animationsEnabled()) return;
    for (const { holder, bar, workspaceId } of this.strips.values()) {
      if (workspaceId === this.hooks.activeWorkspaceId()) this.overviewFader.fadeCopyIn(holder, bar);
    }
  }

  // A bar without a copy, as a window covered it, fades in once it is drawn
  // again.
  private finishOverviewFade(): void {
    const arrived = this.overviewFader.takeArrived();
    if (!this.hooks.animationsEnabled()) return;
    for (const { holder } of this.strips.values()) {
      if (!arrived.has(holder)) this.fadeIn(holder);
    }
  }

  // Called after placement, when it is known whether the window is waiting
  // for a commit or has already started moving.
  startEntrances(): void {
    for (const strip of this.strips.values()) {
      if (!strip.entrance) continue;
      const ready = (): void => {
        strip.entrance = null;
        if (this.hooks.animationsEnabled()) this.fadeIn(strip.holder);
        else this.finishEntrance(strip);
      };
      const cancel = this.hooks.afterCommit(strip.leaf.window, ready);
      if (cancel) strip.entrance.cancel = cancel;
      else ready();
    }
  }

  private finishEntrance(strip: Strip): void {
    strip.entrance?.cancel?.();
    strip.entrance = null;
    strip.holder.remove_transition("opacity");
    strip.holder.opacity = 255;
  }

  private fadeIn(holder: Clutter.Actor): void {
    holder.opacity = FADE_FROM;
    holder.ease({ opacity: 255, duration: FADE_MS, mode: Clutter.AnimationMode.EASE_OUT_QUAD });
  }

  // The workspace-switch slide draws window clones only: each bar is copied
  // into its workspace's layer, below its shown window's clone.
  private addToSlide(child: Clutter.Actor): void {
    forEachSlideLayer(child, (layer) => {
      for (const strip of this.strips.values()) {
        if (strip.workspaceId !== layer.workspaceId || strip.monitorIndex !== layer.monitor.index) continue;
        const anchor = layer.cloneOf(strip.leaf.window.get_compositor_private());
        layer.addCopy(strip.holder, anchor);
      }
    });
  }
}
