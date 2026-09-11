# gnome-tiling 1.0 Roadmap

Living to-do list for the 1.0 release. Each item is sized for a single PR. As PRs merge, they get checked off with the merge commit SHA and date.

**Status:** 18 / 42 PRs complete.

---

## M0 — Foundations

- [x] **PR-01 Logging infrastructure.** `Logger` module wrapping `console.*` with levels (error/warn/info/debug), env/compile switch, per-subsystem prefix. Replace ad-hoc `console.log` in `Coordinator`, `WindowTracker`, `LayoutApplier`.
- [x] **PR-02 Settings schema scaffold.** `schemas/org.gnome.shell.extensions.tiling.gschema.xml`, schema compile in `scripts/install.sh`, typed `Settings` wrapper around `Gio.Settings`. Plumbing only.
- [x] **PR-03 Multi-monitor support.** Per-monitor work areas; key `LayoutModel` by `(workspaceId, monitorIndex)`; subscribe to `monitors-changed`; route by `window.get_monitor()`.
- [x] **PR-04 Window blacklist (logic only).** `WindowFilter` consulted by `WindowTracker` before `emitAdded`. Case-insensitive literal wm_class / app_id matching from settings (not regex); sensible defaults (xdg-desktop-portal, etc.).
- [x] **PR-05 Float toggle (logic only).** `FloatingState` on `Coordinator`; floating windows skip layout, geometry saved on float. Programmatic API; keybinding (`Super+G`) wired in PR-06.

## M1 — Manual control via keyboard

- [x] **PR-06 Keybinding registry.** Centralized `Meta.KeyBindingFlags` registration, settings-bound accelerators, teardown on disable.
- [x] **PR-07 Focus movement (directional).** `focusLeft/Right/Up/Down` walking the BSP tree by geometry. Default `Super+H/J/K/L`.
- [x] **PR-08 Window swap (directional).** `swapWindowsInTrees()` mutates leaf refs in BSP; `pendingCrossMonitorSwap` suppresses spurious `onMoved` feedback on cross-monitor swaps. Default `Super+Shift+H/J/K/L`.
- [x] **PR-09 Window move (re-insert).** Three topology-aware paths: sibling-rotate at boundary, sibling-swap if direction matches existing split axis, otherwise remove + re-insert with `chooseInsertion` heuristic. Default `Super+Alt+H/J/K/L`.
- [x] **PR-10 Split orientation toggle.** Flip parent `SplitNode.axis` of focused leaf (one-line mutation; preserves `ratio`/`first`/`second`). Silent no-op for root or floating. Default `Super+E`.
- [x] **PR-11 Resize by keyboard.** i3-style: nearest ancestor `SplitNode` of matching axis; side-aware delta sign so H/L always shrink/grow width, J/K grow/shrink height regardless of side. Ratio clamped `[0.1, 0.9]`. New `resize-step` setting. Default `Super+Ctrl+H/J/K/L`.
- [ ] **PR-12 Move window to workspace/monitor.** Send focused window to next/prev workspace and adjacent monitor; re-tile on both ends. Can reuse `findEmptyMonitorInDirection` added to `Coordinator` in PR-13 and the cross-monitor insertion helper from PR-35 (so the moved window takes a sensible tile, not stacked on an existing one).

## M2 — Manual control via mouse

- [x] **PR-13 Drag-to-move with drop preview.** `DragController` owns overlay + 16ms tick + drop dispatch. Two separate suppression sets: `draggingWindows` (live, suppresses mid-drag `notify::monitor`) and `pendingCrossMonitorSwap` (one-shot). Floating drags free by default; auto-tile only with Ctrl held. GJS traps: `GrabOp` bitmask, `Gio.Settings` props-form constructor, `get_pointer` mods tuple.
- [x] **PR-14 Drag-to-resize splits.** Frame-derived ratio (not cursor) for jitter-free feedback; pixel-exact `splitByRatio` (span-based, replaces fixed-1000 granularity); side-aware ancestor walk; state machine (Pending → Locked / SnapBack); excludes dragging window from `performRelayout` to prevent flicker.
- [ ] **PR-15 Per-workspace/per-monitor layout switching at runtime.** Add a second strategy (e.g. monocle/maximized) alongside `DwindleStrategy`; keybinding to cycle strategies per `(workspace, monitor)` via `StrategyRegistry.setFor`; re-tile on switch.

## M3 — Visual niceties

- [x] **PR-16 Gaps (inner + outer).** `applyGaps()` in `LayoutEngine.ts` post-processes frames per-monitor before `LayoutApplier.apply()`; floor/ceil asymmetry for exact odd-value gaps; `DragController` carries gapped + raw frames separately for hit-testing vs. split-preview math. Live update via `settings.onChanged()`.
- [ ] **PR-17 Focused-window border.** `St.Widget` overlay tracking `notify::focus-window` and window geometry; color/thickness from settings.
- [ ] **PR-18 Layout-preview overlay.** Schematic preview of layouts on top of the workspace, used by PR-15 and the future UI.
- [x] **PR-20 Animations: cascade resize.** Actor slide animation from old to new tile position (via translation, not permanent move). Skips dragging windows and maximized-settle path. `animateCascade()` helper for reuse in user-initiated moves. Kill-switch via `animations-enabled` setting.

## M3.5 — Bug fixes & enhancements (from testing)

Issues and ideas surfaced during real-world use. Grouped by subsystem; correctness fixes should land before building the Preferences UI on top.

### Bug fixes

- [x] **PR-40 Never tile transient / child windows.** ⚠️ **Was the biggest usability problem.** Apps spawn child windows attached to a parent (file pickers, preference dialogs, popups) that must never enter the tiling layout. PR-04's `WindowFilter` matches wm_class/app_id but evidently doesn't reject by window *type* or parentage. Extend `WindowFilter.shouldTile()` to reject when `window.get_transient_for()` is non-null, `window.is_attached_dialog()` is true, or `window.get_window_type()` is not `Meta.WindowType.NORMAL` (dialog, modal-dialog, dropdown, splashscreen, utility, tooltip, etc.). Let these windows float natively. Test heavily with GTK/Qt file pickers, GIMP-style multi-window apps, and modal preference dialogs.
- [x] **PR-33 Spawn placement & flash fix.** New windows flash between a larger size and their correct tile on open; when it happens to the sole window on a workspace, it can end up mis-tiled. Root cause was the MVP-era pre-emptive `unmaximize()` at `window-created` (a workaround for Mutter's `auto-maximize`, now disabled): it flipped `maximized_*` synchronously, so `LayoutApplier` took the no-fallback synchronous move path and `move_resize_frame` was silently dropped into the in-flight unmaximize configure. Removed the workaround; hardened `LayoutApplier`'s deferred (post-unmaximize) resize to be cancellable, staleness-checked, and torn down on disable; and a relayout that lands mid-apply now retries instead of being dropped.
- [ ] **PR-34 Maximize-state handling.** Maximize is tied to *window identity*, not workspace. Policy: a maximized window un-maximizes only when focus moves to a **different** window on the same workspace; leaving and returning to a workspace (focus lands back on the same window) keeps it maximized. So the trigger is "focus changed to a different window" — which naturally preserves the workspace-round-trip case. Implement in `WindowTracker` focus tracking (compare new focus against the previously-maximized window) + `LayoutApplier`. **Incomplete as merged:** the tracker kept a single global "last maximized window" slot, so maximizing a second window on another workspace silently evicted the first from the kept-maximized set, and the guard was scoped to workspace only (no monitor check) with fail-open resolution. Superseded by PR-42.
- [ ] **PR-35 Cross-monitor & boundary placement.** Two boundary bugs: (a) growing a window can push neighbours onto another monitor (computed frames overflow the work area, likely via min-size pressure — clamp frames to the monitor and respect work-area bounds); (b) dropping/moving a window onto another monitor stacks it on the existing window instead of taking the ideal tile (cross-monitor insertion must pick a real split via a `chooseInsertion`-style helper). Extract a shared insertion helper PR-12 can reuse.
- [ ] **PR-36 Animation correctness.** Three cascade-animation issues: (a) non-focused windows flash to full size then snap to correct size mid-animation (animate from the actual prior frame, not an intermediate full-size state); (b) resizing on one monitor spuriously animates windows on another monitor (scope cascade per-monitor); (c) the focused window keeps animating its resize after neighbours have stopped because they hit minimum size — halt the focused animation when the target is unreachable.
- [ ] **PR-41 Layout survives screen lock/unlock.** The tiling layout is reset (windows change positions and sizes) after the screen is locked and then unlocked. Likely cause: the lock screen triggers `monitors-changed` or workspace/window events that the extension misinterprets as real layout changes (the locker window appearing or disappearing, a session-mode transition, or a spurious `first-frame` on existing windows). Fix: detect the lock/unlock cycle (via `Main.screenShield` `lock-status-changed` or `Meta.Display`'s `in-fullscreen` changes) and suppress layout-resetting event handlers while locked; or gate `handleMonitorsChanged` and `onMoved` on `!Main.screenShield.locked`. Verify the layout is identical before and after a lock/unlock cycle with 3–4 tiled windows.
- [x] **PR-42 Scope kept-maximized state per (workspace, monitor).** Fixes the PR-34 regression: maximizing a window on one workspace was un-maximizing a maximized window on another workspace. Root cause was a single global "last maximized window" slot in `WindowTracker`; replaced with a `Set<MetaWindow>` so any number of windows can stay maximized concurrently. Policy tightened to match the intended "iff": a kept window un-maximizes only when focus moves to a *different* window on its own workspace **and** monitor (previously workspace-only). The workspace/monitor comparison in the focus-change policy now uses strict (non-fallback) resolution and fails *closed* (keeps the window maximized) when either side is indeterminate, instead of `WorkspaceManager`'s active-workspace/monitor-0 fallbacks silently comparing equal. Added `maximize-policy` debug logging for each kept/cleared decision. Two follow-ups from testing: (a) the policy is a *state predicate*, not a focus event — it is re-evaluated in `performRelayout` (skipped mid-drag) so a kept window also un-maximizes when the **focused window moves onto its monitor** via keyboard move, drag drop, cross-monitor swap, or hot-plug merge, none of which emit a focus change; (b) the policy-driven un-maximize did not play GNOME's geometric un-maximize animation — a manual Super+Down visibly *stretches* the window from full-screen to its tile, but the focus-driven one only crossfaded. Cause: calling `unmaximize()` from inside `LayoutApplier.apply()` (i.e. from within the idle relayout pass) does not get the shell's size-change animation; calling it on its own main-loop turn, the way a user gesture does, does. Fix: `Coordinator.scheduleUnmaximize()` calls `unmaximize()` from a `GLib.idle_add` and **leaves the window in the kept set until Mutter's falling-edge notify arrives** — `WindowTracker` then emits maximize-cleared and the re-tile proceeds through exactly the same path as a manual un-maximize, which is known to animate correctly. (Set membership alone does not stop `performRelayout` touching the window — the filter needs the `maximized_*` flags too and those flip synchronously; what protects the common case is `LayoutApplier`'s `isEqual` short-circuit, since the restore lands on target when the tile is unchanged.) The deferred un-maximize is cancellable, re-checks the policy at fire time (focus may have moved back), and is torn down on window removal and on disable. Also folds in a logging fix surfaced while testing this PR: `GNOME_TILING_LOG_LEVEL` was dead on arrival — `Logger` read it at module load, then `Settings`'s constructor clobbered it from the `log-level` GSettings key on every `enable()`. The env var now pins the level for the session (and warns on an unrecognized value instead of silently falling back), which is what made the `maximize-policy` debug logging above usable in the first place.
- [ ] **PR-43 Event-driven un-maximize settle (replace the fixed 200ms).** `LayoutApplier.deferResize()` waits a blind `UNMAXIMIZE_SETTLE_MS = 200` between `unmaximize()` and `move_resize_frame()`, because the move is silently dropped while the client still has the unmaximize configure in flight. The delay is correct but the *shape* is wrong: it is a worst-case guess, so the window sits at its restored (pre-maximize) geometry for a fixed 200ms before landing on its tile. PR-42 did *not* route the focus-policy un-maximize away from this path, despite an earlier draft of this entry claiming so: `unmaximize()` now comes from the Coordinator, so the re-tile relayout sees a non-maximized window and takes `apply()`'s synchronous branch, skipping the settle entirely. It lands in practice, but only because the tile is usually unchanged. Windows that spawn maximized still use the deferred path, and PR-42 had to fix a case where a relayout landing inside the settle cancelled their pending resize and substituted a move that was dropped. An event-driven settle removes the guesswork from both. Fix: wait for the client's actual commit (`size-changed` on the `MetaWindow` — **verify the signal exists and fires post-ack in a nested session first**; `notify::maximized-*` cannot serve, as PR-33 established those flip *synchronously* on `unmaximize()` and so never signal the commit), and keep the 200ms only as a fallback cap for clients that never signal — whichever fires first wins, with the listener and the timeout each cancelling the other. Collapses latency to whatever the client actually takes (usually well under 200ms) and removes the restored-geometry pause. ⚠️ Touches the exact code PR-33 stabilized, so it needs that PR's full test matrix re-run: single-window spawn, multi-window spawn, self-maximizing apps, close-during-settle, rapid spawn bursts, disable-during-settle, plus PR-42's focus-policy un-maximize and the leak/teardown check on the new per-window signal handler.
- [ ] **PR-37 Drag & focus interaction polish.** (a) Merely holding a click on a window already triggers the drop preview — require a movement threshold (a few px) before the drag/preview engages. (b) Moving focus (directional, PR-07) does not raise the window to the top — call `window.raise()` / `activate` on focus change.

### Enhancements

- [ ] **PR-38 Cycle split orientation.** Promote PR-10's binary axis toggle to a cycle through orientations (horizontal → vertical → stacked, once PR-39 lands). Reuse the `Super+E` binding; keep a no-op at root/floating.
- [ ] **PR-39 Window stacking + `Ctrl+Tab` cycle.** New stacked-container node type (i3/Spyder-cards style): windows in a stack share one tile, one visible at a time, cycled with `Ctrl+Tab`. Integrate with the BSP tree, focus tracking, and a small tab/stack indicator overlay. Sizable feature — may warrant a spike before final scoping.

## M4 — Preferences UI

- [ ] **PR-21 Prefs window scaffold.** `prefs.ts` with `Adw.PreferencesWindow`; pages: General, Keybindings, Layouts, Appearance, Blacklist.
- [ ] **PR-22 Keybindings page.** Capture-and-bind UI for accelerators registered in PR-06.
- [ ] **PR-23 Layouts page.** Default strategy + per-workspace/per-monitor overrides; uses PR-18 preview.
- [ ] **PR-24 Blacklist page.** Add/remove/edit entries used by PR-04.
- [ ] **PR-25 Appearance page.** Toggles + whitelists/blacklists for M5 features.

## M5 — Appearance overrides

- [ ] **PR-26 Remove minimum-size limitation.** Override `min_width`/`min_height` hints per window (with whitelist/blacklist from PR-25).
- [ ] **PR-27 Remove title bars (SSD).** Toggle server-side decorations off; per-window opt-out. Investigate CSD limitations.
- [ ] **PR-28 Rounded corners.** Rounded-corner shader/clip on window actors; per-window opt-out. Spike likely needed before final scoping.

## M6 — Release prep

- [ ] **PR-32 Final review and refactor.** Sweep the codebase after all features land: dedupe helpers (e.g., cross-tree suppression patterns from PR-08/09/12), tighten types, kill dead code, normalize logging usage, audit `Coordinator` for methods that should move to dedicated modules. No behavior changes — purely structural cleanup before docs and release.
- [ ] **PR-29 Code documentation.** JSDoc/TSDoc on all public interfaces, types, and non-obvious methods across `src/`. Covers `LayoutStrategy`, `LayoutTree` helpers, `Coordinator` wiring, and the GJS API workarounds. Goal: inline docs good enough that reading a file is self-explanatory without the memory file.
- [ ] **PR-30 README — screenshots + GIFs.** Installation guide (dependencies, `scripts/install.sh`), quick-start, development workflow (nested session, log capture), and project structure overview. Target: a new contributor can build and run from scratch without asking. Extend with annotated screenshots, animated GIFs of tiling in action, keybinding cheatsheet, and a comparison table with similar extensions.
- [ ] **PR-31 EGO submission packaging.** `metadata.json` polish, schema compile verification, version bump to 1.0.0.

---

## Post-1.0 / Backlog

Ideas to revisit late in 1.0 development or after release. Not committed scope yet — promote to a numbered PR when ready.

- **Floating window focus and movement.** Extend the directional H/J/K/L bindings to operate on floating windows: focus among floaters by geometry, move them by a step. Today the directional helpers skip floating windows entirely.
- **Floating window resize.** Keyboard-driven resize for floating windows (independent of `SplitNode.ratio` — directly mutate the window's frame). Likely shares a settings step with PR-11 or gets its own.
- **Side-aware resize semantics.** Reconsider PR-11's i3-style "H always shrinks width" convention. Some users may prefer side-aware resize (Super+Ctrl+L grows the right edge regardless of which side of a split the focused window sits on). Could be a settings toggle between i3-style and side-aware modes.

---

## Changelog

_Update this section as PRs land — newest first._

- **2026-09-10 — PR-42 Scope kept-maximized state per (workspace, monitor).** Fixed a PR-34 regression where maximizing a window on one workspace un-maximized a maximized window on another. Replaced `WindowTracker`'s single "last maximized window" slot with a set so multiple windows can stay maximized concurrently; tightened the un-maximize policy to require both same workspace *and* same monitor, with strict fail-closed resolution instead of `WorkspaceManager`'s fallback getters. The policy is re-evaluated on every relayout (not just on focus change), so moving the focused window onto a maximized window's monitor also un-maximizes it. Fixed the missing un-maximize animation: the policy now calls `unmaximize()` on its own main-loop turn and re-tiles via Mutter's falling-edge notify, so a focus-driven un-maximize takes the same path — and gets the same geometric stretch animation — as a manual Super+Down. Also fixed `GNOME_TILING_LOG_LEVEL`, which `Settings` clobbered from GSettings on every `enable()`; the env var now pins the log level for the session. Unchecked PR-34 to reflect the incomplete original policy.
- **2026-09-10 — PR-33 Spawn placement & flash fix.** Removed the MVP-era pre-emptive unmaximize workaround for Mutter's `auto-maximize` (now disabled at the OS level); hardened `LayoutApplier`'s deferred resize and the relayout re-entrancy path so spawn placement lands reliably. (This PR also reconciles the checkbox/count for PR-34, already merged as `bcf5cef` before `ROADMAP.md` was first tracked in git.)
