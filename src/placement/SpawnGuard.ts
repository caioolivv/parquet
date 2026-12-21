// SPDX-License-Identifier: GPL-3.0-or-later

import GLib from "gi://GLib";
import { Logger } from "../model/Logger.js";
import type { MetaWindow, WorkAreaRect } from "../model/types.js";
import { matchesTarget, readFrame } from "./FrameFit.js";

// How long after a window's first placement a resize it makes on its own is
// treated as the client overriding its tile. Firefox re-applies its saved
// window size about 30ms after committing the tile, 120-200ms after
// window-created on a laptop on battery; this leaves room for slower clients
// without second-guessing the window for the rest of its life.
const SPAWN_GUARD_MS = 1500;

// How many times the spawn guard re-applies a window's tile before giving up,
// so a client that keeps fighting the tile cannot start a loop.
const SPAWN_GUARD_MAX_REAPPLIES = 2;

// How many superseded targets a spawn guard remembers (see Guard.issued).
// A window rarely gets more than one or two placements inside the guard's
// lifetime; this only bounds the list.
const SPAWN_GUARD_MAX_ISSUED = 4;

// How long a spawn guard waits before looking again at a window it could not
// judge yet: one that something else owned (a settle, a transition, a drag),
// or one showing a target we have already replaced. Long enough for a 250ms
// transition to make progress, short enough to land well inside the guard.
const SPAWN_GUARD_RECHECK_MS = 150;

// A window that has just been placed for the first time, watched for the
// client resizing it away from its tile.
interface Guard {
  window: MetaWindow;
  reapplies: number;
  // Targets we gave the window while the guard was armed and have since
  // replaced. A client can commit one of these after we have already sent a
  // newer one (seen with Firefox: retargeted twice 17ms apart, it committed
  // the older rect), and that commit is ours arriving late, not the client
  // overriding its tile. Each entry excuses one such commit, then is dropped.
  issued: WorkAreaRect[];
  sizeChangedId: number;
  positionChangedId: number;
  timeoutId: number;
  idleId: number;
  // A deferred re-check (see scheduleRecheck), or 0.
  recheckId: number;
}

export interface SpawnGuardHooks {
  // The frame the window was last asked to take.
  lastTarget: (window: MetaWindow) => WorkAreaRect | undefined;
  // Whether the layout still places the window: managed, laid out, and
  // neither maximized nor floating.
  isTiled: (window: MetaWindow) => boolean;
  // Whether something else owns the window's geometry for now: a settle, a
  // transition, or the user's grab.
  isBusy: (window: MetaWindow) => boolean;
  // Asks for a relayout, which re-applies the tile: the layout model stays
  // the one authority on where the window goes.
  requestRelayout: () => void;
}

// Watches each window for SPAWN_GUARD_MS after its first placement, and
// re-applies its tile if the client resizes it away on its own.
//
// A client can restore its own saved window size *after* acknowledging the
// tile: in a real session Firefox committed its 1712x1032 tile, then about
// 30ms later resized itself to 1694x1032 (or 1694x1048, ignoring the gaps),
// the size it had saved, and nothing ever moved it back. Nothing else would:
// a relayout only happens when the layout changes.
//
// Only a window that has drifted from the target we last gave it counts, so
// our own later relayouts (a second window splitting the tile) are not
// mistaken for the client's. A window being animated, settled, dragged,
// floated or maximized is left alone: each of those owns its geometry. The
// re-apply goes through a relayout, which moves the window like any other,
// and is capped at SPAWN_GUARD_MAX_REAPPLIES.
export class SpawnGuards {
  private readonly log = new Logger("SpawnGuard");
  // At most one per window, from its first placement until SPAWN_GUARD_MS.
  private readonly guards = new Map<MetaWindow, Guard>();

  constructor(private readonly hooks: SpawnGuardHooks) {}

  arm(window: MetaWindow): void {
    if (this.guards.has(window)) return;
    const guard: Guard = {
      window,
      reapplies: 0,
      issued: [],
      sizeChangedId: 0,
      positionChangedId: 0,
      timeoutId: 0,
      idleId: 0,
      recheckId: 0,
    };
    // Checked on an idle, outside the signal emission, and after any
    // relayout the same change has already queued.
    const onChange = (): void => {
      if (this.guards.get(window) !== guard || guard.idleId !== 0) return;
      guard.idleId = GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
        guard.idleId = 0;
        this.check(guard);
        return GLib.SOURCE_REMOVE;
      });
    };
    guard.sizeChangedId = window.connect("size-changed", onChange);
    guard.positionChangedId = window.connect("position-changed", onChange);
    guard.timeoutId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, SPAWN_GUARD_MS, () => {
      guard.timeoutId = 0;
      this.forget(window);
      return GLib.SOURCE_REMOVE;
    });
    this.guards.set(window, guard);
  }

  // The window was given a new target, replacing `previous`: a late commit
  // of `previous` is ours, not the client's.
  superseded(window: MetaWindow, previous: WorkAreaRect): void {
    const guard = this.guards.get(window);
    if (!guard) return;
    guard.issued.push(previous);
    if (guard.issued.length > SPAWN_GUARD_MAX_ISSUED) guard.issued.shift();
  }

  pendingSources(): number {
    let armed = 0;
    for (const g of this.guards.values()) {
      armed += (g.timeoutId !== 0 ? 1 : 0) + (g.idleId !== 0 ? 1 : 0) + (g.recheckId !== 0 ? 1 : 0);
    }
    return armed;
  }

  forget(window: MetaWindow): void {
    const guard = this.guards.get(window);
    if (!guard) return;
    this.guards.delete(window);
    // Only our own handlers: settles and transitions listen to the same
    // signals on the same window.
    for (const id of [guard.sizeChangedId, guard.positionChangedId]) {
      if (id === 0) continue;
      try {
        window.disconnect(id);
      } catch {
        // The window was finalized under us; nothing left to disconnect.
      }
    }
    if (guard.timeoutId !== 0) GLib.source_remove(guard.timeoutId);
    if (guard.idleId !== 0) GLib.source_remove(guard.idleId);
    if (guard.recheckId !== 0) GLib.source_remove(guard.recheckId);
  }

  destroy(): void {
    for (const window of [...this.guards.keys()]) this.forget(window);
  }

  private check(guard: Guard): void {
    const { window } = guard;
    if (this.guards.get(window) !== guard) return;
    const target = this.hooks.lastTarget(window);
    if (!target) return;
    // No longer a tiled window: its geometry is not ours to defend. A
    // maximized window is re-tiled through a settle when it un-maximizes.
    if (!this.hooks.isTiled(window)) {
      this.forget(window);
      return;
    }
    // Something of ours, or the user, owns the geometry for now. An override
    // that lands meanwhile, and is not itself the commit that ends the
    // owner's work, would otherwise never be looked at again: nothing
    // re-checks once the owner is done.
    if (this.hooks.isBusy(window)) {
      this.scheduleRecheck(guard);
      return;
    }

    const current = readFrame(window);
    if (matchesTarget(window, current, target, true)) return;

    // One of our own earlier targets, committed after we sent a newer one.
    // Mutter has the newer configure out; the client's commit of it will
    // bring the next check. Not counted, so late commits of our own cannot
    // spend the re-applies a real override needs. The entry is dropped, so
    // if the window is still sitting there at the re-check, it counts.
    const late = guard.issued.findIndex((rect) => matchesTarget(window, current, rect, true));
    if (late >= 0) {
      guard.issued.splice(late, 1);
      this.log.debug(
        "spawn guard for %s: committed an earlier target %dx%d+%d+%d late; waiting for %dx%d+%d+%d",
        window.get_title() ?? "unknown",
        current.width, current.height, current.x, current.y,
        target.width, target.height, target.x, target.y,
      );
      this.scheduleRecheck(guard);
      return;
    }

    const title = window.get_title() ?? "unknown";
    if (guard.reapplies >= SPAWN_GUARD_MAX_REAPPLIES) {
      this.log.debug(
        "spawn guard for %s: client keeps overriding its tile (%dx%d+%d+%d, tile %dx%d+%d+%d); giving up",
        title, current.width, current.height, current.x, current.y,
        target.width, target.height, target.x, target.y,
      );
      this.forget(window);
      return;
    }
    guard.reapplies++;
    this.log.debug(
      // Requested, not done: the relayout can still be deferred (session
      // locked, or a relayout already applying), so this marks the request.
      "spawn guard for %s: client resized itself to %dx%d+%d+%d, requesting a relayout to re-apply tile %dx%d+%d+%d (%d/%d)",
      title, current.width, current.height, current.x, current.y,
      target.width, target.height, target.x, target.y,
      guard.reapplies, SPAWN_GUARD_MAX_REAPPLIES,
    );
    this.hooks.requestRelayout();
  }

  // Looks at the window again after SPAWN_GUARD_RECHECK_MS, unless a check is
  // already pending. Bounded by the guard's own lifetime: forget removes it.
  private scheduleRecheck(guard: Guard): void {
    if (guard.recheckId !== 0) return;
    guard.recheckId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, SPAWN_GUARD_RECHECK_MS, () => {
      guard.recheckId = 0;
      this.check(guard);
      return GLib.SOURCE_REMOVE;
    });
  }
}
