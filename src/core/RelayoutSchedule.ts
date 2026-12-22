// SPDX-License-Identifier: GPL-3.0-or-later

import GLib from "gi://GLib";
import Meta from "gi://Meta";

import { Logger } from "../model/Logger.js";
import type { MetaWindow } from "../model/types.js";
import type { MotionKind } from "../placement/Animations.js";

// Owns the timing of relayouts, merging requests so a burst of events
// reaches placement as one pass and a request within a pass can wait.

// More relayouts than this within RATE_WINDOW_US is a feedback loop, not user
// activity: a spawn burst or a hot-plug merge stays well under it.
const RATE_LIMIT = 20;
const RATE_WINDOW_US = 1_000_000;

// How the windows of a relayout move; "either" for a request that only
// re-applies the layout, which takes the motion of the others.
type Motion = MotionKind | "either";

export interface RelayoutScheduleHooks {
  // Computes every screen's frames and applies them.
  relayout(motion: MotionKind): void;
  isLocked(): boolean;
  // A drag-resize relayouts once per displayed frame for as long as the
  // pointer moves, which is no loop.
  isResizing(): boolean;
}

// When the layout is applied. Requests are gathered into one relayout per
// idle, with the motion of all of them. A window that opened at its tile or a
// close that focuses a hidden window gets one before the next paint.
// None runs while the screen is locked: the work waits for unlock.
// None runs inside another: a request made while one applies is retried
// once it ends.
export class RelayoutSchedule {
  private readonly log = new Logger("RelayoutSchedule");
  private readonly hooks: RelayoutScheduleHooks;
  private active = false;
  private idleId: number | null = null;
  // A relayout due before the next paint, or 0.
  private laterId = 0;
  // The motion of the pending relayout: quick only when every request it
  // gathers is a window opening or closing.
  private pendingMotion: Motion | null = null;
  // Windows at their first frame whose opening relayout has not run yet: what
  // makes room for them moves as they open, quickly.
  private readonly opening = new Set<MetaWindow>();
  private applying = false;
  // The motion of the requests made while applying, or null when there were
  // none: they are retried as one, instead of being dropped.
  private missedMotion: Motion | null = null;
  // Monotonic timestamps of the relayouts in the last second, for the storm
  // warning; rateWarned keeps it to one line per burst.
  private relayoutTimes: number[] = [];
  private rateWarned = false;
  // Whether layout work was held back by the lock (see takeDeferred).
  private deferred = false;

  constructor(hooks: RelayoutScheduleHooks) {
    this.hooks = hooks;
  }

  start(): void {
    this.active = true;
  }

  destroy(): void {
    this.active = false;
    if (this.idleId !== null) {
      GLib.source_remove(this.idleId);
      this.idleId = null;
    }
    this.cancelBeforePaint();
    this.opening.clear();
    this.pendingMotion = null;
    this.missedMotion = null;
    this.deferred = false;
  }

  // Asks for a relayout on the next idle, or right now with `immediate`: a
  // new window is then placed before the redraw that would show it at its own
  // size, and the pending idle is dropped.
  request(options?: { immediate?: boolean; motion?: Motion }): void {
    const motion = options?.motion ?? "deliberate";
    if (!this.active) return;
    if (this.hooks.isLocked()) {
      this.deferred = true;
      return;
    }

    if (options?.immediate) {
      const gathered = gatherMotion(this.pendingMotion, motion);
      this.pendingMotion = null;
      if (this.idleId !== null) {
        GLib.source_remove(this.idleId);
        this.idleId = null;
      }
      this.run(gathered === "either" ? "deliberate" : gathered);
      return;
    }

    this.pendingMotion = gatherMotion(this.pendingMotion, motion);
    if (this.idleId !== null) return;
    this.idleId = GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
      this.idleId = null;
      const gathered =
        this.pendingMotion === null || this.pendingMotion === "either" ? "deliberate" : this.pendingMotion;
      this.pendingMotion = null;
      this.run(gathered);
      return GLib.SOURCE_REMOVE;
    });
  }

  // A relayout needed before the next paint. Any other that runs first does
  // its work, and takes its motion in through pendingMotion.
  beforeNextPaint(): void {
    if (!this.active) return;
    this.pendingMotion = gatherMotion(this.pendingMotion, "quick");
    if (this.laterId !== 0) return;
    this.laterId = global.compositor.get_laters().add(Meta.LaterType.BEFORE_REDRAW, () => {
      this.laterId = 0;
      this.request({ immediate: true, motion: "quick" });
      return false;
    });
  }

  // A window at its first frame, which the coming relayout makes room for.
  noteOpening(window: MetaWindow): void {
    this.opening.add(window);
  }

  isOpening(window: MetaWindow): boolean {
    return this.opening.has(window);
  }

  // Called by the relayout once it has read which windows are opening: they
  // are placed by it, and the relayout before the next paint is not needed.
  openingPlaced(): void {
    this.cancelBeforePaint();
    this.opening.clear();
  }

  forget(window: MetaWindow): void {
    this.opening.delete(window);
  }

  // Runs `apply`: a relayout requested meanwhile is retried after the one
  // running, instead of starting inside it.
  whileApplying(apply: () => void): void {
    this.applying = true;
    try {
      apply();
    } finally {
      this.applying = false;
    }
  }

  // Marks layout work the lock held back, for takeDeferred at unlock.
  deferUntilUnlock(): void {
    this.deferred = true;
  }

  // Whether layout work waited for the unlock, which then does it once.
  takeDeferred(): boolean {
    const deferred = this.deferred;
    this.deferred = false;
    return deferred;
  }

  pendingSources(): number {
    return (this.idleId !== null ? 1 : 0) + (this.laterId !== 0 ? 1 : 0);
  }

  // Every relayout comes through here, including an idle armed just before
  // the lock, so this is where the lock holds them back.
  private run(motion: MotionKind): void {
    if (!this.active) return;
    if (this.hooks.isLocked()) {
      this.deferred = true;
      return;
    }
    if (this.applying) {
      this.log.debug("relayout re-entered while applying - deferred");
      this.missedMotion = gatherMotion(this.missedMotion, motion);
      return;
    }
    if (!this.hooks.isResizing()) this.noteRate();
    this.hooks.relayout(motion);

    if (this.missedMotion !== null) {
      const missed = this.missedMotion;
      this.missedMotion = null;
      // On the idle, never immediate, or a burst of missed relayouts could
      // recurse straight back into the guard above. A missed immediate
      // request (a window placed mid-apply) can then show one frame at its
      // own size before this pass tiles it.
      this.request({ motion: missed });
    }
  }

  private cancelBeforePaint(): void {
    if (this.laterId === 0) return;
    global.compositor.get_laters().remove(this.laterId);
    this.laterId = 0;
  }

  // Warns once per burst when relayouts run faster than anything but a drag
  // could cause them: the signature of a feedback loop between placement and
  // onMoved.
  private noteRate(): void {
    const now = GLib.get_monotonic_time();
    const windowStart = now - RATE_WINDOW_US;
    this.relayoutTimes = this.relayoutTimes.filter((t) => t > windowStart);
    this.relayoutTimes.push(now);
    if (this.relayoutTimes.length > RATE_LIMIT) {
      if (!this.rateWarned) {
        this.rateWarned = true;
        this.log.warn(
          "relayout storm: %d relayouts in the last second (feedback loop?)",
          this.relayoutTimes.length,
        );
      }
    } else {
      this.rateWarned = false;
    }
  }
}

// The motion of a relayout pass that gathers `pending` and `next`:
// deliberate wins over quick, and "either" over nothing.
function gatherMotion(pending: Motion | null, next: Motion): Motion {
  if (pending === "deliberate" || next === "deliberate") return "deliberate";
  if (pending === "quick" || next === "quick") return "quick";
  return "either";
}
