// SPDX-License-Identifier: GPL-3.0-or-later

import Clutter from "gi://Clutter";
import Pango from "gi://Pango";
import Shell from "gi://Shell";
import St, { type StLabel, type StWidget } from "gi://St";
import type { Logger } from "./Logger.js";
import { CLOSE_BUTTON_PX, TAB_RADIUS_PX, tabBackground, type TabPalette } from "./TabStyle.js";
import { scaledMs } from "./AnimationSpeed.js";
import { isDestroyed } from "./Thumbnail.js";
import type { MetaWindow, WorkAreaRect } from "./types.js";

// One tab of a stack's bar (PR-39), drawn as libadwaita's tabs are: its
// window's app icon and title centred, a close button at its end while it
// is the window shown or under the pointer, and a tint for either. A click
// focuses the window, which the Coordinator's focus handler then shows; a
// middle click or the button closes it. A scroll over it scrolls its bar.

// The box's actor name is this and the window's id: how the scenario tests
// find a stack's tabs.
export const TAB_NAME_PREFIX = "parquet-stack:";

const MOVE_MS = 150;
const ICON_PX = 16;

export interface StackTabHooks {
  // Whether this tab's window is the one its stack shows.
  isShown(): boolean;
  palette(): TabPalette;
  // A scroll over the tab.
  scroll(event: unknown): boolean;
  // The pointer came onto the tab or left it.
  hovered(): void;
}

type Signal = { target: { disconnect(id: number): void }; id: number };

export class StackTab {
  readonly window: MetaWindow;
  readonly box: StWidget;
  private readonly label: StLabel;
  private readonly close: StWidget;
  private readonly hooks: StackTabHooks;
  private signals: Signal[] = [];
  // The opacity the tab is at or fading to.
  private opacity = 255;

  constructor(window: MetaWindow, slot: WorkAreaRect, hooks: StackTabHooks, log: Logger) {
    this.window = window;
    this.hooks = hooks;
    const id = String(window.get_id?.() ?? "");
    const box = new St.BoxLayout({ reactive: true, track_hover: true, name: `${TAB_NAME_PREFIX}${id}` });
    this.box = box;

    // As wide as the close button, so the title stays centred on the tab.
    const spacer = new St.Widget();
    spacer.set_size(CLOSE_BUTTON_PX, CLOSE_BUTTON_PX);
    spacer.y_align = Clutter.ActorAlign.CENTER;
    box.add_child(spacer);

    const centre = new St.BoxLayout({ x_expand: true, x_align: Clutter.ActorAlign.CENTER });
    centre.y_align = Clutter.ActorAlign.CENTER;
    centre.set_style("spacing: 6px;");
    const icon = makeIcon(window, log);
    if (icon) {
      icon.y_align = Clutter.ActorAlign.CENTER;
      centre.add_child(icon);
    }
    const label = new St.Label({ text: window.get_title?.() ?? "", y_align: Clutter.ActorAlign.CENTER });
    label.clutter_text.single_line_mode = true;
    label.clutter_text.ellipsize = Pango.EllipsizeMode.END;
    centre.add_child(label);
    box.add_child(centre);
    this.label = label;

    const close = new St.Button({ reactive: true, can_focus: false, track_hover: true });
    close.set_child(new St.Icon({ icon_name: "window-close-symbolic", icon_size: ICON_PX }));
    close.set_size(CLOSE_BUTTON_PX, CLOSE_BUTTON_PX);
    close.y_align = Clutter.ActorAlign.CENTER;
    box.add_child(close);
    this.close = close;

    global.window_group.add_child(box);
    this.place(slot);

    const press = (event: unknown): boolean => {
      const button = (event as { get_button?(): number }).get_button?.() ?? Clutter.BUTTON_PRIMARY;
      if (button === Clutter.BUTTON_MIDDLE) {
        window.delete?.(global.get_current_time());
        return Clutter.EVENT_STOP;
      }
      if (button !== Clutter.BUTTON_PRIMARY) return Clutter.EVENT_PROPAGATE;
      window.activate?.(global.get_current_time());
      return Clutter.EVENT_STOP;
    };
    this.signals.push({ target: box, id: box.connect("button-press-event", (_a: unknown, e: unknown) => press(e)) });
    this.signals.push({
      target: box,
      id: box.connect("touch-event", (_a: unknown, event: unknown) => {
        const type = (event as { type?(): number }).type?.();
        if (type !== Clutter.EventType.TOUCH_BEGIN) return Clutter.EVENT_PROPAGATE;
        window.activate?.(global.get_current_time());
        return Clutter.EVENT_STOP;
      }),
    });
    this.signals.push({ target: close, id: close.connect("clicked", () => window.delete?.(global.get_current_time())) });
    this.signals.push({ target: close, id: close.connect("notify::hover", () => this.setHighlight()) });
    this.signals.push({ target: box, id: box.connect("scroll-event", (_a: unknown, e: unknown) => hooks.scroll(e)) });
    this.signals.push({
      target: box,
      id: box.connect("notify::hover", () => {
        this.setHighlight();
        hooks.hovered();
      }),
    });
    this.signals.push({
      target: window,
      id: window.connect("notify::title", () => {
        if (!isDestroyed(label)) label.text = window.get_title?.() ?? "";
      }),
    });
    this.setHighlight();
  }

  get hover(): boolean {
    return !isDestroyed(this.box) && this.box.hover;
  }

  // Moves the tab to `slot`, gliding there when `animate`.
  moveTo(slot: WorkAreaRect, animate: boolean): void {
    const { box } = this;
    if (isDestroyed(box)) return;
    box.remove_all_transitions();
    if (!animate) {
      this.place(slot);
      return;
    }
    box.ease({
      x: slot.x, y: slot.y, width: slot.width, height: slot.height,
      duration: scaledMs(MOVE_MS),
      mode: Clutter.AnimationMode.EASE_OUT_QUAD,
    });
  }

  // Fades in where it is, to `opacity`.
  appear(opacity: number): void {
    const { box } = this;
    if (isDestroyed(box)) return;
    this.opacity = opacity;
    box.opacity = 0;
    box.ease({ opacity, duration: scaledMs(MOVE_MS), mode: Clutter.AnimationMode.EASE_OUT_QUAD });
  }

  // Dimmed while its stack's window does not have the focus.
  setOpacity(opacity: number): void {
    const { box } = this;
    if (isDestroyed(box) || opacity === this.opacity) return;
    this.opacity = opacity;
    box.ease({ opacity, duration: scaledMs(MOVE_MS), mode: Clutter.AnimationMode.EASE_OUT_QUAD });
  }

  // The tint for the tab's state, and the close button while the tab is
  // the window shown or under the pointer.
  setHighlight(): void {
    const { box, close } = this;
    if (isDestroyed(box)) return;
    const palette = this.hooks.palette();
    const shown = this.hooks.isShown();
    box.set_style(
      `background-color: ${tabBackground(palette, shown, box.hover)}; color: ${palette.fg}; ` +
      `border-radius: ${TAB_RADIUS_PX}px; padding: 0 2px; spacing: 6px;`,
    );
    const showClose = shown || box.hover;
    close.opacity = showClose ? 255 : 0;
    close.reactive = showClose;
    close.set_style(
      `border-radius: ${CLOSE_BUTTON_PX}px; padding: 0; color: ${palette.fg};` +
      (close.hover ? ` background-color: ${palette.buttonHover};` : ""),
    );
  }

  // Disconnects everything and destroys the tab, unless `keepBox`: the box
  // is then left to the caller (to fade it out).
  release(keepBox = false): void {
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

  private place(slot: WorkAreaRect): void {
    this.box.set_position(slot.x, slot.y);
    this.box.set_size(slot.width, slot.height);
  }
}

function makeIcon(window: MetaWindow, log: Logger): StWidget | null {
  try {
    const app = Shell.WindowTracker.get_default().get_window_app(window);
    return app?.create_icon_texture(ICON_PX) ?? null;
  } catch (e) {
    log.debug("no icon for %s: %s", window.get_title?.() ?? "unknown", String(e));
    return null;
  }
}
