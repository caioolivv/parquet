// SPDX-License-Identifier: GPL-3.0-or-later

import GLib from "gi://GLib";
import { work } from "./Stats.js";
import { getLogLevel, Logger } from "./Logger.js";
import type { MetaWindow, MetaWindowActor } from "./types.js";

// How long a trace keeps listening after window-created. A self-sizing client
// (Firefox restoring its saved window size) can apply its own size well after
// first-frame, so this is generous; it only ever runs at debug level.
const TRACE_WINDOW_MS = 10000;

interface ShellWM {
  connect(signal: string, cb: (...args: unknown[]) => void): number;
  disconnect(id: number): void;
}

type TracedActor = MetaWindowActor & { width?: number; height?: number };

interface Trace {
  window: MetaWindow;
  startUs: number;
  windowIds: number[];
  actor: TracedActor | null;
  actorIds: number[];
  timeoutId: number;
}

// Debug-only timeline of a new window's geometry, from window-created until
// TRACE_WINDOW_MS later: the shell's map effect, the actor's first frame, our
// own placement, and every commit the client makes. Each line carries the
// milliseconds since window-created, the frame and buffer rects, the actor's
// size (which follows the committed buffer) and the client's minimum size, so
// the log shows whether a window landed on its tile and whether something
// moved it away afterwards (PR-50).
//
// Inert unless the log level is debug. Every trace tears itself down after
// TRACE_WINDOW_MS, and destroy() tears down any still running.
export class SpawnTrace {
  private readonly log = new Logger("SpawnTrace");
  private readonly traces = new Map<MetaWindow, Trace>();
  private displayId = 0;
  private mapId = 0;

  start(): void {
    if (getLogLevel() !== "debug" || this.displayId !== 0) return;
    this.displayId = global.display.connect(
      "window-created",
      (_display: unknown, window: unknown) => this.begin(window as MetaWindow),
    );
    // One handler for every window, rather than one per trace.
    const wm = (global as unknown as { window_manager?: ShellWM }).window_manager;
    if (wm) {
      this.mapId = wm.connect("map", (_wm: unknown, actor: unknown) => {
        const window = (actor as { meta_window?: MetaWindow } | null)?.meta_window;
        if (window) this.note(window, "shellwm map");
      });
    }
  }

  // Whether this window has a trace running, for a caller whose event takes
  // building: only ever true at the debug level.
  isTracing(window: MetaWindow): boolean {
    return this.traces.has(window);
  }

  // Marks an event on the window's trace, if it has one.
  note(window: MetaWindow, event: string): void {
    const trace = this.traces.get(window);
    if (!trace) return;
    const ms = (GLib.get_monotonic_time() - trace.startUs) / 1000;
    const frame = window.get_frame_rect?.();
    const buffer = (window as { get_buffer_rect?(): { x: number; y: number; width: number; height: number } })
      .get_buffer_rect?.();
    const min = window.get_min_size?.();
    const actor = window.get_compositor_private?.() as TracedActor | null;
    const fmt = (r: { x: number; y: number; width: number; height: number } | undefined | null): string =>
      r ? `${r.width}x${r.height}+${r.x}+${r.y}` : "none";
    this.log.debug(
      '"%s" +%sms %s frame=%s buffer=%s actor=%s min=%s max=%s/%s',
      window.get_title?.() ?? "(null)",
      ms.toFixed(1),
      event,
      fmt(frame),
      fmt(buffer),
      actor ? `${Math.round(actor.width ?? 0)}x${Math.round(actor.height ?? 0)}@${actor.opacity}` : "none",
      min && min[0] ? `${min[1]}x${min[2]}` : "none",
      String(Boolean(window.maximized_horizontally)),
      String(Boolean(window.maximized_vertically)),
    );
  }

  // Stops the trace for a window that is going away.
  forget(window: MetaWindow): void {
    const trace = this.traces.get(window);
    if (trace) this.end(trace);
  }

  destroy(): void {
    for (const trace of [...this.traces.values()]) this.end(trace);
    if (this.displayId !== 0) {
      global.display.disconnect(this.displayId);
      this.displayId = 0;
    }
    if (this.mapId !== 0) {
      (global as unknown as { window_manager?: ShellWM }).window_manager?.disconnect(this.mapId);
      this.mapId = 0;
    }
  }

  private begin(window: MetaWindow): void {
    if (this.traces.has(window)) return;
    const trace: Trace = {
      window,
      startUs: GLib.get_monotonic_time(),
      windowIds: [],
      actor: (window.get_compositor_private?.() as TracedActor | null) ?? null,
      actorIds: [],
      timeoutId: 0,
    };
    work.spawnTraces += 1;
    this.traces.set(window, trace);

    for (const signal of [
      "size-changed",
      "position-changed",
      "notify::maximized-horizontally",
      "notify::maximized-vertically",
    ]) {
      trace.windowIds.push(window.connect(signal, () => this.note(window, signal)));
    }
    trace.windowIds.push(window.connect("unmanaged", () => {
      this.note(window, "unmanaged");
      this.end(trace);
    }));
    if (trace.actor) {
      for (const signal of ["first-frame", "notify::width", "notify::height"]) {
        trace.actorIds.push(trace.actor.connect(signal, () => this.note(window, `actor ${signal}`)));
      }
      // A window closed early can have its actor destroyed, and its wrapper
      // disposed, before "unmanaged" reaches end(): touching it there (even
      // is_destroyed()) logs a GJS critical. Its handlers die with it, so
      // forget it here instead.
      trace.actorIds.push(trace.actor.connect("destroy", () => {
        trace.actor = null;
        trace.actorIds = [];
      }));
    }

    trace.timeoutId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, TRACE_WINDOW_MS, () => {
      trace.timeoutId = 0;
      this.note(window, "trace end");
      this.end(trace);
      return GLib.SOURCE_REMOVE;
    });
    this.note(window, "window-created");
  }

  // Traces still running (PR-67).
  get count(): number {
    return this.traces.size;
  }

  private end(trace: Trace): void {
    if (this.traces.get(trace.window) !== trace) return;
    this.traces.delete(trace.window);
    if (trace.timeoutId) GLib.source_remove(trace.timeoutId);
    for (const id of trace.windowIds) {
      try {
        trace.window.disconnect(id);
      } catch {
        // The window was finalized under us; nothing left to disconnect.
      }
    }
    if (trace.actor) {
      for (const id of trace.actorIds) trace.actor.disconnect(id);
    }
  }
}
