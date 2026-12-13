// SPDX-License-Identifier: GPL-3.0-or-later

import GLib from "gi://GLib";
import { Logger } from "./Logger.js";
import type { MetaWindow, MetaWindowActor } from "./types.js";

// Upper bound on the wait: the client's commit (10-25ms measured, 200ms at
// the settle cap) plus the shell's 250ms size-change ease, with margin. A raise
// must never be lost to an animation that never ends.
const RAISE_CAP_MS = 600;

type ShellActor = MetaWindowActor & {
  // Set by the shell's windowManager.js while its size-change effect owns the
  // actor (`_prepareAnimationInfo` until `_sizeChangeWindowDone`). Private
  // shell state: read only to learn whether that effect is running.
  __animationInfo?: unknown;
};

interface Pending {
  target: MetaWindow;
  unmaximizing: MetaWindow;
  actor: ShellActor;
  completedId: number;
  sizeChangedId: number;
  idleId: number;
  capId: number;
}

// Raises a newly focused window only once the maximized window it displaced
// has finished its un-maximize animation (PR-37, completed in PR-43).
//
// Directional focus away from a kept-maximized window un-maximizes it on an
// idle (Coordinator.scheduleUnmaximize), and the shell then plays its stretch
// from full screen down to the tile. Raising the target synchronously put it
// on top before that stretch began, so the stretch played underneath it.
// Raising it when the stretch ends lets the user watch the maximized window
// shrink away and reveal the target. Focus itself is not deferred: keyboard
// input goes to the target at once, only the restack waits.
//
// The end of the stretch has no signal of its own. It is read off the actor:
// whoever animates it (our own transition on the policy path, the shell's
// size-change effect otherwise) eases its scale and translation, and
// `transitions-completed` fires when those eases stop. If nothing is
// animating at all (animations off, or the overview open), the client's
// commit is the end: there is nothing to wait for past it.
export class DeferredRaise {
  private readonly log = new Logger("DeferredRaise");
  private pending: Pending | null = null;

  // `stillWanted` is re-checked when the raise finally fires: focus may have
  // moved on, or the window closed, while it waited.
  schedule(
    target: MetaWindow,
    unmaximizing: MetaWindow,
    stillWanted: (target: MetaWindow) => boolean,
    // Whether one of our own transitions is animating the window, which on
    // the policy path replaces the shell's effect (see
    // LayoutApplier.unmaximizeForRetile).
    ownAnimation: (window: MetaWindow) => boolean,
  ): void {
    this.cancel();

    const actor = unmaximizing.get_compositor_private?.() as ShellActor | null | undefined;
    if (!actor) {
      target.raise?.();
      return;
    }

    const pending: Pending = {
      target,
      unmaximizing,
      actor,
      completedId: 0,
      sizeChangedId: 0,
      idleId: 0,
      capId: 0,
    };
    const fire = (reason: string): void => {
      if (this.pending !== pending) return;
      this.cancel();
      if (!stillWanted(target)) return;
      this.log.debug(
        "raising %s after %s un-maximized (%s)",
        target.get_title?.() ?? "unknown",
        unmaximizing.get_title?.() ?? "unknown",
        reason,
      );
      target.raise?.();
    };

    const animating = (): boolean =>
      actor.__animationInfo !== undefined || ownAnimation(unmaximizing);
    pending.completedId = actor.connect("transitions-completed", () => {
      if (!animating()) fire("animation ended");
    });
    // Checked on an idle after the commit, by which point the shell has
    // either started its ease (its own `size-changed` handler runs right
    // after the window's) or is not going to.
    pending.sizeChangedId = unmaximizing.connect("size-changed", () => {
      if (this.pending !== pending || pending.idleId !== 0) return;
      pending.idleId = GLib.idle_add(GLib.PRIORITY_DEFAULT, () => {
        pending.idleId = 0;
        if (!animating()) fire("no animation");
        return GLib.SOURCE_REMOVE;
      });
    });
    pending.capId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, RAISE_CAP_MS, () => {
      pending.capId = 0;
      fire("cap");
      return GLib.SOURCE_REMOVE;
    });
    this.pending = pending;
  }

  // GLib sources armed (PR-67).
  pendingSources(): number {
    if (!this.pending) return 0;
    return (this.pending.idleId !== 0 ? 1 : 0) + (this.pending.capId !== 0 ? 1 : 0);
  }

  // Drops the pending raise if it involves `window`, which is going away.
  forget(window: MetaWindow): void {
    if (this.pending && (this.pending.target === window || this.pending.unmaximizing === window)) {
      this.cancel();
    }
  }

  // The single teardown: firing, supersession, a window going away and
  // disable all come through here.
  cancel(): void {
    const pending = this.pending;
    if (!pending) return;
    this.pending = null;
    if (pending.completedId !== 0 && pending.actor.is_destroyed?.() !== true) {
      pending.actor.disconnect(pending.completedId);
    }
    if (pending.sizeChangedId !== 0) {
      try {
        pending.unmaximizing.disconnect(pending.sizeChangedId);
      } catch {
        // The window was finalized under us; nothing left to disconnect.
      }
    }
    if (pending.idleId !== 0) GLib.source_remove(pending.idleId);
    if (pending.capId !== 0) GLib.source_remove(pending.capId);
  }
}
