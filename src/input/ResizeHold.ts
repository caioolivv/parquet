// SPDX-License-Identifier: GPL-3.0-or-later

import Clutter from "gi://Clutter";
import GLib from "gi://GLib";
import Shell from "gi://Shell";

import * as Main from "resource:///org/gnome/shell/ui/main.js";

import { advanceHeld, heldRatio, HOLD_DELAY_MS } from "../model/HeldResize.js";
import type { SplitNode } from "../model/LayoutTree.js";
import { Logger } from "../model/Logger.js";
import { RATIO_MAX, RATIO_MIN } from "../model/MinSize.js";
import type { MetaWindow, MetaWindowActor } from "../model/types.js";

// Carries a resize on while its shortcut is held, a frame at a time, and ends
// it when it can no longer go on.

// The modifiers a shortcut can be made of; Caps Lock and Num Lock are not.
const SHORTCUT_MODIFIERS =
  Clutter.ModifierType.SHIFT_MASK |
  Clutter.ModifierType.CONTROL_MASK |
  Clutter.ModifierType.MOD1_MASK |
  // Mod3 and Mod5, AltGr among them.
  Clutter.ModifierType.MOD3_MASK |
  Clutter.ModifierType.MOD4_MASK |
  Clutter.ModifierType.MOD5_MASK |
  Clutter.ModifierType.SUPER_MASK |
  Clutter.ModifierType.META_MASK |
  Clutter.ModifierType.HYPER_MASK;
// The tick's timeline repeats until stopped, so its length only has to
// outlast a frame.
const TICK_TIMELINE_MS = 1000;

// What a resize shortcut's press moved: the split above `window`, toward
// `sign`.
export interface Resize {
  window: MetaWindow;
  split: SplitNode;
  sign: 1 | -1;
}

export interface ResizeHoldHooks {
  // Whether `window` can still be resized along `split`.
  canResize: (window: MetaWindow, split: SplitNode) => boolean;
  // The ratio nearest `ratio` that the windows' minimum sizes allow.
  bound: (window: MetaWindow, split: SplitNode, ratio: number) => number;
  // Moves the split and places the windows at once.
  move: (split: SplitNode, ratio: number) => void;
  // Answers a hold that has no room left to go on.
  refused: (window: MetaWindow) => void;
}

interface Hold extends Resize {
  // The shortcut held.
  name: string;
  modifiers: number;
  // The time the hold counts for, and when it last did.
  heldMs: number;
  tickedAt: number;
  // The ratio the press left, and the one the split was last moved to.
  base: number;
  ratio: number;
  // Past the delay, moving the windows every frame.
  moving: boolean;
  timeline: Clutter.Timeline;
}

// A resize shortcut held down: once per frame the split goes on from where the
// press's step left it, until the key or a modifier is let go or there is no
// room or no window left to resize.
export class ResizeHold {
  private readonly log = new Logger("ResizeHold");
  private current: Hold | null = null;
  private overviewId: number | null = null;

  constructor(private readonly hooks: ResizeHoldHooks) {}

  // The overview takes the release of the key with it.
  start(): void {
    this.overviewId = Main.overview.connect("showing", () => this.stop());
  }

  // Watches the shortcut `name`, pressed with `modifiers`, after its step.
  begin(name: string, resize: Resize, modifiers: number): void {
    this.stop();
    const actor = resize.window.get_compositor_private() as MetaWindowActor | null;
    if (!actor) return;
    const timeline = new Clutter.Timeline({ actor, duration: TICK_TIMELINE_MS, repeat_count: -1 });
    this.current = {
      ...resize,
      name,
      modifiers: modifiers & SHORTCUT_MODIFIERS,
      heldMs: 0,
      tickedAt: GLib.get_monotonic_time(),
      base: resize.split.ratio,
      ratio: resize.split.ratio,
      moving: false,
      timeline,
    };
    timeline.connect("new-frame", () => this.tick());
    timeline.start();
  }

  release(name: string): void {
    if (this.current?.name === name) this.stop();
  }

  // Whether a hold is moving windows, which are then placed as a drag places
  // them.
  isMoving(): boolean {
    return this.current?.moving ?? false;
  }

  focusChanged(window: MetaWindow | null): void {
    if (window !== this.current?.window) this.stop();
  }

  stop(): void {
    const hold = this.current;
    if (!hold) return;
    this.current = null;
    hold.timeline.stop();
    if (hold.moving) this.log.debug("hold %s ended at %s", hold.name, hold.ratio.toFixed(3));
  }

  pendingSources(): number {
    return this.current ? 1 : 0;
  }

  destroy(): void {
    this.stop();
    if (this.overviewId !== null) {
      Main.overview.disconnect(this.overviewId);
      this.overviewId = null;
    }
  }

  private tick(): void {
    const hold = this.current;
    if (!hold) return;
    // A modifier let go before the key brings no release event, and nor does
    // the key once the modifiers have changed or a modal dialog is up.
    const [, , state] = global.get_pointer();
    if (
      (state & SHORTCUT_MODIFIERS) !== hold.modifiers ||
      // Typed as the NONE it starts at.
      (Main.actionMode as Shell.ActionMode) !== Shell.ActionMode.NORMAL ||
      // Moved by something else: a window opened or closed, a rotation.
      hold.split.ratio !== hold.ratio ||
      !this.hooks.canResize(hold.window, hold.split)
    ) {
      this.stop();
      return;
    }

    const now = GLib.get_monotonic_time();
    hold.heldMs = advanceHeld(hold.heldMs, (now - hold.tickedAt) / 1000);
    hold.tickedAt = now;
    if (hold.heldMs < HOLD_DELAY_MS) return;
    const limit = this.hooks.bound(hold.window, hold.split, hold.sign > 0 ? RATIO_MAX : RATIO_MIN);
    const wanted = heldRatio(hold.base, hold.sign, hold.heldMs);
    const ratio = hold.sign > 0 ? Math.min(wanted, limit) : Math.max(wanted, limit);
    if (ratio !== hold.ratio) {
      hold.moving = true;
      hold.ratio = ratio;
      this.hooks.move(hold.split, ratio);
    }
    // After the placement, which would end the shake.
    if (ratio === limit) {
      this.hooks.refused(hold.window);
      this.stop();
    }
  }
}
