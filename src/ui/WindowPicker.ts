// SPDX-License-Identifier: GPL-3.0-or-later

// Picking a window with the pointer: the grab, the outline over the window a
// click would pick, and which window is drawn at a point.

import Clutter from "gi://Clutter";
import Meta from "gi://Meta";
import St from "gi://St";

import * as Main from "resource:///org/gnome/shell/ui/main.js";

import { Logger } from "../model/Logger.js";
import type { MetaWindow } from "../model/types.js";
import { type PickCandidate, pickWindowAt } from "../model/WindowPick.js";
import { readAccentHex } from "../shell/Accent.js";

// Focus mode's thumbnails on screen, whose windows are themselves hidden.
export type Thumbnails = () => Array<PickCandidate<MetaWindow> & { actor: unknown }>;

// Holds the pointer and keyboard until a click picks the window under it,
// leaving the pointer as it is: the highlight shows the target. Escape, or a
// system modal such as the lock screen, picks nothing.
export class WindowPicker {
  private readonly log = new Logger("WindowPicker");
  private actor: InstanceType<typeof Clutter.Actor> | null = null;
  // An outline over the window a click would pick, following the pointer.
  private highlight: St.Widget | null = null;
  private highlighted: MetaWindow | null = null;
  private paintId: number | null = null;
  private grab: Clutter.Grab | null = null;
  private systemModalId: number | null = null;

  constructor(
    private readonly thumbnails: Thumbnails,
    private readonly done: (window: MetaWindow | null) => void,
  ) {}

  // Whether a pick holds the grab.
  get picking(): boolean {
    return this.grab !== null;
  }

  begin(): void {
    if (this.grab !== null) return;
    // The overview draws windows away from their frames, which are what a
    // pick goes by.
    if (Main.overview.visible) Main.overview.hide();
    const actor = new Clutter.Actor({ reactive: true, name: "parquet-window-picker" });
    actor.add_constraint(
      new Clutter.BindConstraint({ source: global.stage, coordinate: Clutter.BindCoordinate.ALL }),
    );
    const keys = new Clutter.KeyController();
    keys.connect("key-press", (controller: Clutter.KeyController) => {
      if (controller.get_key()[1] === Clutter.KEY_Escape) this.finish(null);
      return Clutter.EVENT_STOP;
    });
    actor.add_action(keys);
    actor.connect("motion-event", (_actor: unknown, event: unknown) => {
      const [x, y] = (event as { get_coords(): [number, number] }).get_coords();
      this.track(x, y);
      return Clutter.EVENT_STOP;
    });
    actor.connect("button-press-event", (_actor: unknown, event: unknown) => {
      const [x, y] = (event as { get_coords(): [number, number] }).get_coords();
      const window = windowAt(x, y, this.thumbnails())?.window ?? null;
      this.log.debug("pick at %d,%d: %s", x, y, window?.get_title() ?? "no window");
      this.finish(window);
      return Clutter.EVENT_STOP;
    });
    const highlight = new St.Widget({
      name: "parquet-pick-highlight",
      reactive: false,
      style: highlightStyle(readAccentHex()),
    });
    highlight.hide();
    Main.uiGroup.add_child(highlight);
    this.highlight = highlight;
    Main.uiGroup.add_child(actor);
    this.actor = actor;
    const grab: Clutter.Grab = Main.pushModal(actor);
    this.grab = grab;
    if (grab.is_revoked()) {
      this.log.warn("the window picker's grab was revoked at once");
      this.finish(null);
      return;
    }
    this.systemModalId = Main.layoutManager.connect("system-modal-opened", () => this.finish(null));
    // Windows also close, hide and reflow under a pointer at rest, and each
    // of those paints. Connected only while picking.
    this.paintId = global.stage.connect("after-paint", () => this.trackPointer());
    this.trackPointer();
    this.log.debug("picking a window");
  }

  // Lets go without picking. Safe at any time, any number of times.
  end(): void {
    const grab = this.grab;
    const actor = this.actor;
    this.grab = null;
    this.actor = null;
    if (this.paintId !== null) {
      global.stage.disconnect(this.paintId);
      this.paintId = null;
    }
    if (this.systemModalId !== null) {
      Main.layoutManager.disconnect(this.systemModalId);
      this.systemModalId = null;
    }
    if (grab !== null) {
      try {
        Main.popModal(grab);
      } catch (e) {
        this.log.warn("popModal failed: %s", String(e));
      }
    }
    actor?.destroy();
    this.highlight?.destroy();
    this.highlight = null;
    this.highlighted = null;
  }

  private trackPointer(): void {
    const [x, y] = global.get_pointer();
    this.track(x, y);
  }

  // Moves the outline to the window under (x, y), or hides it over none.
  private track(x: number, y: number): void {
    const highlight = this.highlight;
    if (!highlight) return;
    const hit = windowAt(x, y, this.thumbnails());
    const window = hit?.window ?? null;
    const rect = hit?.rect;
    // Nothing is touched when nothing moved: a change would paint again.
    const unmoved =
      !rect ||
      (rect.x === highlight.x &&
        rect.y === highlight.y &&
        rect.width === highlight.width &&
        rect.height === highlight.height);
    if (window === this.highlighted && unmoved) return;
    this.highlighted = window;
    if (!rect) {
      highlight.hide();
      return;
    }
    highlight.set_position(rect.x, rect.y);
    highlight.set_size(rect.width, rect.height);
    highlight.show();
  }

  private finish(window: MetaWindow | null): void {
    if (this.grab === null) return;
    this.end();
    this.done(window);
  }
}

// The pick outline: the accent color, a thick border over a light fill.
function highlightStyle(accentHex: string): string {
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(accentHex.slice(i, i + 2), 16));
  return `background-color: rgba(${r}, ${g}, ${b}, 0.15); border: 4px solid ${accentHex}; border-radius: 12px;`;
}

// The window drawn at a stage point on the active workspace, as itself or as
// a thumbnail, with where it is drawn; or null.
function windowAt(
  x: number,
  y: number,
  thumbnails: ReturnType<Thumbnails>,
): PickCandidate<MetaWindow> | null {
  const active = global.workspace_manager.get_active_workspace();
  const windows = global.get_window_actors().flatMap((actor) => {
    const window = actor.meta_window;
    if (!window || !actor.visible || actor.opacity === 0 || window.minimized || window.is_override_redirect())
      return [];
    if (window.get_window_type() !== Meta.WindowType.NORMAL && !window.get_transient_for()) return [];
    if (window.get_workspace() !== active && !window.is_on_all_workspaces()) return [];
    return [{ window, actor: actor as unknown, rect: window.get_frame_rect() }];
  });
  // A thumbnail is not a window actor: take the stacking order from the group
  // both are in.
  const order = global.window_group.get_children() as unknown[];
  const stacked = [...windows, ...thumbnails]
    .sort((a, b) => order.indexOf(a.actor) - order.indexOf(b.actor))
    .map(({ window, rect }) => ({ window: { window, rect }, rect }));
  return pickWindowAt(stacked, x, y);
}
