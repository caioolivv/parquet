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
  // Frames handed to a placement.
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
