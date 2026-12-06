import GLib from "gi://GLib";
import { animateCascade } from "./Animations.js";
import type { FloatingState } from "./FloatingState.js";
import { Logger } from "./Logger.js";
import type { Settings } from "./Settings.js";
import type { MetaWindow, WindowFrame, WorkAreaRect } from "./types.js";
import { UnmaximizeTrace } from "./UnmaximizeTrace.js";
import { WindowTransitions } from "./WindowTransition.js";

const UNMAXIMIZE_SETTLE_MS = 200;

// Minimum size change, in pixels on either axis, worth animating with a
// snapshot transition rather than a plain slide.
const TRANSITION_MIN_DELTA_PX = 8;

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
  // Owns every in-flight size-change animation. Placements that only move a
  // window never reach it.
  private readonly transitions = new WindowTransitions();
  // Debug-only timeline of every un-maximize, ours and the Coordinator's.
  readonly unmaximizeTrace = new UnmaximizeTrace();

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
    const animate = animationsOn;
    if (this.isMaximized(frame.window)) {
      // Any transition in flight is superseded by this placement, and its
      // actor is mid-counter-scale: cancel it or the window animates out of
      // its tile under a stale clone. Same below on every path that writes
      // geometry without starting a new transition. (The isEqual short-circuit
      // is deliberately not one of them — it writes nothing, and a transition
      // running there is animating toward this very frame.)
      this.transitions.cancel(frame.window);
      this.unmaximizeTrace.begin(frame.window, allowFloating ? "float" : "apply");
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
      this.transitions.cancel(frame.window);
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
    const applyGeometry = (): void =>
      frame.window.move_resize_frame(false, newX, newY, newW, newH);

    // What the window will actually end up at. A client that has declared a
    // minimum size will refuse anything smaller, so asking for it produces no
    // size change at all — and treating that as a resize means waiting for a
    // commit that never comes, then crossfading a window that never changed.
    // Deciding on the clamped rect instead turns those into what they really
    // are: plain moves, which the cascade animates without a snapshot.
    //
    // The real move_resize_frame keeps the unclamped rect; Mutter applies the
    // same limit itself, and the layout should keep asking for the tile it
    // computed rather than quietly recording a different one.
    //
    // get_min_size reports the *client's* minimum while everything here works
    // in frame coordinates, so for a server-side-decorated X11 window this
    // under-estimates the achievable frame by the decoration insets. Bounded by
    // the decoration size, mostly absorbed by TRANSITION_MIN_DELTA_PX, and nil
    // under CSD/Wayland; erring low only costs an occasional extra snapshot.
    const reachable = this.clampToMinSize(frame.window, target);

    // A size change of any size needs the two-layer transition: the actor
    // cannot be animated across one on its own without showing the wrong
    // pixels at the wrong size for part of the flight (see WindowTransition).
    // A pure move has no such problem — the pixels stay valid — so it keeps
    // the cheaper cascade, which is also what spares the common relayout a
    // snapshot per window.
    //
    // A window the shell is still fading in gets neither animation, exactly
    // like a first placement: it *is* still arriving. The transition would
    // restore a mid-fade opacity for good (PR-51), and the cascade's
    // remove_all_transitions would cut the fade-in short. Checked here, before
    // either, so a transition already running for this window (which holds the
    // actor at 0 itself) is not mistaken for the shell's.
    const mapping =
      animate && !isFirstPlacement && this.transitions.isMapping(frame.window);
    if (mapping) {
      // The only evidence the guard fired: start()'s own skip line is never
      // reached from here, since this check runs first.
      this.log.debug(
        "placing %s without animation: shell map animation in flight",
        frame.window.get_title?.() ?? "unknown",
      );
    }
    const animatable = animate && !isFirstPlacement && !mapping;
    if (
      animatable &&
      this.isSizeChange(current, reachable) &&
      this.transitions.start(frame.window, current, reachable, applyGeometry)
    ) {
      return;
    }

    this.transitions.cancel(frame.window);
    applyGeometry();

    if (animatable) {
      this.animateTo(frame.window, current, newX, newY, newW, newH);
    }
  }

  // `target` with its width and height raised to whatever minimum the client
  // has declared, so callers reason about the geometry the window can actually
  // take. Returns the target unchanged when Mutter has no minimum on record.
  private clampToMinSize(window: MetaWindow, target: WorkAreaRect): WorkAreaRect {
    const limits = window.get_min_size?.();
    if (!limits || limits[0] !== true) return target;
    const [, minWidth, minHeight] = limits;
    return {
      x: target.x,
      y: target.y,
      width: Math.max(target.width, minWidth > 0 ? minWidth : 0),
      height: Math.max(target.height, minHeight > 0 ? minHeight : 0),
    };
  }

  // Whether the size change is worth a snapshot. isEqual already discards
  // anything within 1px, but every relayout reaches here, and a few pixels of
  // gap rounding should not buy a GPU snapshot for every window on the monitor.
  private isSizeChange(current: WorkAreaRect, next: { width: number; height: number }): boolean {
    return (
      Math.abs(current.width - next.width) > TRANSITION_MIN_DELTA_PX ||
      Math.abs(current.height - next.height) > TRANSITION_MIN_DELTA_PX
    );
  }

  // Slides the actor from its old position for a change that has *already*
  // been applied via move_resize_frame. `current` must be the frame the window
  // occupied immediately before that call. Only for moves: a size change goes
  // through WindowTransitions instead.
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

    animateCascade(actor, current.x, current.y, x, y);
  }

  // Call when a window is removed so it is treated as a fresh placement if
  // it ever re-appears (e.g. after a workspace change).
  forgetWindow(window: MetaWindow): void {
    this.placedWindows.delete(window);
    this.transitions.cancel(window);
    this.cancelPendingResize(window);
    this.unmaximizeTrace.forget(window);
  }

  // Call on extension disable so no deferred resize fires after teardown.
  destroy(): void {
    for (const pending of this.pendingResizes.values()) {
      GLib.source_remove(pending.sourceId);
    }
    this.pendingResizes.clear();
    this.placedWindows.clear();
    this.transitions.destroy();
    this.unmaximizeTrace.destroy();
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
      this.unmaximizeTrace.note(window, "settle timer fired");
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
      this.unmaximizeTrace.note(window, `deferred move_resize_frame -> ${w}x${h}+${x}+${y}`);
      // Same map-animation guard as place(): the cascade would cut a fade-in
      // short.
      if (animate && this.transitions.isMapping(window)) {
        this.log.debug(
          "deferred resize for %s lands without animation: shell map animation in flight",
          window.get_title?.() ?? "unknown",
        );
      } else if (animate) {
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

  // Always returns a plain object, never the Mtk.Rectangle Mutter hands back.
  // That rectangle's x/y/width/height are GObject property getters on the
  // prototype, so anything that copies it structurally — `{ ...rect }`, and
  // every helper that does so downstream — silently produces an empty object.
  // Copying here keeps that trap at the boundary instead of at each caller.
  private readFrame(window: MetaWindow): WorkAreaRect {
    const rect = window.get_frame_rect?.() ?? window.get_frame?.();
    if (!rect) return { x: 0, y: 0, width: 0, height: 0 };
    return { x: rect.x, y: rect.y, width: rect.width, height: rect.height };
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
