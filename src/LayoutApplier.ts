import GLib from "gi://GLib";
import { animateCascade, animateResize } from "./Animations.js";
import type { FloatingState } from "./FloatingState.js";
import { Logger } from "./Logger.js";
import type { Settings } from "./Settings.js";
import type { MetaWindow, WindowFrame, WorkAreaRect } from "./types.js";

const UNMAXIMIZE_SETTLE_MS = 200;

export interface ApplyOptions {
  skipAnimation?: boolean;
}

export class LayoutApplier {
  private readonly log = new Logger("LayoutApplier");
  private readonly floating: FloatingState | undefined;
  private readonly settings: Settings | undefined;
  private readonly isManaged: ((window: MetaWindow) => boolean) | undefined;
  // Tracks windows that have already been placed at least once so we can
  // skip the cascade animation for brand-new windows (let the native open
  // animation handle them instead).
  private readonly placedWindows = new Set<MetaWindow>();
  // One in-flight deferred (post-unmaximize) resize per window, so a second
  // apply() targeting the same window cancels and replaces it rather than
  // leaving two timeouts racing to move the window.
  private readonly pendingResizes = new Map<MetaWindow, number>();

  constructor(
    floating?: FloatingState,
    settings?: Settings,
    isManaged?: (window: MetaWindow) => boolean,
  ) {
    this.floating = floating;
    this.settings = settings;
    this.isManaged = isManaged;
  }

  apply(frames: WindowFrame[], options?: ApplyOptions): void {
    this.log.debug("apply: %d frames", frames.length);
    const skipAnimation = options?.skipAnimation ?? false;
    const animationsOn = !skipAnimation && this.settings?.animationsEnabled !== false;

    for (const frame of frames) {
      if (this.floating?.isFloating(frame.window)) {
        continue;
      }
      if (this.isMaximized(frame.window)) {
        frame.window.unmaximize?.();
        // Mark placed even though the resize itself is deferred: once this
        // window's frame does land, it should animate like any other move,
        // not be treated as a fresh first placement.
        this.placedWindows.add(frame.window);
        this.deferResize(frame);
        continue;
      }

      // This apply() is taking a non-maximized path for the window — any
      // post-unmaximize resize still pending from an earlier apply() targets
      // a now-stale frame and must not be allowed to land after this one.
      this.cancelPendingResize(frame.window);

      const current = this.readFrame(frame.window);
      if (this.isEqual(current, frame)) {
        // Even if the frame is unchanged, mark the window as placed so that
        // if it later moves we use the cascade animation (not the skip path).
        this.placedWindows.add(frame.window);
        continue;
      }

      const isFirstPlacement = !this.placedWindows.has(frame.window);
      this.placedWindows.add(frame.window);

      const newX = Math.trunc(frame.x);
      const newY = Math.trunc(frame.y);
      const newW = Math.max(1, Math.trunc(frame.width));
      const newH = Math.max(1, Math.trunc(frame.height));

      frame.window.move_resize_frame(false, newX, newY, newW, newH);

      if (animationsOn && !isFirstPlacement) {
        const actor = frame.window.get_compositor_private?.();
        if (actor) {
          const dx = current.x - newX;
          const dy = current.y - newY;
          if (dx !== 0 || dy !== 0) {
            // Position changed: slide from old position.
            animateCascade(actor, current.x, current.y, newX, newY);
          } else {
            // Size changed but position is the same: scale from old size.
            animateResize(actor, current.width, current.height, newW, newH);
          }
        }
      }
    }
  }

  // Call when a window is removed so it is treated as a fresh placement if
  // it ever re-appears (e.g. after a workspace change).
  forgetWindow(window: MetaWindow): void {
    this.placedWindows.delete(window);
    this.cancelPendingResize(window);
  }

  // Call on extension disable so no deferred resize fires after teardown.
  destroy(): void {
    for (const sourceId of this.pendingResizes.values()) {
      GLib.source_remove(sourceId);
    }
    this.pendingResizes.clear();
    this.placedWindows.clear();
  }

  private deferResize(frame: WindowFrame): void {
    this.log.debug("deferred resize for %s (was maximized)", frame.window.get_title?.() ?? "unknown");
    const x = Math.trunc(frame.x);
    const y = Math.trunc(frame.y);
    const w = Math.max(1, Math.trunc(frame.width));
    const h = Math.max(1, Math.trunc(frame.height));
    const window = frame.window;

    // A newer apply() targeting the same window supersedes any resize it is
    // already waiting on — cancel that one so only the latest target lands.
    this.cancelPendingResize(window);

    // Wait for the client to acknowledge and commit the unmaximize before
    // resizing — move_resize_frame is silently dropped if sent while the
    // client still has a pending maximize configure in flight.
    const sourceId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, UNMAXIMIZE_SETTLE_MS, () => {
      this.pendingResizes.delete(window);
      // The window may have been closed, released to floating, or dropped
      // from tracking during the settle window — re-check before touching it.
      if (this.floating?.isFloating(window)) {
        return GLib.SOURCE_REMOVE;
      }
      if (this.isManaged && !this.isManaged(window)) {
        return GLib.SOURCE_REMOVE;
      }
      window.move_resize_frame(false, x, y, w, h);
      return GLib.SOURCE_REMOVE;
    });
    this.pendingResizes.set(window, sourceId);
  }

  private cancelPendingResize(window: MetaWindow): void {
    const existing = this.pendingResizes.get(window);
    if (existing !== undefined) {
      GLib.source_remove(existing);
      this.pendingResizes.delete(window);
    }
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

  private isEqual(current: WorkAreaRect, next: WindowFrame): boolean {
    // Allow ±1px tolerance: Mutter's get_frame_rect occasionally reports a
    // value 1px off from what we set via move_resize_frame (client min/max
    // size clamping, decoration insets, gap-rounding asymmetry). Without this
    // slack, every relayout triggers an animation on every window with a
    // ~1px ratio — visible as a subtle whole-grid pulse on open/close events.
    return (
      Math.abs(current.x - Math.trunc(next.x)) <= 1 &&
      Math.abs(current.y - Math.trunc(next.y)) <= 1 &&
      Math.abs(current.width - Math.trunc(next.width)) <= 1 &&
      Math.abs(current.height - Math.trunc(next.height)) <= 1
    );
  }
}
