// SPDX-License-Identifier: GPL-3.0-or-later

import Clutter from "gi://Clutter";
import Gio, { type GioSettings } from "gi://Gio";
import St, { type StWidget } from "gi://St";
import * as Main from "resource:///org/gnome/shell/ui/main.js";
import type { LeafNode } from "./LayoutTree.js";
import { Logger } from "./Logger.js";
import { StackTab } from "./StackTab.js";
import {
  dropMarks, Fader, forEachSlideLayer, makeMarks, placeMarks, restackBelow, scrollSteps, showMarks, styleMarks,
  type Marks,
} from "./StripChrome.js";
import { clampFirst, revealFirst, type StackLayout } from "./StripLayout.js";
import {
  BACKDROP_OPACITY, BAR_RADIUS_PX, schemeFor, TAB_RADIUS_PX, tabPalette, type TabPalette,
} from "./TabStyle.js";
import { isDestroyed } from "./Thumbnail.js";
import type { MetaWindow, WorkAreaRect } from "./types.js";

// The bar of tabs along the top of a stack's tile (PR-39), drawn as
// libadwaita's tab bar, light or dark with the desktop's colour scheme: one
// tab per window of the stack, in its order, sharing the bar's length, the
// one shown tinted. While the stack's window does not have the focus the
// bar is drawn as an unfocused libadwaita window's. Clicking a tab focuses
// its window, which the Coordinator's focus handler then shows. Tabs
// narrower than a minimum give way to overflow marks at both ends, and the
// bar scrolls (a wheel, or a touchpad or tilt wheel sideways).

export const STACK_STRIP = {
  // The length along the bar of each overflow mark.
  markPx: 40,
  // Tabs share the bar's length down to this width, and no narrower.
  minTabWidth: 120,
};

// A separator's inset from the top and bottom of the tabs beside it.
const SEPARATOR_INSET_PX = 6;

// One stack's bar as the relayout lays it out.
export interface StackStripEntry {
  leaf: LeafNode;
  workspaceId: number;
  monitorIndex: number;
  layout: StackLayout;
}

export interface StackStripHooks {
  animationsEnabled(): boolean;
  activeWorkspaceId(): number;
  // The bar scrolled: lay it out again.
  relayout(): void;
}

interface Strip {
  leaf: LeafNode;
  workspaceId: number;
  monitorIndex: number;
  bar: StWidget;
  tabs: Map<MetaWindow, StackTab>;
  // One between each two tabs in sight, first to last.
  separators: StWidget[];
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
  private restackedId: number | null = null;
  private uiGroupChildAddedId: number | null = null;
  private focusId: number | null = null;
  private desktop: GioSettings | null = null;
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
    const live = new Set<LeafNode>();
    for (const entry of entries) {
      live.add(entry.leaf);
      let strip = this.strips.get(entry.leaf);
      if (!strip) {
        strip = {
          leaf: entry.leaf, workspaceId: entry.workspaceId, monitorIndex: entry.monitorIndex, bar: this.makeBar(),
          tabs: new Map(), separators: [], first: 0, capacity: Number.MAX_SAFE_INTEGER, count: 0, scrollRemainder: 0,
          marks: null, shown: null,
        };
        this.strips.set(entry.leaf, strip);
      }
      strip.workspaceId = entry.workspaceId;
      strip.monitorIndex = entry.monitorIndex;
      this.syncStrip(strip, entry.layout, entry.workspaceId === active, animate);
    }
    for (const [leaf, strip] of [...this.strips]) {
      if (!live.has(leaf)) this.drop(strip, animate);
    }
  }

  private makeBar(): StWidget {
    const bar = new St.Widget({ reactive: true, name: "gnome-tiling-stack-bar" });
    global.window_group.add_child(bar);
    return bar;
  }

  private syncStrip(strip: Strip, layout: StackLayout, visible: boolean, animate: boolean): void {
    const members = strip.leaf.stack ?? [strip.leaf.window];
    strip.count = members.length;
    strip.capacity = Math.max(1, layout.capacity);
    // A window newly shown (a click, Alt+Tab, the keys) is scrolled into
    // sight; otherwise the bar stays where the user scrolled it.
    strip.first = clampFirst(strip.first, members.length, strip.capacity);
    if (strip.leaf.window !== strip.shown) {
      strip.shown = strip.leaf.window;
      strip.first = revealFirst(strip.first, members.indexOf(strip.shown), members.length, strip.capacity);
    }

    const { bar } = strip;
    if (!isDestroyed(bar)) {
      bar.set_position(layout.strip.x, layout.strip.y);
      bar.set_size(layout.strip.width, layout.strip.height);
      bar.visible = visible;
    }

    const inSight = new Set(members.slice(strip.first, strip.first + strip.capacity));
    for (const [window, tab] of [...strip.tabs]) {
      if (inSight.has(window)) continue;
      strip.tabs.delete(window);
      this.release(tab, animate && visible);
    }
    const slots: WorkAreaRect[] = [];
    members.forEach((window, i) => {
      const slot = layout.slots[i - strip.first];
      if (!slot || !inSight.has(window)) return;
      slots.push(slot);
      let tab = strip.tabs.get(window);
      const made = !tab;
      if (!tab) {
        tab = new StackTab(window, slot, {
          isShown: (): boolean => window === strip.leaf.window,
          palette: (): TabPalette => this.palette,
          scroll: (event): boolean => this.onScroll(strip, event),
          hovered: (): void => this.styleSeparators(strip),
        }, this.log);
        strip.tabs.set(window, tab);
      }
      tab.box.visible = visible;
      tab.moveTo(slot, animate && !made);
      if (made && animate && visible) tab.appear(this.contentOpacity(strip));
    });
    this.placeSeparators(strip, slots, visible);

    if (layout.marks) {
      strip.marks ??= makeMarks(
        (direction) => this.scrollBy(strip, direction * strip.capacity),
        (event) => this.onScroll(strip, event),
      );
      const after = Math.max(0, members.length - strip.first - layout.slots.length);
      placeMarks(strip.marks, layout.strip, layout.marks, { before: strip.first, after }, visible);
    } else if (strip.marks) {
      dropMarks(strip.marks, animate ? this.fader : null);
      strip.marks = null;
    }
    this.styleStrip(strip);
    this.restackStrip(strip);
  }

  // A separator in the gap between each two tabs, `slots` first to last.
  private placeSeparators(strip: Strip, slots: WorkAreaRect[], visible: boolean): void {
    const wanted = Math.max(0, slots.length - 1);
    while (strip.separators.length > wanted) strip.separators.pop()?.destroy();
    while (strip.separators.length < wanted) {
      const separator = new St.Widget({ reactive: false });
      global.window_group.add_child(separator);
      strip.separators.push(separator);
    }
    strip.separators.forEach((separator, i) => {
      const left = slots[i];
      const height = Math.max(1, left.height - 2 * SEPARATOR_INSET_PX);
      separator.set_position(left.x + left.width, left.y + Math.trunc((left.height - height) / 2));
      separator.set_size(1, height);
      separator.visible = visible;
    });
  }

  // The bar's colours, each tab's tint and close button, the marks, and
  // the separators.
  private styleStrip(strip: Strip): void {
    const p = this.palette;
    const focused = this.isFocused(strip);
    const opacity = this.contentOpacity(strip);
    if (!isDestroyed(strip.bar)) {
      strip.bar.set_style(
        `background-color: ${focused ? p.bar : p.backdropBar}; border-radius: ${BAR_RADIUS_PX}px; ` +
        `box-shadow: inset 0 -1px ${p.shade};`,
      );
    }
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
        if (!isDestroyed(mark)) mark.opacity = opacity;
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
      if (isDestroyed(separator)) return;
      const quiet = [tabs[i], tabs[i + 1]].some((t) => t !== undefined && (t.window === strip.leaf.window || t.hover));
      separator.set_style(`background-color: ${this.palette.separator};`);
      separator.opacity = quiet ? 0 : opacity;
    });
  }

  private tabsInOrder(strip: Strip): StackTab[] {
    const members = strip.leaf.stack ?? [strip.leaf.window];
    return members.map((w) => strip.tabs.get(w)).filter((t): t is StackTab => t !== undefined);
  }

  // Whether the stack's window has the focus: libadwaita draws the bar of
  // a window that does not as :backdrop.
  private isFocused(strip: Strip): boolean {
    return global.display.focus_window === strip.leaf.window;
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

  // Shows or hides each bar with its workspace.
  onActiveWorkspaceChanged(): void {
    const active = this.hooks.activeWorkspaceId();
    for (const strip of this.strips.values()) {
      const visible = strip.workspaceId === active;
      for (const actor of [strip.bar, ...strip.separators, ...[...strip.tabs.values()].map((t) => t.box)]) {
        if (!isDestroyed(actor)) actor.visible = visible;
      }
      if (strip.marks) showMarks(strip.marks, visible);
    }
  }

  // Drops every bar at once (disable).
  dropAll(): void {
    for (const strip of [...this.strips.values()]) this.drop(strip, false);
    this.fader.cutShort();
    this.disconnect();
  }

  private drop(strip: Strip, animate: boolean): void {
    this.strips.delete(strip.leaf);
    for (const tab of strip.tabs.values()) this.release(tab, animate && tab.box.visible);
    strip.tabs.clear();
    for (const separator of strip.separators) {
      if (!isDestroyed(separator)) separator.destroy();
    }
    strip.separators = [];
    if (!isDestroyed(strip.bar)) {
      if (animate && strip.bar.visible) this.fader.fadeAway(strip.bar);
      else strip.bar.destroy();
    }
    if (strip.marks) dropMarks(strip.marks, animate ? this.fader : null);
    strip.marks = null;
    if (this.strips.size === 0) this.disconnect();
  }

  private release(tab: StackTab, fade: boolean): void {
    if (!fade || isDestroyed(tab.box)) {
      tab.release();
      return;
    }
    tab.release(true);
    this.fader.fadeAway(tab.box);
  }

  // Keeps each bar just below the window its stack shows, so what covers
  // that window covers its bar too.
  private restack(): void {
    for (const strip of this.strips.values()) this.restackStrip(strip);
  }

  private restackStrip(strip: Strip): void {
    const marks = strip.marks ? [strip.marks.before, strip.marks.after] : [];
    const area = strip.marks ? [strip.marks.area] : [];
    restackBelow(
      strip.leaf.window.get_compositor_private?.(),
      [strip.bar, ...area, ...strip.separators, ...[...strip.tabs.values()].map((t) => t.box), ...marks],
      this.log,
    );
  }

  private connectIfNeeded(): void {
    if (this.restackedId !== null) return;
    this.restackedId = global.display.connect("restacked", () => this.restack());
    this.focusId = global.display.connect("notify::focus-window", () => this.restyleAll());
    this.uiGroupChildAddedId = Main.uiGroup.connect("child-added", (_group: unknown, child: unknown) => {
      try {
        this.addToSlide(child);
      } catch (e) {
        this.log.debug("workspace slide: %s", String(e));
      }
    });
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
      this.log.debug("no colour scheme, light tabs: %s", String(e));
    }
  }

  private disconnect(): void {
    if (this.restackedId !== null) global.display.disconnect(this.restackedId);
    this.restackedId = null;
    if (this.focusId !== null) global.display.disconnect(this.focusId);
    this.focusId = null;
    if (this.uiGroupChildAddedId !== null) Main.uiGroup.disconnect(this.uiGroupChildAddedId);
    this.uiGroupChildAddedId = null;
    if (this.desktop && this.schemeId !== null) this.desktop.disconnect(this.schemeId);
    this.desktop = null;
    this.schemeId = null;
  }

  // The workspace-switch slide draws window clones only: each bar is copied
  // into its workspace's layer, below its shown window's clone.
  private addToSlide(child: unknown): void {
    forEachSlideLayer(child, (layer) => {
      for (const strip of this.strips.values()) {
        if (strip.workspaceId !== layer.workspaceId || strip.monitorIndex !== layer.monitor.index) continue;
        const anchor = layer.cloneOf(strip.leaf.window.get_compositor_private?.());
        const actors = [strip.bar, ...strip.separators, ...[...strip.tabs.values()].map((t) => t.box)];
        for (const actor of actors) {
          if (!isDestroyed(actor)) layer.addCopy(actor, anchor);
        }
      }
    });
  }
}
