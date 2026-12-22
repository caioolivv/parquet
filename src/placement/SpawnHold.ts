// SPDX-License-Identifier: GPL-3.0-or-later

import Clutter from "gi://Clutter";
import GLib from "gi://GLib";
import Meta from "gi://Meta";

import { Logger } from "../model/Logger.js";
import { work } from "../model/Stats.js";
import type { MetaWindow, MetaWindowActor } from "../model/types.js";
import { finishAnimation, meteringAnimations } from "./Animations.js";

// Owns the temporary hiding of newly mapped window surfaces, so clients
// can redraw at their tiles before their contents are revealed.

// The longest a new window is kept hidden waiting for its client to redraw at
// its tile, however often it is given a new tile meanwhile. Clears the slowest
// first redraw measured (see docs/mutter.md, "First frame and spawn").
const HOLD_CAP_MS = 400;

// The fade that shows a held window once released.
const REVEAL_MS = 100;

export interface SpawnHoldHooks {
  // Whether the window is at the tile it was last given, or as close as its
  // client's minimum and maximum sizes let it get.
  atTarget(window: MetaWindow): boolean;
}

interface Hold {
  container: Clutter.Actor;
  fade: boolean;
  // GLib monotonic time the hold began, in microseconds.
  startedUs: number;
  sizeChangedId: number;
  unmanagedId: number;
  capId: number;
}

// Hides a new window whose first buffer is not the size of its tile, until its
// client has redrawn there (see docs/mutter.md, "First frame and spawn"). It
// hides the actor's surface container, not the actor, so the shell's map
// animation plays on. It ends at the tile, at the cap, when the window goes or
// on disable, always restoring the container's opacity. Wayland only: an X11
// window is resized at once.
export class SpawnHold {
  private readonly log = new Logger("SpawnHold");
  private readonly holds = new Map<MetaWindow, Hold>();

  constructor(private readonly hooks: SpawnHoldHooks) {}

  // Called at a window's first placement, before its geometry is applied,
  // when its frame is not the size it is being given. `fade` is whether the
  // reveal animates (whether animations are on).
  // Returns whether the window is held (an X11 window never is).
  hold(window: MetaWindow, fade: boolean): boolean {
    if (this.holds.has(window)) return true;
    if (window.get_client_type() !== Meta.WindowClientType.WAYLAND) return false;
    const actor = window.get_compositor_private() as MetaWindowActor | null;
    const container = actor?.get_first_child() ?? null;
    if (!container) return false;

    const frame = window.get_frame_rect();
    const heldSize = `${frame.width}x${frame.height}`;
    container.remove_transition("opacity");
    container.opacity = 0;
    const hold: Hold = {
      container,
      fade,
      startedUs: GLib.get_monotonic_time(),
      sizeChangedId: 0,
      unmanagedId: 0,
      capId: 0,
    };
    work.spawnHolds += 1;
    this.holds.set(window, hold);

    // At its latest tile, not merely redrawn: a client given a new tile
    // while held can first commit the one it is leaving.
    hold.sizeChangedId = window.connect("size-changed", () => {
      if (this.hooks.atTarget(window)) this.release(window, "at its tile");
    });
    hold.unmanagedId = window.connect("unmanaged", () => this.release(window, "gone", false));
    this.armCap(window, hold);
    this.log.debug(
      "holding %s hidden until it redraws at its tile (its first buffer is %s)",
      window.get_title() ?? "unknown",
      heldSize,
    );
    return true;
  }

  // Fades a window in that is already at its tile, as a hold's release
  // does: a focus-mode window shown again at its tile.
  fadeIn(window: MetaWindow): void {
    if (this.holds.has(window)) return;
    const actor = window.get_compositor_private() as MetaWindowActor | null;
    const container = actor?.get_first_child() ?? null;
    if (!container) return;
    container.remove_transition("opacity");
    container.opacity = 0;
    container.ease({
      opacity: 255,
      duration: REVEAL_MS,
      mode: Clutter.AnimationMode.EASE_OUT_QUAD,
      onStopped: () => {
        container.opacity = 255;
      },
    });
  }

  // Cap timeouts armed.
  pendingSources(): number {
    let armed = 0;
    for (const hold of this.holds.values()) if (hold.capId !== 0) armed += 1;
    return armed;
  }

  forget(window: MetaWindow): void {
    this.release(window, "forgotten", false);
  }

  destroy(): void {
    for (const window of [...this.holds.keys()]) this.release(window, "disabled", false);
  }

  private armCap(window: MetaWindow, hold: Hold): void {
    hold.capId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, HOLD_CAP_MS, () => {
      hold.capId = 0;
      this.release(window, "cap");
      return GLib.SOURCE_REMOVE;
    });
  }

  private release(window: MetaWindow, why: string, fade = true): void {
    const hold = this.holds.get(window);
    if (!hold) return;
    this.holds.delete(window);
    for (const id of [hold.sizeChangedId, hold.unmanagedId]) {
      if (id === 0) continue;
      try {
        window.disconnect(id);
      } catch {
        // The window may already be gone.
      }
    }
    if (hold.capId !== 0) GLib.source_remove(hold.capId);
    try {
      if (fade && hold.fade) {
        hold.container.ease({
          opacity: 255,
          duration: REVEAL_MS,
          mode: Clutter.AnimationMode.EASE_OUT_QUAD,
          onStopped: () => {
            hold.container.opacity = 255;
          },
        });
      } else {
        hold.container.remove_transition("opacity");
        hold.container.opacity = 255;
      }
    } catch {
      // The actor may already be destroyed.
    }
    this.log.debug("released %s (%s)", window.get_title() ?? "unknown", why);
    if (meteringAnimations()) {
      const waitMs = Math.round((GLib.get_monotonic_time() - hold.startedUs) / 100) / 10;
      finishAnimation(window, { kind: "hold", waitMs, trigger: why, snapshotUs: null }, null);
    }
  }
}
