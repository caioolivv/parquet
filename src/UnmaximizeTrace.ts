// SPDX-License-Identifier: GPL-3.0-or-later

import GLib from "gi://GLib";
import { getLogLevel, Logger } from "./Logger.js";
import type { MetaWindow, MetaWindowActor } from "./types.js";

// How long a trace keeps listening after the unmaximize() it follows. Long
// enough to see the shell's 250ms size-change ease end and our 200ms settle
// cap fire, short enough that traces do not pile up.
const TRACE_WINDOW_MS = 700;

interface ShellWM {
  connect(signal: string, cb: (...args: unknown[]) => void): number;
  disconnect(id: number): void;
}

interface Trace {
  window: MetaWindow;
  label: string;
  startUs: number;
  windowIds: number[];
  wmIds: number[];
  actor: MetaWindowActor | null;
  actorIds: number[];
  timeoutId: number;
}

// Debug-only timeline of one un-maximize, from the call to whatever the client
// and the shell do in answer: the synchronous maximize-flag flips, each commit
// (`size-changed`, `position-changed`), and the shell's own size-change effect
// (ShellWM `size-change` when it snapshots and freezes the actor,
// `size-changed` when it starts easing). Each line carries the milliseconds
// since unmaximize() and the frame at that moment, so the log answers when a
// resize can land without guessing (PR-43).
//
// Inert unless the log level is debug. Every trace tears itself down after
// TRACE_WINDOW_MS, and destroy() tears down any still running.
export class UnmaximizeTrace {
  private readonly log = new Logger("UnmaximizeTrace");
  private readonly traces = new Set<Trace>();

  // Call immediately *before* unmaximize(), so a commit emitted from inside
  // the call (an X11 client) is not missed.
  begin(window: MetaWindow, label: string): void {
    if (getLogLevel() !== "debug") return;

    const trace: Trace = {
      window,
      label,
      startUs: GLib.get_monotonic_time(),
      windowIds: [],
      wmIds: [],
      actor: window.get_compositor_private?.() ?? null,
      actorIds: [],
      timeoutId: 0,
    };
    const title = window.get_title?.() ?? "unknown";
    const mark = (event: string): void => {
      const ms = (GLib.get_monotonic_time() - trace.startUs) / 1000;
      const rect = window.get_frame_rect?.();
      const actor = window.get_compositor_private?.() as
        | (MetaWindowActor & { __animationInfo?: unknown })
        | null;
      this.log.debug(
        "%s [%s] +%sms %s frame=%s maxH=%s maxV=%s shellAnim=%s",
        title,
        label,
        ms.toFixed(1),
        event,
        rect ? `${rect.width}x${rect.height}+${rect.x}+${rect.y}` : "none",
        String(Boolean(window.maximized_horizontally)),
        String(Boolean(window.maximized_vertically)),
        actor ? String(actor.__animationInfo !== undefined) : "no-actor",
      );
    };

    for (const signal of [
      "notify::maximized-horizontally",
      "notify::maximized-vertically",
      "size-changed",
      "position-changed",
    ]) {
      trace.windowIds.push(window.connect(signal, () => mark(signal)));
    }

    // When the shell's size-change ease (or any other) stops on the actor:
    // the end of the stretch, which ShellWM has no signal for.
    if (trace.actor) {
      trace.actorIds.push(
        trace.actor.connect("transitions-completed", () => mark("actor transitions-completed")),
      );
    }

    const wm = (global as unknown as { window_manager?: ShellWM }).window_manager;
    if (wm) {
      const ownActor = (actor: unknown): boolean =>
        actor === window.get_compositor_private?.();
      trace.wmIds.push(
        wm.connect("size-change", (_wm: unknown, actor: unknown, which: unknown) => {
          if (ownActor(actor)) mark(`shellwm size-change (which=${String(which)})`);
        }),
      );
      trace.wmIds.push(
        wm.connect("size-changed", (_wm: unknown, actor: unknown) => {
          if (ownActor(actor)) mark("shellwm size-changed");
        }),
      );
      // A window un-maximized at its first placement is still being mapped:
      // whether the shell's map effect comes before or after the un-maximize
      // decides whether its size-change effect can be skipped safely.
      trace.wmIds.push(
        wm.connect("map", (_wm: unknown, actor: unknown) => {
          if (ownActor(actor)) mark("shellwm map");
        }),
      );
    }

    trace.timeoutId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, TRACE_WINDOW_MS, () => {
      trace.timeoutId = 0;
      mark("trace end");
      this.end(trace);
      return GLib.SOURCE_REMOVE;
    });
    this.traces.add(trace);
    mark("unmaximize()");
  }

  // Marks an arbitrary event (the settle cap firing, a move being issued) on
  // every trace still running for this window.
  note(window: MetaWindow, event: string): void {
    for (const trace of this.traces) {
      if (trace.window !== window) continue;
      const ms = (GLib.get_monotonic_time() - trace.startUs) / 1000;
      const rect = window.get_frame_rect?.();
      this.log.debug(
        "%s [%s] +%sms %s frame=%s",
        window.get_title?.() ?? "unknown",
        trace.label,
        ms.toFixed(1),
        event,
        rect ? `${rect.width}x${rect.height}+${rect.x}+${rect.y}` : "none",
      );
    }
  }

  // Stops every trace for a window that is going away.
  forget(window: MetaWindow): void {
    for (const trace of [...this.traces]) {
      if (trace.window === window) this.end(trace);
    }
  }

  destroy(): void {
    for (const trace of [...this.traces]) this.end(trace);
  }

  // Traces still running (PR-67).
  get count(): number {
    return this.traces.size;
  }

  private end(trace: Trace): void {
    if (!this.traces.delete(trace)) return;
    if (trace.timeoutId) GLib.source_remove(trace.timeoutId);
    for (const id of trace.windowIds) {
      try {
        trace.window.disconnect(id);
      } catch {
        // The window was finalized under us; nothing left to disconnect.
      }
    }
    if (trace.actor && trace.actor.is_destroyed?.() !== true) {
      for (const id of trace.actorIds) trace.actor.disconnect(id);
    }
    const wm = (global as unknown as { window_manager?: ShellWM }).window_manager;
    for (const id of trace.wmIds) wm?.disconnect(id);
  }
}
