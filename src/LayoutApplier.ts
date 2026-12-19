// SPDX-License-Identifier: GPL-3.0-or-later

import GLib from "gi://GLib";
import Meta from "gi://Meta";
import Mtk from "gi://Mtk";
import * as Main from "resource:///org/gnome/shell/ui/main.js";
import { animateCascade, animationsEnabled, type MotionKind, withMotion } from "./Animations.js";
import type { FloatingState } from "./FloatingState.js";
import { Logger } from "./Logger.js";
import type { Settings } from "./Settings.js";
import type { MetaWindow, WindowFrame, WorkAreaRect } from "./types.js";
import { SpawnHold } from "./SpawnHold.js";
import { SpawnTrace } from "./SpawnTrace.js";
import { decideUnmaximizeTakeover, type SizeChangeKind } from "./UnmaximizeTakeover.js";
import { work } from "./Stats.js";
import { UnmaximizeTrace } from "./UnmaximizeTrace.js";
import { WindowTransitions } from "./WindowTransition.js";

// The longest we wait for a client to commit an un-maximize before moving the
// window anyway. A move_resize_frame sent while the un-maximize configure is
// still in flight is silently dropped (PR-33), so the move waits for the
// client's commit (`size-changed`), which in practice arrives 10-25ms after
// unmaximize(). This is only the fallback for a client that never signals one.
const UNMAXIMIZE_SETTLE_CAP_MS = 200;

// How long an animateFrom hint stays good: long enough for the relayout it
// was set for (the same turn, or the next idle), short enough that a hint
// stranded by a lock never fires.
const ANIMATE_FROM_TTL_US = 500_000;

// How long a settle's own transition (see unmaximizeAndSettle) waits for the
// window to reach its target: the settle cap, plus room for the second commit.
const SETTLE_TRANSITION_TIMEOUT_MS = UNMAXIMIZE_SETTLE_CAP_MS + 100;

// Minimum size change, in pixels on either axis, worth animating with a
// snapshot transition rather than a plain slide.
const TRANSITION_MIN_DELTA_PX = 8;

// Slack, per axis, when a settle compares a window's size with its target or
// with its client's minimum (see hasLanded): absorbs rounding in the
// client-to-frame conversion and a client that settles a few pixels off.
// Matches WindowTransition's own landing tolerance.
const CLAMPED_LANDED_EPSILON_PX = 8;
// How often the same 1px miss is corrected (see correctPixels).
const MAX_PIXEL_CORRECTIONS = 3;

// How long after a window's first placement a resize it makes on its own is
// treated as the client overriding its tile (PR-50). Firefox re-applies its
// saved window size about 30ms after committing the tile, 120-200ms after
// window-created on a laptop on battery; this leaves room for slower clients
// without second-guessing the window for the rest of its life.
const SPAWN_GUARD_MS = 1500;

// How many times the spawn guard re-applies a window's tile before giving up,
// so a client that keeps fighting the tile cannot start a loop.
const SPAWN_GUARD_MAX_REAPPLIES = 2;

// How many superseded targets a spawn guard remembers (see SpawnGuard.issued).
// A window rarely gets more than one or two placements inside the guard's
// lifetime; this only bounds the list.
const SPAWN_GUARD_MAX_ISSUED = 4;

// How long a spawn guard waits before looking again at a window it could not
// judge yet: one that something else owned (a settle, a transition, a drag),
// or one showing a target we have already replaced. Long enough for a 250ms
// transition to make progress, short enough to land well inside the guard.
const SPAWN_GUARD_RECHECK_MS = 150;

export interface ApplyOptions {
  skipAnimation?: boolean;
  // How the windows move (PR-80); deliberate unless said otherwise.
  motion?: MotionKind;
}

interface ShellWM {
  connect(signal: string, cb: (...args: unknown[]) => void): number;
  disconnect(id: number): void;
}

const shellWM = (): ShellWM | undefined =>
  (global as unknown as { window_manager?: ShellWM }).window_manager;

// What a ShellWM size-change effect is for.
function sizeChangeKind(which: unknown): SizeChangeKind {
  switch (which) {
    case Meta.SizeChange.UNMAXIMIZE: return "unmaximize";
    case Meta.SizeChange.MAXIMIZE: return "maximize";
    case Meta.SizeChange.FULLSCREEN: return "fullscreen";
    default: return "other";
  }
}

// The frame a size-change effect starts from, as ShellWM passes it (an
// Mtk.Rectangle), or null if it is not one.
function rectFrom(value: unknown): WorkAreaRect | null {
  const r = value as Partial<WorkAreaRect> | null;
  if (!r || typeof r.width !== "number" || typeof r.height !== "number" ||
    typeof r.x !== "number" || typeof r.y !== "number" || r.width <= 0 || r.height <= 0) {
    return null;
  }
  return { x: r.x, y: r.y, width: r.width, height: r.height };
}

// An un-maximize whose client has not finished answering yet, and the
// placement waiting on it.
//
// The move is attempted at the client's commit, but the cap stays armed
// regardless, as a check that the move landed. An early attempt must never be
// the only thing standing between a maximized window and its tile: PR-33's
// rule, after early attempts that consumed the fallback left windows stuck at
// their restored size.
interface Settle {
  window: MetaWindow;
  // Where the window should end up, or null while nothing has asked yet (an
  // un-maximize we did not issue, before the relayout it triggers).
  target: WorkAreaRect | null;
  animate: boolean;
  // Lets the landing re-check skip its floating guard for a placement that
  // was *deliberately* aimed at a floating window (placeFloating).
  allowFloating: boolean;
  // The client has committed since unmaximize(), so the configure that would
  // swallow a move is no longer in flight.
  committed: boolean;
  // The move has been sent; from here on the settle only checks it arrived.
  moved: boolean;
  // A WindowTransition owns the animation (see unmaximizeAndSettle).
  viaTransition: boolean;
  // Lands without any animation of ours, whatever the placement asks: the
  // shell's effect was abandoned (see onShellSizeChange) and no transition
  // replaced it. A cascade from the restored frame would translate the
  // window before its move commits, drawing it off its monitor.
  still: boolean;
  // The actor we asked the shell not to animate, until that request is either
  // consumed or withdrawn.
  skippedActor: unknown;
  sizeChangedId: number;
  positionChangedId: number;
  capId: number;
  idleId: number;
}

// A window that has just been placed for the first time, watched for the
// client resizing it away from its tile (see armSpawnGuard).
interface SpawnGuard {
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
  // A deferred re-check (see scheduleSpawnRecheck), or 0.
  recheckId: number;
}

export interface LayoutApplierHooks {
  // Asks for a relayout; the spawn guard's way of re-applying a tile, so the
  // layout model stays the one authority on where the window goes.
  requestRelayout?: () => void;
  // A window under a user grab (drag-move or drag-resize) is the user's to
  // size; the spawn guard must not snap it back.
  isDragging?: (window: MetaWindow) => boolean;
  // Whether the layout places the windows where this one is: not with tiling
  // off (PR-15), where a window stays wherever it is left.
  isLaidOut?: (window: MetaWindow) => boolean;
}

export class LayoutApplier {
  private readonly log = new Logger("LayoutApplier");
  private readonly floating: FloatingState | undefined;
  private readonly settings: Settings | undefined;
  private readonly isManaged: ((window: MetaWindow) => boolean) | undefined;
  private readonly hooks: LayoutApplierHooks;
  // Tracks windows that have already been placed at least once so we can
  // skip the cascade animation for brand-new windows (let the native open
  // animation handle them instead).
  private readonly placedWindows = new Set<MetaWindow>();
  // At most one un-maximize settle per window. A placement that arrives while
  // one is open retargets it instead of starting another.
  private readonly settles = new Map<MetaWindow, Settle>();
  // Owns every in-flight size-change animation. Placements that only move a
  // window never reach it.
  private readonly transitions = new WindowTransitions();
  // Debug-only timeline of every un-maximize, ours and the Coordinator's.
  readonly unmaximizeTrace = new UnmaximizeTrace();
  // Debug-only timeline of every new window's geometry (PR-50).
  readonly spawnTrace = new SpawnTrace();
  // New windows kept hidden until their client redraws at their tile (PR-54).
  private readonly spawnHold = new SpawnHold({
    atTarget: (window): boolean => this.isAtLastTarget(window),
  });
  // Windows that entered the layout at their first frame and have not been
  // placed yet: the only ones the spawn hold may hide (not windows adopted
  // at enable, which are already on screen).
  private readonly arriving = new Set<MetaWindow>();
  // See revealOnNextPlacement.
  private readonly revealOnPlace = new Set<MetaWindow>();
  // The frame each window was last asked to take, by apply() or
  // placeFloating(). Read to tell whether a window that changed size on its
  // own has drifted from its tile.
  private readonly lastTarget = new Map<MetaWindow, WorkAreaRect>();
  // The last 1px miss each window was sent its target for, and how often
  // (see correctPixels).
  private readonly pixelCorrections = new Map<MetaWindow, { miss: string; sent: number }>();
  // Where a window's next animated placement starts, when that is not where
  // the window is drawn: a focus-mode thumbnail being promoted or released
  // (PR-57) is shown at its own frame and must grow out of its thumbnail.
  // One-shot, and only good for ANIMATE_FROM_TTL_US: a hint left behind
  // (the session locked before the relayout) must not animate a window from
  // a thumbnail long gone.
  private readonly animateFromHints = new Map<MetaWindow, { rect: WorkAreaRect; at: number }>();
  // At most one per window, from its first placement until SPAWN_GUARD_MS.
  private readonly spawnGuards = new Map<MetaWindow, SpawnGuard>();
  // Our ShellWM `size-change` handler (see start()), or 0.
  private shellSizeChangeId = 0;

  constructor(
    floating?: FloatingState,
    settings?: Settings,
    isManaged?: (window: MetaWindow) => boolean,
    hooks: LayoutApplierHooks = {},
  ) {
    this.floating = floating;
    this.settings = settings;
    this.isManaged = isManaged;
    this.hooks = hooks;
  }

  apply(frames: WindowFrame[], options?: ApplyOptions): void {
    this.log.debug("apply: %d frames", frames.length);
    const skipAnimation = options?.skipAnimation ?? false;
    const animationsOn = !skipAnimation && animationsEnabled();

    withMotion(options?.motion ?? "deliberate", () => {
      for (const frame of frames) {
        if (this.floating?.isFloating(frame.window)) {
          continue;
        }
        const reveal = this.revealOnPlace.delete(frame.window);
        this.place(frame, animationsOn && !reveal && frame.instant !== true, false);
        if (reveal && animationsOn) this.revealAtTile(frame.window);
      }
    });
  }

  // GLib sources armed by the applier and what it owns (PR-67), the debug
  // traces apart (pendingTraces).
  pendingSources(): number {
    let armed = 0;
    for (const s of this.settles.values()) armed += (s.capId !== 0 ? 1 : 0) + (s.idleId !== 0 ? 1 : 0);
    for (const g of this.spawnGuards.values()) {
      armed += (g.timeoutId !== 0 ? 1 : 0) + (g.idleId !== 0 ? 1 : 0) + (g.recheckId !== 0 ? 1 : 0);
    }
    return armed + this.transitions.pendingSources() + this.spawnHold.pendingSources();
  }

  pendingTraces(): number {
    return this.spawnTrace.count + this.unmaximizeTrace.count;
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
    const animationsOn = animationsEnabled();
    this.place(frame, animationsOn, true);
  }

  // The per-frame body of apply(). `allowFloating` opts out of the two floating
  // guards — the caller has already decided this floating window should move.
  private place(frame: WindowFrame, animationsOn: boolean, allowFloating: boolean): void {
    work.placements += 1;
    const animate = animationsOn;
    const wanted = this.truncRect(frame);
    const previous = this.lastTarget.get(frame.window);
    this.lastTarget.set(frame.window, wanted);
    const arriving = !this.placedWindows.has(frame.window) && this.arriving.delete(frame.window);
    const guard = this.spawnGuards.get(frame.window);
    if (guard && previous && !this.sameRect(previous, wanted)) {
      guard.issued.push(previous);
      if (guard.issued.length > SPAWN_GUARD_MAX_ISSUED) guard.issued.shift();
    }
    // Armed before anything below writes geometry: a pure move emits its
    // position-changed from inside move_resize_frame.
    if (!this.placedWindows.has(frame.window) && !allowFloating && !this.isMaximized(frame.window)) {
      this.armSpawnGuard(frame.window);
    }
    if (this.spawnTrace.isTracing(frame.window)) {
      this.spawnTrace.note(
        frame.window,
        `place -> ${wanted.width}x${wanted.height}+${wanted.x}+${wanted.y}${this.placedWindows.has(frame.window) ? "" : " (first)"}`,
      );
    }
    if (this.isMaximized(frame.window)) {
      // Any transition in flight is superseded by this placement, and its
      // actor is mid-counter-scale: cancel it or the window animates out of
      // its tile under a stale clone. Same below on every path that writes
      // geometry without starting a new transition. (The isEqual branch is
      // deliberately not one of them: a transition still waiting for its
      // commit is handled before it, and one past its commit is animating
      // toward this very frame. It writes only to supersede a request in
      // flight, or to correct a pixel (correctPixels), which may land under a
      // crossfade or cascade still running: a 1px shift, left to ease on.)
      this.transitions.cancel(frame.window);
      // Mark placed even though the resize itself is deferred: once this
      // window's frame does land, it should animate like any other move,
      // not be treated as a fresh first placement. A window that spawns
      // maximized *is* a first placement though — let the native open
      // animation handle it, same as the non-maximized branch below.
      const isFirstPlacement = !this.placedWindows.has(frame.window);
      this.placedWindows.add(frame.window);
      this.unmaximizeAndSettle(
        frame,
        animate && !isFirstPlacement,
        isFirstPlacement,
        allowFloating,
        allowFloating ? "float" : "apply",
      );
      return;
    }

    // An un-maximize is still being answered. The maximize flags flip
    // synchronously on unmaximize(), so this branch is reached while the
    // client's configure can still be in flight, and a move_resize_frame here
    // would be silently dropped (PR-33). Retarget the settle instead: it moves
    // the window once the client has committed. Retargeting does not restart
    // the wait, so a burst of relayouts cannot hold the window back.
    const settle = this.settles.get(frame.window);
    if (settle) {
      const window = frame.window;
      const target = this.truncRect(frame);
      const isFirstPlacement = !this.placedWindows.has(window);
      this.placedWindows.add(window);
      // A transition is waiting for this window to arrive: point it at the
      // newest target. (It may have ended or been cancelled meanwhile, in
      // which case the landing falls back to the plain animation.)
      if (settle.viaTransition && this.transitions.isActive(window)) {
        if (!this.sameRect(settle.target, target)) {
          this.transitions.retarget(window, this.clampToMinSize(window, target));
        }
      } else {
        settle.viaTransition = false;
      }
      const retargeted = !this.sameRect(settle.target, target);
      settle.target = target;
      settle.animate = animate && !isFirstPlacement && !settle.viaTransition && !settle.still;
      settle.allowFloating = allowFloating;

      if (!settle.committed) {
        if (retargeted) {
          this.log.debug(
            "settle for %s retargeted -> %dx%d+%d+%d (client has not committed yet)",
            window.get_title?.() ?? "unknown",
            target.width, target.height, target.x, target.y,
          );
        }
        return;
      }
      // Committed, and already heading for this very frame: the settle is
      // only checking that it arrives.
      if (settle.moved && !retargeted) return;
      // Committed while our transition still covers the window: land under
      // it now, rather than letting the ordinary path below cancel it and
      // start over from the restored frame.
      if (settle.viaTransition) {
        settle.moved = false;
        this.landSettle(settle, "commit");
        return;
      }
      // Committed, so nothing is in flight that would drop a move: the settle
      // has done its job, and this placement takes the ordinary path below.
      this.endSettle(window);
    }

    const current = this.readFrame(frame.window);
    const newX = Math.trunc(frame.x);
    const newY = Math.trunc(frame.y);
    const newW = Math.max(1, Math.trunc(frame.width));
    const newH = Math.max(1, Math.trunc(frame.height));

    const target = { x: newX, y: newY, width: newW, height: newH };
    const applyGeometry = (): void =>
      frame.window.move_resize_frame(false, newX, newY, newW, newH);

    // A cascade is following this window's frame (PR-79): point it at this
    // target, sent even when it is where the frame is, so that it overrides
    // the request in flight. The ease carries on from where the window is
    // drawn. Not for a size change, which needs a snapshot transition.
    if (this.transitions.isFollowingCascade(frame.window)) {
      if (
        animate &&
        !this.isSizeChange(current, this.clampToMinSize(frame.window, target)) &&
        this.transitions.retargetCascade(frame.window, target, applyGeometry)
      ) {
        this.logPlacement(frame.window, current, target, target, "cascade (following its frame)");
        return;
      }
      if (animate) this.transitions.supersede(frame.window);
      else this.transitions.cancel(frame.window);
    }

    // A transition is still waiting for this window's client to commit an
    // earlier target (PR-48). Its snapshot stays where it is and the
    // transition is pointed here instead: anything else would make the
    // window jump, either to a fresh snapshot or (through the cascade) from
    // a hidden actor. Ahead of isEqual on purpose: until the commit,
    // Mutter's frame is still the one the window is leaving, so a target
    // equal to it is a swap straight back, which must still be sent to
    // override the configure in flight.
    if (this.transitions.isPending(frame.window)) {
      const reachable = this.clampToMinSize(frame.window, target);
      if (animate && this.transitions.supersedePending(frame.window, reachable, applyGeometry)) {
        this.logPlacement(frame.window, current, target, reachable, "transition (waiting for its commit)");
        return;
      }
      this.transitions.cancel(frame.window);
      applyGeometry();
      this.logPlacement(frame.window, current, target, reachable, "none (animations off)");
      return;
    }

    if (this.isEqual(current, frame)) {
      // Even if the frame is unchanged, mark the window as placed so that
      // if it later moves we use the cascade animation (not the skip path).
      this.placedWindows.add(frame.window);
      // The frame already matches, but our last request was for somewhere
      // else: Mutter moves a resized window's frame only when the client
      // commits, so that request can still be in flight, and its commit
      // would land the window on the tile it was just asked to leave, for
      // good (a swap and a swap straight back, on a client slower than the
      // transition's commit wait). Send this one anyway, to supersede it.
      // Harmless when there is nothing in flight: the window is already
      // there. No animation: as far as the frame shows, nothing moves.
      if (previous && !this.sameRect(previous, wanted)) {
        applyGeometry();
        this.logPlacement(frame.window, current, target, target, "none (superseding a request in flight)");
      } else {
        // Same target as last time, and the window may still be a pixel off
        // it: Mutter nudges one as a monitor comes back (PR-62).
        this.correctPixels(frame.window, current, target);
      }
      return;
    }

    // A real move: whatever was corrected before is history.
    this.pixelCorrections.delete(frame.window);

    const isFirstPlacement = !this.placedWindows.has(frame.window);
    this.placedWindows.add(frame.window);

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
    // clampToMinSize converts the client's minimum to frame coordinates, so
    // `reachable` is the frame Mutter will actually settle on.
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

    // Where the window is drawn, which is not its frame while an animation of
    // ours is still running: the next one starts from there, or the window
    // jumps back to its frame for a frame first (PR-48). Read before anything
    // below resets the actor. The size counts too: a window caught
    // mid-crossfade is drawn at an in-between size, which only a transition
    // can carry to the target, even when its frame already has that size.
    const hint = this.animateFromHints.get(frame.window);
    this.animateFromHints.delete(frame.window);
    const hinted = hint && GLib.get_monotonic_time() - hint.at <= ANIMATE_FROM_TTL_US ? hint.rect : null;
    const drawn = animatable ? hinted ?? this.transitions.drawnFrame(frame.window) : null;
    const from = drawn ?? current;
    const sizeChange = this.isSizeChange(from, reachable);
    if (
      animatable &&
      sizeChange &&
      this.transitions.start(frame.window, from, reachable, applyGeometry)
    ) {
      this.logPlacement(frame.window, current, target, reachable, drawn ? "transition (from mid-flight)" : "transition");
      return;
    }

    // Animated, a running transition hands over to the cascade and its
    // snapshot fades out under it. Not animated, nothing should fade:
    // cancel it, as before PR-48.
    if (animatable) this.transitions.supersede(frame.window);
    else this.transitions.cancel(frame.window);
    // A first buffer that is not the tile's size stays hidden until the
    // client redraws at the tile (PR-54). Not when the client's maximum size
    // already keeps it at the size it has: no commit would ever end the hold.
    if (arriving && isFirstPlacement && sizeChange &&
      this.isSizeChange(from, this.clampToMaxSize(frame.window, reachable))) {
      this.spawnHold.hold(frame.window, animate);
    }
    applyGeometry();

    if (animatable) {
      const path = sizeChange ? "cascade (transition refused)" : "cascade";
      this.logPlacement(frame.window, current, target, reachable, drawn ? `${path} (from mid-flight)` : path);
      // A window the client has still to answer (a resize of a few pixels,
      // below TRANSITION_MIN_DELTA_PX) is moved by Mutter only at its commit:
      // a translation set now would come on top of the old position, and draw
      // the window a whole tile off its way until then. Its cascade follows
      // the frame instead (PR-79).
      const after = this.readFrame(frame.window);
      const moved = Math.abs(after.x - newX) <= 1 && Math.abs(after.y - newY) <= 1;
      if (moved || !this.followCascade(frame.window, from, target)) this.animateTo(frame.window, from, newX, newY);
    } else {
      this.logPlacement(
        frame.window, current, target, reachable,
        isFirstPlacement ? "none (first placement)" : mapping ? "none (mapping)" : "none (animations off)",
      );
    }
  }

  // Debug-only: one line per placement that writes geometry, with the frame
  // the window had, the one asked for, the one its declared minimum allows,
  // and how the change is animated. A window that keeps appearing here with
  // the same `current` across relayouts never reaches its tile (PR-36).
  private logPlacement(
    window: MetaWindow,
    current: WorkAreaRect,
    target: WorkAreaRect,
    reachable: WorkAreaRect,
    path: string,
  ): void {
    if (!this.log.debugEnabled) return;
    const r = (rect: WorkAreaRect): string => `${rect.width}x${rect.height}+${rect.x}+${rect.y}`;
    this.log.debug(
      "place %s (monitor %d): %s -> %s (reachable %s) via %s",
      window.get_title?.() ?? "unknown",
      window.get_monitor?.() ?? -1,
      r(current), r(target), r(reachable), path,
    );
  }

  // `target` with its width and height raised to whatever minimum the client
  // has declared, so callers reason about the geometry the window can actually
  // take. Returns the target unchanged when Mutter has no minimum on record.
  //
  // get_min_size is in client coordinates, while everything here works in
  // frame ones, so the minimum goes through client_rect_to_frame_rect first.
  // Measured on GNOME Shell 51.2: a GTK client on Wayland reports a 1228x86
  // minimum for a 1200px-wide frame (shadow margins, which the conversion
  // removes), and a server-side-decorated X11 client reports 800x600 for an
  // 800x639 frame (title bar, which it adds). Without the conversion a
  // height-clamped X11 window never matches and its settle runs to the cap.
  private clampToMinSize(window: MetaWindow, target: WorkAreaRect): WorkAreaRect {
    const min = this.minFrameSize(window);
    return {
      x: target.x,
      y: target.y,
      width: Math.max(target.width, min.width),
      height: Math.max(target.height, min.height),
    };
  }

  // The target as far as the client's maximum size lets the window grow
  // towards it. Only the spawn hold reads it: elsewhere Mutter's own clamp is
  // left to show up as a commit (no max-limited client was seen fighting it).
  private clampToMaxSize(window: MetaWindow, target: WorkAreaRect): WorkAreaRect {
    const limits = window.get_max_size?.();
    if (!limits || limits[0] !== true) return target;
    const [, maxWidth, maxHeight] = limits;
    if (maxWidth <= 0 && maxHeight <= 0) return target;
    const max = window.client_rect_to_frame_rect
      ? window.client_rect_to_frame_rect(
        new Mtk.Rectangle({ x: 0, y: 0, width: Math.max(1, maxWidth), height: Math.max(1, maxHeight) }),
      )
      : { width: maxWidth, height: maxHeight };
    return {
      x: target.x,
      y: target.y,
      width: maxWidth > 0 ? Math.min(target.width, max.width) : target.width,
      height: maxHeight > 0 ? Math.min(target.height, max.height) : target.height,
    };
  }

  // The smallest frame the window's client accepts, in frame coordinates, 0 on
  // an axis without a declared minimum. See clampToMinSize for the conversion.
  // Also read by the resize paths, which bound split ratios by it (PR-36).
  minFrameSize(window: MetaWindow): { width: number; height: number } {
    const limits = window.get_min_size?.();
    if (!limits || limits[0] !== true) return { width: 0, height: 0 };
    let [, minWidth, minHeight] = limits;
    if (window.client_rect_to_frame_rect && (minWidth > 0 || minHeight > 0)) {
      // An axis without a minimum (0) stays 0 rather than picking up the
      // decoration size.
      const frame = window.client_rect_to_frame_rect(
        new Mtk.Rectangle({ x: 0, y: 0, width: Math.max(1, minWidth), height: Math.max(1, minHeight) }),
      );
      if (minWidth > 0) minWidth = frame.width;
      if (minHeight > 0) minHeight = frame.height;
    }
    return { width: Math.max(0, minWidth), height: Math.max(0, minHeight) };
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

  // Ends a cascade following the window's frame, if any, with a plain ease
  // to the frame: for a grab, which moves the frame itself (PR-79).
  endFollowingAnimation(window: MetaWindow): void {
    this.transitions.handOverCascade(window);
  }

  // The cascade for a window whose frame has not moved yet (see
  // WindowTransitions.followCascade).
  private followCascade(window: MetaWindow, from: WorkAreaRect, target: WorkAreaRect): boolean {
    if (!this.transitions.followCascade(window, from, target)) return false;
    work.cascades += 1;
    return true;
  }

  // Slides the actor from its old position for a change that has *already*
  // been applied via move_resize_frame. `from` must be where the window was
  // drawn immediately before that call: its frame, or wherever a cascade
  // still in flight had it (WindowTransitions.drawnFrame). Only for moves: a
  // size change goes through WindowTransitions instead.
  private animateTo(
    window: MetaWindow,
    from: WorkAreaRect,
    x: number,
    y: number,
  ): void {
    const actor = window.get_compositor_private?.();
    if (!actor) return;

    work.cascades += 1;

    animateCascade(window, actor, from.x, from.y, x, y);
  }

  // The next placement of `window` puts it at its tile unanimated, and
  // shows it there only once its client has redrawn at the tile, as a new
  // window is (PR-54), then fades it in: a focus-mode window shown again as
  // the mode ends (PR-57c), still at its hidden square frame. One-shot.
  revealOnNextPlacement(window: MetaWindow): void {
    this.revealOnPlace.add(window);
  }

  private revealAtTile(window: MetaWindow): void {
    if (this.isAtLastTarget(window) || !this.spawnHold.hold(window, true)) this.spawnHold.fadeIn(window);
  }

  // Marks a window that has just entered the layout at its first frame, for
  // its first placement (see `arriving`).
  noteArriving(window: MetaWindow): void {
    if (!this.placedWindows.has(window)) this.arriving.add(window);
  }

  // The window is on screen without having been placed, so its first
  // placement animates like any other move.
  noteShown(window: MetaWindow): void {
    this.arriving.delete(window);
    this.placedWindows.add(window);
  }

  private isLaidOut(window: MetaWindow): boolean {
    return this.hooks.isLaidOut?.(window) ?? true;
  }

  // The next animated placement of `window` starts drawn at `rect` (see
  // animateFromHints).
  animateFrom(window: MetaWindow, rect: WorkAreaRect): void {
    this.animateFromHints.set(window, { rect: { ...rect }, at: GLib.get_monotonic_time() });
  }

  // Call when a window is removed so it is treated as a fresh placement if
  // it ever re-appears (e.g. after a workspace change).
  forgetWindow(window: MetaWindow): void {
    this.animateFromHints.delete(window);
    this.revealOnPlace.delete(window);
    this.placedWindows.delete(window);
    this.arriving.delete(window);
    this.spawnHold.forget(window);
    this.lastTarget.delete(window);
    this.pixelCorrections.delete(window);
    this.endSpawnGuard(window);
    this.spawnTrace.forget(window);
    this.transitions.cancel(window);
    this.endSettle(window);
    this.unmaximizeTrace.forget(window);
  }

  // Starts listening for the shell's size-change effects (PR-65). The shell
  // connected its own handler when it started, so ours runs right after it:
  // once the shell has prepared its stretch, and before the client commits.
  start(): void {
    const wm = shellWM();
    if (!wm || this.shellSizeChangeId !== 0) return;
    this.shellSizeChangeId = wm.connect(
      "size-change",
      (_wm: unknown, actor: unknown, which: unknown, oldFrame: unknown) =>
        this.onShellSizeChange(actor, which, oldFrame),
    );
  }

  // Call on extension disable so no settle fires after teardown.
  destroy(): void {
    if (this.shellSizeChangeId !== 0) {
      shellWM()?.disconnect(this.shellSizeChangeId);
      this.shellSizeChangeId = 0;
    }
    for (const window of [...this.settles.keys()]) {
      this.endSettle(window);
    }
    this.placedWindows.clear();
    for (const window of [...this.spawnGuards.keys()]) {
      this.endSpawnGuard(window);
    }
    this.lastTarget.clear();
    this.pixelCorrections.clear();
    this.animateFromHints.clear();
    this.revealOnPlace.clear();
    this.arriving.clear();
    this.spawnHold.destroy();
    this.spawnTrace.destroy();
    this.transitions.destroy();
    this.unmaximizeTrace.destroy();
  }

  // Watches a window for SPAWN_GUARD_MS after its first placement, and
  // re-applies its tile if the client resizes it away on its own.
  //
  // A client can restore its own saved window size *after* acknowledging the
  // tile: in a real session Firefox committed its 1712x1032 tile, then about
  // 30ms later resized itself to 1694x1032 (or 1694x1048, ignoring the gaps),
  // the size it had saved, and nothing ever moved it back (PR-50). Nothing
  // else would: a relayout only happens when the layout changes.
  //
  // Only a window that has drifted from the target we last gave it counts, so
  // our own later relayouts (a second window splitting the tile) are not
  // mistaken for the client's. A window being animated, settled, dragged,
  // floated or maximized is left alone: each of those owns its geometry. The
  // re-apply goes through a relayout, which moves the window like any other,
  // and is capped at SPAWN_GUARD_MAX_REAPPLIES.
  private armSpawnGuard(window: MetaWindow): void {
    if (this.spawnGuards.has(window) || !this.hooks.requestRelayout) return;
    const guard: SpawnGuard = {
      window,
      reapplies: 0,
      issued: [],
      sizeChangedId: 0,
      positionChangedId: 0,
      timeoutId: 0,
      idleId: 0,
      recheckId: 0,
    };
    // Checked on an idle, outside the signal emission (the re-entrancy PR-34
    // hit), and after any relayout the same change has already queued.
    const onChange = (): void => {
      if (this.spawnGuards.get(window) !== guard || guard.idleId !== 0) return;
      guard.idleId = GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
        guard.idleId = 0;
        this.checkSpawnGuard(guard);
        return GLib.SOURCE_REMOVE;
      });
    };
    guard.sizeChangedId = window.connect("size-changed", onChange);
    guard.positionChangedId = window.connect("position-changed", onChange);
    guard.timeoutId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, SPAWN_GUARD_MS, () => {
      guard.timeoutId = 0;
      this.endSpawnGuard(window);
      return GLib.SOURCE_REMOVE;
    });
    this.spawnGuards.set(window, guard);
  }

  private checkSpawnGuard(guard: SpawnGuard): void {
    const { window } = guard;
    if (this.spawnGuards.get(window) !== guard) return;
    const target = this.lastTarget.get(window);
    if (!target) return;
    // No longer a tiled window: its geometry is not ours to defend. A
    // maximized window is re-tiled through a settle when it un-maximizes.
    if (
      this.isMaximized(window) ||
      this.floating?.isFloating(window) ||
      (this.isManaged && !this.isManaged(window)) ||
      !this.isLaidOut(window)
    ) {
      this.endSpawnGuard(window);
      return;
    }
    // Something of ours, or the user, owns the geometry for now. An override
    // that lands meanwhile, and is not itself the commit that ends the
    // owner's work, would otherwise never be looked at again: nothing
    // re-checks once the owner is done.
    if (
      this.settles.has(window) ||
      this.transitions.isActive(window) ||
      this.hooks.isDragging?.(window)
    ) {
      this.scheduleSpawnRecheck(guard);
      return;
    }

    const current = this.readFrame(window);
    if (this.matchesTarget(window, current, target, true)) return;

    // One of our own earlier targets, committed after we sent a newer one.
    // Mutter has the newer configure out; the client's commit of it will
    // bring the next check. Not counted, so late commits of our own cannot
    // spend the re-applies a real override needs. The entry is dropped, so
    // if the window is still sitting there at the re-check, it counts.
    const late = guard.issued.findIndex((rect) => this.matchesTarget(window, current, rect, true));
    if (late >= 0) {
      guard.issued.splice(late, 1);
      this.log.debug(
        "spawn guard for %s: committed an earlier target %dx%d+%d+%d late; waiting for %dx%d+%d+%d",
        window.get_title?.() ?? "unknown",
        current.width, current.height, current.x, current.y,
        target.width, target.height, target.x, target.y,
      );
      this.scheduleSpawnRecheck(guard);
      return;
    }

    const title = window.get_title?.() ?? "unknown";
    if (guard.reapplies >= SPAWN_GUARD_MAX_REAPPLIES) {
      this.log.debug(
        "spawn guard for %s: client keeps overriding its tile (%dx%d+%d+%d, tile %dx%d+%d+%d); giving up",
        title, current.width, current.height, current.x, current.y,
        target.width, target.height, target.x, target.y,
      );
      this.endSpawnGuard(window);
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
    this.spawnTrace.note(window, `spawn guard relayout requested ${guard.reapplies}`);
    this.hooks.requestRelayout?.();
  }

  // Looks at the window again after SPAWN_GUARD_RECHECK_MS, unless a check is
  // already pending. Bounded by the guard's own lifetime: endSpawnGuard
  // removes it.
  private scheduleSpawnRecheck(guard: SpawnGuard): void {
    if (guard.recheckId !== 0) return;
    guard.recheckId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, SPAWN_GUARD_RECHECK_MS, () => {
      guard.recheckId = 0;
      this.checkSpawnGuard(guard);
      return GLib.SOURCE_REMOVE;
    });
  }

  private endSpawnGuard(window: MetaWindow): void {
    const guard = this.spawnGuards.get(window);
    if (!guard) return;
    this.spawnGuards.delete(window);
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

  // Called when a window we did not un-maximize ourselves has just been
  // un-maximized (Super+Down, the titlebar, the maximize policy), before the
  // relayout that re-tiles it. That relayout would otherwise send its move
  // while the client is still answering the un-maximize, where it is dropped
  // (PR-33), or start a size-change animation from a frame that is about to
  // change under it. Opening a settle makes it wait for the commit like our
  // own un-maximizes do.
  //
  // `maximizedRect` is the frame a maximized window has on its monitor. Only
  // a window still showing it has a commit to wait for; one that has already
  // committed (an X11 client can answer inside unmaximize() itself) would
  // otherwise wait out the whole cap for a signal that already came.
  awaitUnmaximizeCommit(window: MetaWindow, maximizedRect: WorkAreaRect): void {
    if (this.settles.has(window)) return;
    if (!this.isEqual(this.readFrame(window), maximizedRect)) return;
    const settle = this.newSettle(window, null, false, false);
    this.settles.set(window, settle);
    this.armSettle(settle);
    this.log.debug(
      "settle for %s opened: un-maximized elsewhere, waiting for the client's commit",
      window.get_title?.() ?? "unknown",
    );
  }

  // The shell has just prepared its size-change effect for a window (ShellWM
  // `size-change`, which reaches us right after the shell's own handler).
  // For an un-maximize of a tiled window that we did not start ourselves
  // (Super+Down, the title bar, the app's own button), the prepared stretch
  // is abandoned and replaced by the same transition the maximize policy
  // plays: one motion from the maximized frame to the tile (PR-65).
  //
  // The shell's stretch heads for the frame the client restores to, which is
  // the tile only when the layout did not change while the window was
  // maximized. Where it did, the settle's move to the tile at the commit cut
  // the stretch before its first frame, and its cascade, started from the
  // restored frame before the move committed, drew the window off its
  // monitor; an X11 client, which commits inside unmaximize(), got the
  // shell's stretch for a frame and then our transition from the restored
  // frame. Where it did not, the stretch still drew the window's frame past
  // the work area for its first frames: it scales the actor about its buffer
  // corner, shadow margins included, which our transitions correct for
  // (VisualFrame, PR-48). So every such un-maximize is taken over.
  //
  // The stretch is abandoned through the shell's own end of an effect, which
  // for one not yet started destroys its snapshot, thaws the actor and tells
  // Mutter the effect is complete. Both are private shell API, used only when
  // present, and the stretch is pending here (it starts at `size-changed`,
  // once the client commits), so nothing of it has been drawn. The settle
  // opened here makes the relayout's move wait for that commit, and the
  // relayout supplies the transition's target (see place()).
  private onShellSizeChange(actor: unknown, which: unknown, oldFrame: unknown): void {
    const window = (actor as { meta_window?: MetaWindow } | null)?.meta_window;
    if (!window) return;
    // A maximized window is left out of relayouts, so nothing else would end
    // a cascade following its frame (PR-79), which would go on drawing it
    // toward its old tile over the shell's own animation.
    this.transitions.handOverCascade(window);
    const wm = Main.wm;
    const pending = wm._resizePending;
    const decision = decideUnmaximizeTakeover({
      change: sizeChangeKind(which),
      tiled: (!this.isManaged || this.isManaged(window)) && !this.floating?.isFloating(window) &&
        this.isLaidOut(window),
      dragging: this.hooks.isDragging?.(window) ?? false,
      placed: this.placedWindows.has(window),
      ours: this.settles.has(window),
      inFlight: this.settles.has(window) || this.transitions.isActive(window),
      mapping: this.transitions.isMapping(window),
      shellPending: pending instanceof Set && pending.has(actor) &&
        typeof wm._sizeChangeWindowDone === "function",
      animationsOn: animationsEnabled(),
    });
    const title = window.get_title?.() ?? "unknown";
    if (decision.action === "cancel") {
      // Maximized (or made fullscreen) again while our un-maximize is still
      // in flight. Nothing else would stop our transition: the relayout that
      // would supersede it skips a kept-maximized window. And the shell's
      // own stretch for this maximize, prepared just before this, starts at
      // the client's next commit, which is the un-maximize still pending:
      // it scales the actor for the tile (2.03 for a half), and the
      // maximize's full-screen buffer then lands under that scale, drawn up
      // to 3630px wide for its 250ms (seen on main too, within ~2ms of the
      // un-maximize). So while that commit is pending, both go, and the
      // window goes back to full screen unanimated. Once it has landed, the
      // shell's stretch starts at the maximize's own commit, and plays.
      const commitPending = this.settles.get(window)?.committed === false;
      this.transitions.cancel(window);
      this.endSettle(window);
      const abandon = commitPending && pending instanceof Set && pending.has(actor);
      if (abandon) wm._sizeChangeWindowDone?.(shellWM(), actor);
      this.log.debug(
        "%s maximized again mid un-maximize: own transition cancelled, shell effect %s",
        title, abandon ? "abandoned (un-maximize commit still pending)" : "kept",
      );
      return;
    }
    if (decision.action === "leave") {
      if (which === Meta.SizeChange.UNMAXIMIZE && this.placedWindows.has(window)) {
        this.log.debug("un-maximize of %s: shell effect kept (%s)", title, decision.reason);
      }
      return;
    }

    // The frame the shell's snapshot was taken from: still the maximized one,
    // since the client has not committed yet.
    const from = rectFrom(oldFrame) ?? this.readFrame(window);
    wm._sizeChangeWindowDone?.(shellWM(), actor);
    const settle = this.newSettle(window, null, false, false);
    this.settles.set(window, settle);
    this.armSettle(settle);
    if (decision.action === "transition" && this.startRetileTransition(settle, from, () => {})) {
      this.log.debug("un-maximize of %s: shell effect replaced by own transition", title);
      return;
    }
    settle.still = true;
    this.log.debug(
      "un-maximize of %s: shell effect abandoned, no animation (%s)",
      title, decision.action === "abandon" ? "animations off" : "transition refused",
    );
  }

  // Covers an un-maximize whose target the relayout has yet to supply with
  // one transition from `from` (the maximized frame) to wherever the window
  // lands. `apply` is the un-maximize itself, or nothing when it is already
  // under way. The transition waits for the window to arrive, so the
  // intermediate restore never shows.
  private startRetileTransition(settle: Settle, from: WorkAreaRect, apply: () => void): boolean {
    const started = this.transitions.start(
      settle.window,
      from,
      null,
      apply,
      { awaitArrival: true, commitTimeoutMs: SETTLE_TRANSITION_TIMEOUT_MS },
    );
    if (started) settle.viaTransition = true;
    return started;
  }

  // Un-maximizes a kept-maximized window for the maximize policy
  // (Coordinator.scheduleUnmaximize), so that the relayout re-tiling it lands
  // through a settle, with one transition from full screen to the tile.
  //
  // The shell's own size-change effect would stretch the window toward the
  // frame the client restores to. That is the tile only when the layout did
  // not change while the window was maximized; when it did (a new window
  // opened over it), the tile landing during the stretch rendered the window
  // oversized for its whole length. So the effect is skipped, and a PR-47
  // transition snapshots the maximized pixels now and animates to wherever
  // the relayout places the window. Its target is not known yet: the
  // relayout this un-maximize triggers supplies it (see place()).
  //
  // Must still be called on its own main-loop turn, outside any relayout, as
  // scheduleUnmaximize does: un-maximizing from inside apply() is what PR-42
  // moved away from.
  unmaximizeForRetile(window: MetaWindow, label: string): void {
    this.endSettle(window);
    const settle = this.newSettle(window, null, false, false);
    this.settles.set(window, settle);
    this.armSettle(settle);

    const unmaximize = (): void => {
      this.unmaximizeTrace.begin(window, label);
      window.unmaximize?.();
    };
    const title = window.get_title?.() ?? "unknown";
    const animationsOn = animationsEnabled();
    let fallback = "animations off";
    if (animationsOn) {
      if (!this.placedWindows.has(window)) fallback = "never placed";
      else if (this.transitions.isMapping(window)) fallback = "map animation in flight";
      else if (!this.skipShellEffect(settle)) fallback = "shell effect cannot be skipped";
      else if (this.startRetileTransition(settle, this.readFrame(window), unmaximize)) {
        this.log.debug("policy un-maximize for %s: own transition", title);
        return;
      } else {
        fallback = "transition refused";
        this.releaseSkip(settle);
      }
    }
    // With animations off, no animation at all: the shell's stretch
    // heads for the frame the client restores to, and where the tile changed
    // while the window was maximized, the move at the commit cut it short,
    // drawing the window off its monitor (PR-65).
    if (!animationsOn && this.skipShellEffect(settle)) {
      this.log.debug("policy un-maximize for %s: no animation (animations off)", title);
    } else {
      this.log.debug("policy un-maximize for %s: shell effect (%s)", title, fallback);
    }
    unmaximize();
  }

  // Whether one of our transitions is animating (or waiting to animate) this
  // window.
  isAnimating(window: MetaWindow): boolean {
    return this.transitions.isActive(window);
  }

  // Un-maximizes `frame.window` and moves it to `frame` once the client has
  // committed the un-maximize.
  //
  // With animation, the whole change is one PR-47 transition from the
  // maximized frame to the target: the snapshot is taken now, before
  // unmaximize(), and the transition waits for the window to *arrive*, so the
  // intermediate restore never shows. The shell's own size-change effect is
  // skipped for it. That effect would stretch the window toward its
  // pre-maximize frame, which is not where it is going, and the second move
  // would then cut the stretch short (the PR-44 float lurch).
  //
  // A window that spawned maximized gets no animation of ours (the shell's
  // open animation covers it), and the shell's size-change effect is skipped
  // as well. That effect sizes its stretch for the frame the window restores
  // to, not for its tile, so the tile landing during it rendered the window at
  // up to three times its size for the length of the stretch. (The shell's map
  // effect has already run by first-frame, where this is reached, so the skip
  // cannot consume it instead.)
  private unmaximizeAndSettle(
    frame: WindowFrame,
    animate: boolean,
    firstPlacement: boolean,
    allowFloating: boolean,
    label: string,
  ): void {
    const window = frame.window;
    // Re-maximized while an earlier settle was open: that one is stale.
    this.endSettle(window);

    const target = this.truncRect(frame);
    this.log.debug(
      "deferred resize for %s -> %dx%d+%d+%d (was maximized)",
      window.get_title?.() ?? "unknown",
      target.width, target.height, target.x, target.y,
    );

    const settle = this.newSettle(window, target, animate, allowFloating);
    this.settles.set(window, settle);
    // Listen before unmaximize(): a client can commit from inside the call.
    this.armSettle(settle);

    const unmaximize = (): void => {
      this.unmaximizeTrace.begin(window, label);
      window.unmaximize?.();
    };
    if (animate && this.startSettleTransition(settle, unmaximize)) return;
    // A first placement, or animations off: no animation of the shell's
    // either (see unmaximizeForRetile for the animations-off case).
    if (firstPlacement || !animationsEnabled()) this.skipShellEffect(settle);
    unmaximize();
  }

  // Asks the shell not to play its size-change effect for this window's
  // coming un-maximize. All or nothing: without the shell's record of skipped
  // actors, a skip the shell never consumed could not be withdrawn (see
  // releaseSkip), and would eat this window's next close or minimize
  // animation instead.
  private skipShellEffect(settle: Settle): boolean {
    const actor = settle.window.get_compositor_private?.();
    if (
      !actor ||
      typeof Main.wm.skipNextEffect !== "function" ||
      !(Main.wm._skippedActors instanceof Set)
    ) {
      return false;
    }
    Main.wm.skipNextEffect(actor);
    settle.skippedActor = actor;
    return true;
  }

  private startSettleTransition(settle: Settle, unmaximize: () => void): boolean {
    const { window, target } = settle;
    if (!target) return false;
    // The shell's map animation still owns the actor (PR-51).
    if (this.transitions.isMapping(window)) return false;
    if (!this.skipShellEffect(settle)) return false;

    const from = this.readFrame(window);
    const started = this.transitions.start(
      window,
      from,
      this.clampToMinSize(window, target),
      unmaximize,
      { awaitArrival: true, commitTimeoutMs: SETTLE_TRANSITION_TIMEOUT_MS },
    );
    if (!started) {
      this.releaseSkip(settle);
      return false;
    }
    settle.viaTransition = true;
    // The transition animates the landing; the settle only moves the window.
    settle.animate = false;
    return true;
  }

  private newSettle(
    window: MetaWindow,
    target: WorkAreaRect | null,
    animate: boolean,
    allowFloating: boolean,
  ): Settle {
    return {
      window,
      target,
      animate,
      allowFloating,
      committed: false,
      moved: false,
      viaTransition: false,
      still: false,
      skippedActor: null,
      sizeChangedId: 0,
      positionChangedId: 0,
      capId: 0,
      idleId: 0,
    };
  }

  // Connects the commit listener and the cap.
  //
  // The commit is handled on an idle rather than inside the `size-changed`
  // emission: moving a window from inside one of its own signal emissions is
  // the re-entrancy PR-34 hit with the focus notify, and in measurement the
  // idle costs about a millisecond.
  //
  // Deliberately not lock-gated (see Coordinator's LockGuard suppression):
  // this does not decide *whether* to act on the lock screen, only *when* to
  // apply a target computed before the settle began, so landing mid-lock is
  // harmless and invisible until unlock.
  private armSettle(settle: Settle): void {
    const { window } = settle;
    const onCommit = (): void => {
      if (this.settles.get(window) !== settle || settle.idleId !== 0) return;
      settle.idleId = GLib.idle_add(GLib.PRIORITY_DEFAULT, () => {
        settle.idleId = 0;
        this.landSettle(settle, "commit");
        return GLib.SOURCE_REMOVE;
      });
    };
    settle.sizeChangedId = window.connect("size-changed", onCommit);
    // Once our move is out, a move that only changes position reports itself
    // through position-changed alone, and the check that it arrived must see
    // it. Before that it cannot count as the commit: Mutter can move a window
    // ahead of the client's answer.
    settle.positionChangedId = window.connect("position-changed", () => {
      if (settle.moved) onCommit();
    });
    settle.capId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, UNMAXIMIZE_SETTLE_CAP_MS, () => {
      settle.capId = 0;
      this.landSettle(settle, "cap");
      return GLib.SOURCE_REMOVE;
    });
  }

  private landSettle(settle: Settle, reason: "commit" | "cap"): void {
    const { window } = settle;
    if (this.settles.get(window) !== settle) return;
    this.unmaximizeTrace.note(window, `settle ${reason}`);
    if (reason === "commit") settle.committed = true;

    const target = settle.target;
    if (!target) {
      // Nothing has asked for a placement yet. Once committed, the next one
      // goes through unhindered; at the cap there is nothing left to wait for.
      if (reason === "cap") this.endSettle(window);
      return;
    }

    // The window may have been closed, released to floating, or dropped from
    // tracking during the settle — re-check before touching it.
    if (!settle.allowFloating && this.floating?.isFloating(window)) {
      this.endSettle(window);
      return;
    }
    if (this.isManaged && !this.isManaged(window)) {
      this.endSettle(window);
      return;
    }

    const title = window.get_title?.() ?? "unknown";
    const current = this.readFrame(window);
    if (this.hasLanded(settle, current, target)) {
      if (!settle.moved) {
        // Already home: a window we tiled and the user then maximized has the
        // tile as its *pre-maximize* geometry, so unmaximize() restores it
        // right back to this frame on its own. Touching it here is worse than
        // useless: the shell's un-maximize animation has just started, and
        // animateTo's remove_all_transitions would cut it short, turning a
        // smooth un-maximize into a snap.
        this.log.debug(
          "deferred resize skipped for %s (already at tile; %s)",
          title,
          settle.viaTransition ? "our transition animates it" : "the shell's un-maximize animation owns it",
        );
      } else {
        this.log.debug(
          "deferred resize for %s landed (%s%s)",
          title, reason, this.isEqual(current, target) ? "" : ", clamped to its minimum size",
        );
      }
      // A transition the settle handed off is waiting for the window to reach
      // the target it was given. Where the client clamped the size, Mutter
      // also shifted the window to keep it on screen, so that target is never
      // reached: point the transition at where the window really is, which
      // starts its crossfade. A transition already animating ignores this.
      if (settle.viaTransition) this.transitions.retarget(window, current);
      this.endSettle(window);
      // Landed allows 1px, and the restored frame can be that far off a tile
      // that changed while the window was maximized (PR-62). After endSettle:
      // a pure move emits position-changed from inside move_resize_frame.
      if (this.isEqual(current, target)) this.correctPixels(window, current, target);
      return;
    }

    if (settle.moved) {
      // Our move is still on its way (this commit was an intermediate one);
      // the cap checks again.
      if (reason === "commit") return;
      this.log.debug(
        "deferred resize for %s did not land by the cap; re-applying without animation",
        title,
      );
      // Not a transition the settle handed off: that one ends on its own
      // timeout, in a forced crossfade. Cancelling it here would drop the
      // snapshot and snap the window into place.
      if (!settle.viaTransition || !this.transitions.isActive(window)) {
        this.transitions.cancel(window);
      }
      window.move_resize_frame(false, target.x, target.y, target.width, target.height);
      this.endSettle(window);
      return;
    }

    // The tile genuinely differs from the restored frame (the layout changed
    // while the window was maximized, or this is a float placement).
    // Marked before the call, not after: a move that only changes position
    // is applied without a round trip to the client, so its position-changed
    // is emitted from inside move_resize_frame, and the check that the move
    // arrived must already be listening for it.
    settle.moved = true;
    window.move_resize_frame(false, target.x, target.y, target.width, target.height);
    this.unmaximizeTrace.note(
      window,
      `deferred move_resize_frame -> ${target.width}x${target.height}+${target.x}+${target.y}`,
    );
    if (settle.animate && !this.transitions.isActive(window)) {
      // Same map-animation guard as place(): the cascade would cut a fade-in
      // short.
      if (this.transitions.isMapping(window)) {
        this.log.debug(
          "deferred resize for %s lands without animation: shell map animation in flight",
          title,
        );
      } else if (this.isSizeChange(current, target)) {
        // A cascade only translates: its offset applies at once, while the
        // window is still drawn at the size it is leaving until the client
        // commits the new one, so it would be drawn off its tile, even off
        // its monitor (PR-65 (a): 948px wide at x=1920). Land it unanimated.
        this.log.debug(
          "deferred resize for %s lands without animation: size changes, a cascade cannot animate it",
          title,
        );
      } else {
        this.animateTo(window, current, target.x, target.y);
      }
    }
    // At the cap there is no later point to check from, as before PR-43.
    if (reason === "cap") this.endSettle(window);
  }

  // The single teardown for a settle: landing, the cap, supersession, the
  // window going away, and disable all come through here. It disconnects only
  // its own handlers, since WindowTransitions listens to the same two signals
  // on the same window.
  private endSettle(window: MetaWindow): void {
    const settle = this.settles.get(window);
    if (!settle) return;
    this.settles.delete(window);
    for (const id of [settle.sizeChangedId, settle.positionChangedId]) {
      if (id === 0) continue;
      try {
        window.disconnect(id);
      } catch {
        // The window was finalized under us; nothing left to disconnect.
      }
    }
    settle.sizeChangedId = 0;
    settle.positionChangedId = 0;
    if (settle.capId !== 0) {
      GLib.source_remove(settle.capId);
      settle.capId = 0;
    }
    if (settle.idleId !== 0) {
      GLib.source_remove(settle.idleId);
      settle.idleId = 0;
    }
    this.releaseSkip(settle);
  }

  // Withdraws a skipNextEffect request the shell has not consumed. The request
  // applies to the actor's next effect of *any* kind, so one left behind (the
  // shell played no size-change effect for this un-maximize) would silently
  // eat the window's close or minimize animation later.
  private releaseSkip(settle: Settle): void {
    if (settle.skippedActor === null) return;
    Main.wm._skippedActors?.delete(settle.skippedActor);
    settle.skippedActor = null;
  }

  // Whether the window has taken the settle's target, as far as its client
  // allows. A client with a minimum size larger than the target refuses the
  // rest, and Mutter then also shifts the window to keep it on screen, so
  // once our move is out, a size the minimum explains counts as landed
  // wherever the window sits. Never before the move: a restored frame that
  // merely happens to have that size can be anywhere, and would be left
  // there.
  //
  // On a clamped axis the window must be larger than the target and no
  // larger than its minimum frame size (clampToMinSize converts it from
  // client coordinates); on any other axis it must match the target.
  private hasLanded(settle: Settle, current: WorkAreaRect, target: WorkAreaRect): boolean {
    return this.matchesTarget(settle.window, current, target, settle.moved);
  }

  // Whether `current` is `target`, or (with `allowClamped`) as close to it as
  // the client's minimum size lets the window get. See hasLanded for why the
  // clamped form needs our move to be out first.
  private matchesTarget(
    window: MetaWindow,
    current: WorkAreaRect,
    target: WorkAreaRect,
    allowClamped: boolean,
  ): boolean {
    if (this.isEqual(current, target)) return true;
    if (!allowClamped) return false;
    const reachable = this.clampToMinSize(window, target);
    if (reachable.width <= target.width && reachable.height <= target.height) return false;
    const axisLanded = (now: number, wanted: number, minimum: number): boolean =>
      minimum > wanted
        ? now > wanted && now <= minimum + CLAMPED_LANDED_EPSILON_PX
        : Math.abs(now - wanted) <= CLAMPED_LANDED_EPSILON_PX;
    return (
      axisLanded(current.width, target.width, reachable.width) &&
      axisLanded(current.height, target.height, reachable.height)
    );
  }

  // Whether the window is at the tile it was last given, or as close as its
  // client's minimum and maximum sizes let it get.
  private isAtLastTarget(window: MetaWindow): boolean {
    const target = this.lastTarget.get(window);
    return !!target &&
      this.matchesTarget(window, this.readFrame(window), this.clampToMaxSize(window, target), true);
  }

  private truncRect(frame: WorkAreaRect): WorkAreaRect {
    return {
      x: Math.trunc(frame.x),
      y: Math.trunc(frame.y),
      width: Math.max(1, Math.trunc(frame.width)),
      height: Math.max(1, Math.trunc(frame.height)),
    };
  }

  private sameRect(a: WorkAreaRect | null, b: WorkAreaRect): boolean {
    return a !== null && a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height;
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

  // Sends `target` to a window that is within isEqual's tolerance of it but
  // not on it, unanimated. Nothing is sent when the window is as close as its
  // client's minimum and maximum sizes let it get. A client that rounds its
  // own size in a way no hint declares would be asked again on every
  // relayout, so the same miss is only retried MAX_PIXEL_CORRECTIONS times.
  private correctPixels(window: MetaWindow, current: WorkAreaRect, target: WorkAreaRect): void {
    const reachable = this.clampToMaxSize(window, this.clampToMinSize(window, target));
    if (this.sameRect(current, reachable)) {
      this.pixelCorrections.delete(window);
      return;
    }
    const miss = [current, target].map((r) => `${r.width}x${r.height}+${r.x}+${r.y}`).join(" ");
    const last = this.pixelCorrections.get(window);
    const sent = last?.miss === miss ? last.sent : 0;
    if (sent >= MAX_PIXEL_CORRECTIONS) return;
    this.pixelCorrections.set(window, { miss, sent: sent + 1 });
    window.move_resize_frame(false, target.x, target.y, target.width, target.height);
    this.logPlacement(window, current, target, reachable, "none (1px correction)");
  }

  private isEqual(current: WorkAreaRect, next: WorkAreaRect): boolean {
    // Whether a change is too small to animate, or to wait for. It does not
    // decide whether the frame is sent: see correctPixels.
    //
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
