import GLib from "gi://GLib";
import Meta from "gi://Meta";
import type { FloatingState } from "./FloatingState.js";
import { Logger } from "./Logger.js";
import type { MetaWindow, WindowFrame, WorkAreaRect } from "./types.js";

const UNMAXIMIZE_SETTLE_MS = 200;

export class LayoutApplier {
  private readonly log = new Logger("LayoutApplier");
  private readonly floating: FloatingState | undefined;

  constructor(floating?: FloatingState) {
    this.floating = floating;
  }

  apply(frames: WindowFrame[]): void {
    this.log.debug("apply: %d frames", frames.length);
    for (const frame of frames) {
      if (this.floating?.isFloating(frame.window)) {
        continue;
      }
      if (this.isMaximized(frame.window)) {
        frame.window.unmaximize?.(Meta.MaximizeFlags?.BOTH ?? 3);
        this.deferResize(frame);
        continue;
      }

      const current = this.readFrame(frame.window);
      if (this.isEqual(current, frame)) {
        continue;
      }

      frame.window.move_resize_frame(
        false,
        Math.trunc(frame.x),
        Math.trunc(frame.y),
        Math.max(1, Math.trunc(frame.width)),
        Math.max(1, Math.trunc(frame.height)),
      );
    }
  }

  private deferResize(frame: WindowFrame): void {
    this.log.debug("deferred resize for %s (was maximized)", frame.window.get_title?.() ?? "unknown");
    const x = Math.trunc(frame.x);
    const y = Math.trunc(frame.y);
    const w = Math.max(1, Math.trunc(frame.width));
    const h = Math.max(1, Math.trunc(frame.height));
    const window = frame.window;

    // Wait for the client to acknowledge and commit the unmaximize before
    // resizing — move_resize_frame is silently dropped if sent while the
    // client still has a pending maximize configure in flight.
    GLib.timeout_add(GLib.PRIORITY_DEFAULT, UNMAXIMIZE_SETTLE_MS, () => {
      window.move_resize_frame(false, x, y, w, h);
      return GLib.SOURCE_REMOVE;
    });
  }

  private isMaximized(window: MetaWindow): boolean {
    return Boolean(window.maximized_horizontally || window.maximized_vertically);
  }

  private readFrame(window: MetaWindow): WorkAreaRect {
    if (typeof window.get_frame_rect === "function") {
      return window.get_frame_rect();
    }

    if (typeof window.get_frame === "function") {
      return window.get_frame();
    }

    return { x: 0, y: 0, width: 0, height: 0 };
  }

  private isEqual(current: WorkAreaRect, next: WorkAreaRect): boolean {
    return (
      current.x === Math.trunc(next.x) &&
      current.y === Math.trunc(next.y) &&
      current.width === Math.trunc(next.width) &&
      current.height === Math.trunc(next.height)
    );
  }
}
