// SPDX-License-Identifier: GPL-3.0-or-later

import Clutter from "gi://Clutter";
import GObject from "gi://GObject";
import St from "gi://St";

import { Logger } from "../model/Logger.js";
import type { MetaWindow, MetaWindowActor, WorkAreaRect } from "../model/types.js";
import { readAccentHex } from "../shell/Accent.js";
import type { Settings } from "../shell/Settings.js";
import { type Follow, followActor } from "./ActorFollow.js";

// A ring in the accent color around the focused window's frame, drawn just
// outside it, over the gap.
//
// At a fractional scale the window's drawn edge can land a screen pixel inside
// its frame, since Mutter and the client each round. A second, one-pixel ring
// covers that pixel; St rounds border widths to whole logical pixels, so one
// ring cannot be a screen pixel wider.

// The ring's width, in logical pixels.
const BORDER_PX = 3;
// The inner ring's width: the least that reaches from the outer ring over the
// screen pixel at any fractional scale.
const LIP_PX = 1;
// libadwaita's window corner radius (--window-radius), which the ring's
// inner edge follows. See docs/mutter.md, "Window properties".
const WINDOW_RADIUS_PX = 15;

export interface FocusBorderHooks {
  // Whether `window`, focused, gets the border: one Parquet manages, or a dialog
  // or child with a frame of its own, on a screen it lays out.
  wantsBorder(window: MetaWindow): boolean;
  isTiledStackMember(window: MetaWindow): boolean;
  isAnimating(window: MetaWindow): boolean;
}

// The window the border is on, and what follows it.
interface Attached {
  window: MetaWindow;
  actor: MetaWindowActor;
  bindings: Follow[];
  sizeId: number;
  actorIds: number[];
}

// The focused window, with or without the border.
interface Watched {
  window: MetaWindow;
  ids: number[];
}

export class FocusBorder {
  private readonly log = new Logger("FocusBorder");
  private readonly hooks: FocusBorderHooks;
  private readonly settings: Settings | undefined;
  private unsubscribe: (() => void) | null = null;
  // Sized and moved with the window's actor, so the ring inside it is
  // placed in the actor's own coordinates.
  private holder: Clutter.Actor | null = null;
  private ring: St.Widget | null = null;
  // The inner ring, a child of `ring`, shown at fractional scales.
  private lip: St.Widget | null = null;
  private displayIds: number[] = [];
  private accentId: number | null = null;
  private attached: Attached | null = null;
  private watched: Watched | null = null;

  constructor(hooks: FocusBorderHooks, settings: Settings | undefined) {
    this.hooks = hooks;
    this.settings = settings;
  }

  start(): void {
    if (this.unsubscribe) return;
    if (this.settings) {
      this.unsubscribe = this.settings.onChanged("show-focus-border", () => this.applySetting());
    } else {
      this.unsubscribe = (): void => {};
    }
    this.applySetting();
  }

  destroy(): void {
    this.unsubscribe?.();
    this.unsubscribe = null;
    this.turnOff();
  }

  // Puts the border on the focused window, or takes it away, after anything
  // that changes which window gets one.
  sync(): void {
    if (!this.holder) return;
    const focused = (global.display.focus_window as MetaWindow | null | undefined) ?? null;
    this.watch(focused);
    const actor = focused ? (focused.get_compositor_private() as MetaWindowActor | null) : null;
    if (!focused || !actor || actor.is_destroyed() || !this.shows(focused)) {
      this.detach();
      return;
    }
    if (this.attached?.window !== focused) this.attach(focused, actor);
    // Its monitor, or that monitor's scale, can change with its size unchanged.
    else this.place();
    this.restack();
  }

  // A window that is gone loses the border without touching its actor.
  forget(window: MetaWindow): void {
    if (this.watched?.window === window) this.watch(null);
    if (this.attached?.window === window) this.detach();
  }

  // Where the ring is drawn and whose it is, for the scenario tests.
  describe(): { windowId: number; rect: WorkAreaRect; inner: WorkAreaRect; mapped: boolean } | null {
    if (!this.attached || !this.ring || !this.lip) return null;
    const rect = extentsOf(this.ring);
    const factor = St.ThemeContext.get_for_stage(global.stage).scale_factor;
    // The inner edge of whichever ring reaches further in.
    const inner = this.lip.visible
      ? shrink(extentsOf(this.lip), LIP_PX * factor)
      : shrink(rect, BORDER_PX * factor);
    return {
      windowId: Number(this.attached.window.get_id()),
      rect,
      inner,
      mapped: this.ring.is_mapped(),
    };
  }

  // Maximized or full screen, a window has no edge to mark.
  private shows(window: MetaWindow): boolean {
    if (window.is_fullscreen()) return false;
    if (window.maximized_horizontally && window.maximized_vertically) return false;
    return this.hooks.wantsBorder(window);
  }

  private applySetting(): void {
    if (this.settings?.showFocusBorder ?? true) this.turnOn();
    else this.turnOff();
  }

  private turnOn(): void {
    if (this.holder) return;
    this.holder = new Clutter.Actor({ name: "parquet-focus-border", reactive: false, visible: false });
    // Not reactive: the ring lies over the client's resize edges.
    this.ring = new St.Widget({ reactive: false });
    this.lip = new St.Widget({ reactive: false, visible: false });
    this.ring.add_child(this.lip);
    this.holder.add_child(this.ring);
    global.window_group.add_child(this.holder);
    this.style();
    this.displayIds = [
      global.display.connect("notify::focus-window", () => this.sync()),
      global.display.connect("restacked", () => this.restack()),
    ];
    this.accentId = St.Settings.get().connect("notify::accent-color", () => this.style());
    this.sync();
  }

  private turnOff(): void {
    this.watch(null);
    this.detach();
    for (const id of this.displayIds) global.display.disconnect(id);
    this.displayIds = [];
    if (this.accentId !== null) St.Settings.get().disconnect(this.accentId);
    this.accentId = null;
    this.holder?.destroy();
    this.holder = null;
    this.ring = null;
    this.lip = null;
  }

  // What can change whether the focused window gets a border, watched while it
  // has none too: a dialog or child window is not tracked, so nothing else
  // re-syncs when it is un-maximized, moves to another screen, changes type or goes.
  private watch(window: MetaWindow | null): void {
    if (this.watched?.window === window) return;
    for (const id of this.watched?.ids ?? []) this.watched!.window.disconnect(id);
    this.watched = null;
    if (!window) return;
    const resync = (): void => this.sync();
    this.watched = {
      window,
      ids: [
        window.connect("notify::maximized-horizontally", resync),
        window.connect("notify::maximized-vertically", resync),
        window.connect("notify::fullscreen", resync),
        window.connect("notify::main-monitor", resync),
        window.connect("notify::window-type", resync),
        window.connect("unmanaged", () => this.forget(window)),
      ],
    };
  }

  private attach(window: MetaWindow, actor: MetaWindowActor): void {
    this.detach();
    const holder = this.holder!;
    const bindings = followActor(actor, holder);
    // A new window whose client redraws late is held by hiding its surface
    // container, under an actor that is opaque and shown: the ring waits
    // for the container too. It multiplies with the holder's opacity.
    const surface = actor.get_first_child();
    if (surface) {
      bindings.push(
        surface.bind_property("opacity", this.ring!, "opacity", GObject.BindingFlags.SYNC_CREATE),
      );
    }
    this.attached = {
      window,
      actor,
      bindings,
      sizeId: window.connect("size-changed", () => this.place()),
      actorIds: [
        actor.connect("notify::width", () => this.place()),
        actor.connect("notify::height", () => this.place()),
        // The old actor can emit destroy after the handoff. See docs/mutter.md, "Window actors and visibility".
        actor.connect("destroy", () => {
          if (this.attached?.actor === actor) this.detach();
        }),
      ],
    };
    this.followOpacityUntilShown(this.attached, holder);
    this.place();
    this.log.debug("on %s", window.get_title() ?? "unknown");
  }

  // A window not drawn yet takes its border's opacity with it until it is
  // drawn opaque: one fading in under the shell's open animation, or one
  // hidden in focus mode's strip, which is shown held at opacity
  // 0 while its snapshot grows from the thumbnail, away from its frame. Only
  // until then: a resize also holds the window at 0, at its own frame, and a
  // border kept in step would blink.
  private followOpacityUntilShown(attached: Attached, holder: Clutter.Actor): void {
    const { actor } = attached;
    holder.opacity = 255;
    if (actor.opacity === 255 && actor.visible) return;
    // A hidden stack member has its frame in the tile already. Showing it
    // may immediately start a resize there, even before focus reaches it.
    if (
      this.hooks.isTiledStackMember(attached.window) &&
      (actor.opacity === 255 || (actor.visible && this.hooks.isAnimating(attached.window)))
    )
      return;
    const binding = actor.bind_property("opacity", holder, "opacity", GObject.BindingFlags.SYNC_CREATE);
    attached.bindings.push(binding);
    // Not on notify::visible: a thumbnail's window is shown, then held at 0,
    // in one turn.
    const id = actor.connect("notify::opacity", () => {
      if (actor.opacity !== 255 || !actor.visible) return;
      binding.unbind();
      holder.opacity = 255;
      actor.disconnect(id);
      attached.bindings = attached.bindings.filter((other) => other !== binding);
      attached.actorIds = attached.actorIds.filter((other) => other !== id);
    });
    attached.actorIds.push(id);
  }

  private detach(): void {
    const attached = this.attached;
    if (!attached) return;
    this.attached = null;
    for (const binding of attached.bindings) binding.unbind();
    attached.window.disconnect(attached.sizeId);
    if (!attached.actor.is_destroyed()) {
      for (const id of attached.actorIds) attached.actor.disconnect(id);
    }
    if (this.holder) this.holder.visible = false;
  }

  // The ring goes around the frame, which sits inside the actor's buffer by
  // the client's shadow margins.
  private place(): void {
    if (!this.attached || !this.ring || !this.lip) return;
    const { window } = this.attached;
    const frame = window.get_frame_rect();
    const buffer = window.get_buffer_rect();
    const factor = St.ThemeContext.get_for_stage(global.stage).scale_factor;
    const t = BORDER_PX * factor;
    this.ring.set_position(frame.x - buffer.x - t, frame.y - buffer.y - t);
    this.ring.set_size(frame.width + 2 * t, frame.height + 2 * t);
    const monitor = window.get_monitor();
    const scale = monitor < 0 ? 1 : global.display.get_monitor_scale(monitor);
    this.lip.visible = !Number.isInteger(scale);
    if (!this.lip.visible) return;
    // Its inner edge one screen pixel inside the frame.
    const inset = 1 / scale;
    const width = LIP_PX * factor;
    this.lip.set_position(t - width + inset, t - width + inset);
    this.lip.set_size(frame.width + 2 * (width - inset), frame.height + 2 * (width - inset));
  }

  private style(): void {
    const color = readAccentHex();
    const ring = (width: number): string =>
      `border: ${width}px solid ${color}; border-radius: ${WINDOW_RADIUS_PX + width}px;`;
    this.ring?.set_style(ring(BORDER_PX));
    this.lip?.set_style(ring(LIP_PX));
  }

  // Just above the window, so what covers the window covers its border too.
  // See docs/mutter.md, "Window actors and visibility".
  private restack(): void {
    const actor = this.attached?.actor;
    if (!actor || !this.holder || actor.is_destroyed()) return;
    const parent = actor.get_parent();
    if (parent !== this.holder.get_parent() || actor.get_next_sibling() === this.holder) return;
    parent!.set_child_above_sibling(this.holder, actor);
  }
}

function extentsOf(actor: Clutter.Actor): WorkAreaRect {
  const e = actor.get_transformed_extents();
  return { x: e.get_x(), y: e.get_y(), width: e.get_width(), height: e.get_height() };
}

function shrink({ x, y, width, height }: WorkAreaRect, by: number): WorkAreaRect {
  return { x: x + by, y: y + by, width: width - 2 * by, height: height - 2 * by };
}
