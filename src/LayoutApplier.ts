import GLib from "gi://GLib";
import { animateCascade, animateGrowThenCommit, animateResize } from "./Animations.js";
import type { FloatingState } from "./FloatingState.js";
import { Logger } from "./Logger.js";
import type { Settings } from "./Settings.js";
import type { MetaWindow, WindowFrame, WorkAreaRect } from "./types.js";

const UNMAXIMIZE_SETTLE_MS = 200;

export interface ApplyOptions {
  skipAnimation?: boolean;
}

interface PendingResize {
  sourceId: number;
  allowFloating: boolean;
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
  // leaving two timeouts racing to move the window. `allowFloating` rides
  // along because the timer's fire-time floating re-check must not drop a
  // placement that was *deliberately* aimed at a floating window.
  private readonly pendingResizes = new Map<MetaWindow, PendingResize>();
  // Windows whose *next* placement should animate as a combined slide+scale
  // rather than the usual one-or-the-other, consumed one placement at a time.
  // Per-window rather than per-relayout so that float and un-float, which move
  // and resize one window at once, leave their neighbours' ordinary cascades
  // alone (see Coordinator.toggleFloat).
  private readonly growNext = new Set<MetaWindow>();
  // Generation counter per window for in-flight grow animations, so the
  // geometry commit at the end of one is dropped if a newer placement for the
  // same window has started since.
  private readonly growTokens = new Map<MetaWindow, number>();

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
      this.place(frame, animationsOn, false);
    }
  }

  // Places a single *floating* window. Floating windows are invisible to
  // apply() by design (nothing in the layout owns their geometry), so this is
  // the one way geometry is written for them: the Coordinator calls it when a
  // window is floated, to centre and size it.
  //
  // Deliberately shares apply()'s per-frame body rather than calling
  // move_resize_frame directly: a window can be maximized at the moment it is
  // floated, and only that path knows to unmaximize first and defer the resize
  // past the client's in-flight configure (PR-33).
  placeFloating(frame: WindowFrame): void {
    const animationsOn = this.settings?.animationsEnabled !== false;
    this.place(frame, animationsOn, true);
  }

  // The per-frame body of apply(). `allowFloating` opts out of the two floating
  // guards — the caller has already decided this floating window should move.
  private place(frame: WindowFrame, animationsOn: boolean, allowFloating: boolean): void {
    const grow = this.growNext.delete(frame.window);
    const animate = animationsOn;
    if (this.isMaximized(frame.window)) {
      frame.window.unmaximize?.();
      // Mark placed even though the resize itself is deferred: once this
      // window's frame does land, it should animate like any other move,
      // not be treated as a fresh first placement. A window that spawns
      // maximized *is* a first placement though — let the native open
      // animation handle it, same as the non-maximized branch below.
      const isFirstPlacement = !this.placedWindows.has(frame.window);
      this.placedWindows.add(frame.window);
      this.deferResize(frame, animate && !isFirstPlacement, allowFloating);
      return;
    }

    // A deferred resize is still pending, so we are inside the settle window
    // of an unmaximize issued by an earlier apply() — the flags flip
    // synchronously, so this branch is reached while the client's configure
    // is very much still in flight, and a move_resize_frame here is silently
    // dropped (PR-33). Re-arm the deferred resize against this newer target
    // instead: that still discards the stale frame, which is all the
    // cancel-on-non-maximized-apply was introduced to do, but keeps a resize
    // scheduled. Cancelling outright left nothing to place the window, so it
    // stayed wherever the unmaximize had restored it.
    if (this.pendingResizes.has(frame.window)) {
      const isFirstPlacement = !this.placedWindows.has(frame.window);
      this.placedWindows.add(frame.window);
      this.deferResize(frame, animate && !isFirstPlacement, allowFloating);
      return;
    }

    const current = this.readFrame(frame.window);
    if (this.isEqual(current, frame)) {
      // Even if the frame is unchanged, mark the window as placed so that
      // if it later moves we use the cascade animation (not the skip path).
      this.placedWindows.add(frame.window);
      return;
    }

    const isFirstPlacement = !this.placedWindows.has(frame.window);
    this.placedWindows.add(frame.window);

    const newX = Math.trunc(frame.x);
    const newY = Math.trunc(frame.y);
    const newW = Math.max(1, Math.trunc(frame.width));
    const newH = Math.max(1, Math.trunc(frame.height));

    const target = { x: newX, y: newY, width: newW, height: newH };
    const actor = frame.window.get_compositor_private?.();
    if (grow && animate && !isFirstPlacement && actor) {
      // Animate from the geometry the window actually has, then apply the real
      // frame on the last tick. Every other path here resizes first and
      // animates after, which cannot represent a large simultaneous move and
      // resize — see animateGrowThenCommit.
      const token = (this.growTokens.get(frame.window) ?? 0) + 1;
      this.growTokens.set(frame.window, token);
      const started = animateGrowThenCommit(actor, current, target, () => {
        // A newer placement for this window superseded us mid-animation; it
        // owns the geometry now.
        if (this.growTokens.get(frame.window) !== token) return;
        this.growTokens.delete(frame.window);
        if (!allowFloating && this.floating?.isFloating(frame.window)) return;
        if (this.isManaged && !this.isManaged(frame.window)) return;
        frame.window.move_resize_frame(false, newX, newY, newW, newH);
      });
      if (started) return;
      this.growTokens.delete(frame.window);
    }

    frame.window.move_resize_frame(false, newX, newY, newW, newH);

    if (animate && !isFirstPlacement) {
      this.animateTo(frame.window, current, newX, newY, newW, newH);
    }
  }

  // Dispatches the right animation for a frame change that has *already* been
  // applied via move_resize_frame: slide from the old position if the window
  // moved, otherwise scale from the old size. `current` must be the frame the
  // window occupied immediately before the move_resize_frame call.
  private animateTo(
    window: MetaWindow,
    current: WorkAreaRect,
    x: number,
    y: number,
    width: number,
    height: number,
  ): void {
    const actor = window.get_compositor_private?.();
    if (!actor) return;

    const dx = current.x - x;
    const dy = current.y - y;
    if (dx !== 0 || dy !== 0) {
      // Position changed: slide from old position.
      animateCascade(actor, current.x, current.y, x, y);
    } else {
      // Size changed but position is the same: scale from old size.
      animateResize(actor, current.width, current.height, width, height);
    }
  }

  // Makes this window's next placement animate as a combined slide+scale.
  // Used for transitions the cascade alone cannot represent — see
  // Coordinator.toggleFloat.
  growNextPlacement(window: MetaWindow): void {
    this.growNext.add(window);
  }

  // Call when a window is removed so it is treated as a fresh placement if
  // it ever re-appears (e.g. after a workspace change).
  forgetWindow(window: MetaWindow): void {
    this.placedWindows.delete(window);
    this.growNext.delete(window);
    // Invalidates any in-flight grow animation's pending commit.
    this.growTokens.delete(window);
    this.cancelPendingResize(window);
  }

  // Call on extension disable so no deferred resize fires after teardown.
  destroy(): void {
    for (const pending of this.pendingResizes.values()) {
      GLib.source_remove(pending.sourceId);
    }
    this.pendingResizes.clear();
    this.placedWindows.clear();
    this.growNext.clear();
    this.growTokens.clear();
  }

  private deferResize(frame: WindowFrame, animate: boolean, allowFloating: boolean): void {
    const x = Math.trunc(frame.x);
    const y = Math.trunc(frame.y);
    const w = Math.max(1, Math.trunc(frame.width));
    const h = Math.max(1, Math.trunc(frame.height));
    const window = frame.window;

    this.log.debug(
      "deferred resize for %s -> %dx%d+%d+%d (%s)",
      window.get_title?.() ?? "unknown",
      w, h, x, y,
      this.pendingResizes.has(window) ? "re-armed, still settling" : "was maximized",
    );

    // A newer apply() targeting the same window supersedes any resize it is
    // already waiting on — cancel that one so only the latest target lands.
    this.cancelPendingResize(window);

    // Wait for the client to acknowledge and commit the unmaximize before
    // resizing — move_resize_frame is silently dropped if sent while the
    // client still has a pending maximize configure in flight.
    //
    // Deliberately not lock-gated (see Coordinator's LockGuard suppression):
    // unlike scheduleUnmaximize, this timer doesn't decide *whether* to act on
    // the lock screen, only *when* to apply a target already computed before
    // the settle began. The frame is a plain move_resize_frame to a
    // pre-computed target, not a state-mutating decision like unmaximize() --
    // so firing mid-lock is harmless: the geometry lands correctly and is
    // invisible until unlock either way.
    const sourceId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, UNMAXIMIZE_SETTLE_MS, () => {
      this.pendingResizes.delete(window);
      // The window may have been closed, released to floating, or dropped
      // from tracking during the settle window — re-check before touching it.
      if (!allowFloating && this.floating?.isFloating(window)) {
        return GLib.SOURCE_REMOVE;
      }
      if (this.isManaged && !this.isManaged(window)) {
        return GLib.SOURCE_REMOVE;
      }
      const current = this.readFrame(window);
      if (this.isEqual(current, { x, y, width: w, height: h })) {
        // Already home: a window we tiled and the user then maximized has the
        // tile as its *pre-maximize* geometry, so unmaximize() restores it
        // right back to this frame on its own. Touching it here is worse than
        // useless — Mutter's native unmaximize animation is still in flight at
        // this point (GNOME's window size-change animation outlasts our 200ms
        // settle), and animateTo's remove_all_transitions would cut it short,
        // turning a smooth un-maximize into a snap. Leave the actor alone and
        // let that animation finish.
        this.log.debug(
          "deferred resize skipped for %s (already at tile; native unmaximize animation owns it)",
          window.get_title?.() ?? "unknown",
        );
        return GLib.SOURCE_REMOVE;
      }

      // The tile genuinely moved while the window was maximized (the layout
      // changed under it), so the restore landed somewhere stale. Here our own
      // animation is the only one that runs — Mutter animated to the old frame.
      window.move_resize_frame(false, x, y, w, h);
      if (animate) {
        this.animateTo(window, current, x, y, w, h);
      }
      return GLib.SOURCE_REMOVE;
    });
    this.pendingResizes.set(window, { sourceId, allowFloating });
  }

  private cancelPendingResize(window: MetaWindow): void {
    const existing = this.pendingResizes.get(window);
    if (existing !== undefined) {
      GLib.source_remove(existing.sourceId);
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

  private isEqual(current: WorkAreaRect, next: WorkAreaRect): boolean {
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
