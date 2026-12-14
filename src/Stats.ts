// SPDX-License-Identifier: GPL-3.0-or-later

// How much work the extension has done (PR-67), counted where it is done and
// read by the scenario tests through debugWork(). Plain additions, kept at
// every log level: a path that existed only for measuring would have a cost
// of its own to measure. Never reset: readers compare two reads. Free of gi://
// imports.
export const work = {
  // Relayout passes that reached the applier, and the time spent in them.
  relayouts: 0,
  relayoutUs: 0,
  // Frames handed to a placement. Since PR-68 that includes the workspaces
  // not shown, so it does not compare with PR-67's figures.
  placements: 0,
  // Window snapshots painted (crossfades, ghosts, thumbnail stills).
  snapshots: 0,
  snapshotUs: 0,
  // Animations started: two-layer crossfades and translation-only cascades.
  transitions: 0,
  cascades: 0,
  spawnHolds: 0,
  spawnTraces: 0,
  // Frames on which the drag tick ran.
  dragTicks: 0,
};

export type Work = typeof work;

// What debugWork() returns: the counters, the GLib sources and timelines the
// extension has armed right now, and apart from those the debug-only traces
// still running, which only exist at the debug log level.
export type WorkReport = { work: Work; pending: number; traces: number };

// One finished animation (PR-68), so each can be judged on its own.
export type AnimationRecord = {
  seq: number;
  kind: "crossfade" | "cascade" | "hold";
  window: string;
  monitor: number;
  // Crossfade: from the request for the new geometry until the crossfade
  // started. Hold: how long the window stayed hidden.
  waitMs: number | null;
  // What ended the wait: the crossfade's commit trigger, or why the hold was
  // released.
  trigger: string | null;
  snapshotUs: number | null;
  // Null for a hold, which has no ease of its own to count.
  frames: FrameSummary | null;
};

export type FrameSummary = {
  // From the ease being set up to its first frame.
  firstFrameMs: number | null;
  frames: number;
  // The longest time between two of its frames.
  longestGapMs: number;
  // From the ease being set up to it stopping, finished or not.
  ranMs: number;
};

// Times the frames of one ease. Fed by the caller, in microseconds, so it
// needs no clock of its own.
export class FrameMeter {
  private first: number | null = null;
  private last: number | null = null;
  private count = 0;
  private longest = 0;

  constructor(private readonly startUs: number) {}

  tick(nowUs: number): void {
    if (this.first === null) this.first = nowUs;
    else if (this.last !== null) this.longest = Math.max(this.longest, nowUs - this.last);
    this.last = nowUs;
    this.count += 1;
  }

  summary(endUs: number): FrameSummary {
    const ms = (us: number): number => Math.round(us / 100) / 10;
    return {
      firstFrameMs: this.first === null ? null : ms(this.first - this.startUs),
      frames: this.count,
      longestGapMs: ms(this.longest),
      ranMs: ms(endUs - this.startUs),
    };
  }
}

const ANIMATION_RECORDS_KEPT = 500;

// The last finished animations. `metering` is turned on by a test reading
// them at a log level below debug; otherwise only debug meters, since it
// costs a callback per frame.
export const animationLog = {
  metering: false,
  seq: 0,
  records: [] as AnimationRecord[],
};

export function recordAnimation(record: Omit<AnimationRecord, "seq">): AnimationRecord {
  animationLog.seq += 1;
  const full = { seq: animationLog.seq, ...record };
  animationLog.records.push(full);
  if (animationLog.records.length > ANIMATION_RECORDS_KEPT) animationLog.records.shift();
  return full;
}

export function animationsSince(seq: number): AnimationRecord[] {
  return animationLog.records.filter((r) => r.seq > seq);
}
