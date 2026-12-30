// SPDX-License-Identifier: GPL-3.0-or-later

import Clutter from "gi://Clutter";
import GLib from "gi://GLib";
import Shell from "gi://Shell";

import * as Main from "resource:///org/gnome/shell/ui/main.js";

import { advanceHeld } from "../model/HeldResize.js";
import type { MetaWindow, MetaWindowActor } from "../model/types.js";

// Watches a shortcut held down, a frame at a time, until the key or a modifier
// is let go or what it drives says it is over.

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

export interface Held {
  // Called each frame with how long the key counts as held; false ends it.
  tick: (heldMs: number) => boolean;
  // Called once, however the hold ends.
  ended?: () => void;
}

interface Hold extends Held {
  // The shortcut held, and the window it acts on.
  name: string;
  window: MetaWindow;
  modifiers: number;
  // The time the hold counts for, and when it last did.
  heldMs: number;
  tickedAt: number;
  timeline: Clutter.Timeline;
}

// One shortcut is held at a time: the next one takes over.
export class KeyHold {
  private current: Hold | null = null;
  private overviewId: number | null = null;

  // The overview takes the release of the key with it.
  start(): void {
    this.overviewId = Main.overview.connect("showing", () => this.stop());
  }

  // Watches the shortcut `name`, pressed with `modifiers`, after its step.
  begin(name: string, window: MetaWindow, modifiers: number, held: Held): void {
    this.stop();
    const actor = window.get_compositor_private() as MetaWindowActor | null;
    if (!actor) return;
    const timeline = new Clutter.Timeline({ actor, duration: TICK_TIMELINE_MS, repeat_count: -1 });
    this.current = {
      ...held,
      name,
      window,
      modifiers: modifiers & SHORTCUT_MODIFIERS,
      heldMs: 0,
      tickedAt: GLib.get_monotonic_time(),
      timeline,
    };
    timeline.connect("new-frame", () => this.tick());
    timeline.start();
  }

  release(name: string): void {
    if (this.current?.name === name) this.stop();
  }

  focusChanged(window: MetaWindow | null): void {
    if (window !== this.current?.window) this.stop();
  }

  stop(): void {
    const hold = this.current;
    if (!hold) return;
    this.current = null;
    hold.timeline.stop();
    hold.ended?.();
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
      (Main.actionMode as Shell.ActionMode) !== Shell.ActionMode.NORMAL
    ) {
      this.stop();
      return;
    }

    const now = GLib.get_monotonic_time();
    hold.heldMs = advanceHeld(hold.heldMs, (now - hold.tickedAt) / 1000);
    hold.tickedAt = now;
    if (!hold.tick(hold.heldMs)) this.stop();
  }
}
