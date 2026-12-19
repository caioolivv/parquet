# Parquet 1.0 Roadmap

Living to-do list for the 1.0 release. Each item is sized for a single PR and describes the idea, not the implementation: how a PR was built, what was measured and what was rejected live in its PR description, its commits and the code. As PRs merge, they get checked off.

**Status:** 61 / 75 PRs complete.

---

## M0 — Foundations

- [x] **PR-01 Logging infrastructure.** A `Logger` with levels and a per-subsystem prefix, replacing ad-hoc `console.log`.
- [x] **PR-02 Settings schema scaffold.** A GSettings schema, compiled at install, with a typed wrapper.
- [x] **PR-03 Multi-monitor support.** One layout per workspace and monitor.
- [x] **PR-04 Window blacklist.** Apps listed by class or app id are never tiled.
- [x] **PR-05 Float toggle.** A window can be taken out of the layout and float.

## M1 — Manual control via keyboard

- [x] **PR-06 Keybinding registry.** Central registration of the shortcuts, bound to settings.
- [x] **PR-07 Directional focus.** `Super+H/J/K/L` moves focus to the neighbouring window.
- [x] **PR-08 Directional swap.** `Super+Shift+H/J/K/L` exchanges the focused window with its neighbour, across monitors too.
- [x] **PR-09 Directional move.** `Super+Alt+H/J/K/L` moves the window into the layout in that direction.
- [x] **PR-10 Split orientation toggle.** The focused window's split can be flipped between side by side and stacked.
- [x] **PR-11 Keyboard resize.** `Super+Ctrl+H/J/K/L` resizes, i3-style.

## M2 — Manual control via mouse

- [x] **PR-13 Drag-to-move with drop preview.** Dragging a window shows where it will land; dropping swaps or splits. Ctrl tiles a floating window.
- [x] **PR-14 Drag-to-resize splits.** Dragging a window's edge resizes the split it sits in.

## M3 — Visual niceties

- [x] **PR-16 Gaps.** Inner and outer gaps, applied live.
- [ ] **PR-17 Focused-window border.** A border around the focused window, colour and thickness from settings.
- [x] **PR-20 Cascade animations.** Windows slide to their new tiles.

## M3.5 — Bug fixes & enhancements (from testing)

Issues and ideas surfaced during real-world use. Correctness fixes land before the Preferences UI is built on top.

### Bug fixes

- [x] **PR-40 Never tile transient or child windows.** File pickers, dialogs and popups float natively.
- [x] **PR-33 Spawn placement & flash fix.** New windows no longer flash at a larger size or end up mis-tiled.
- [x] **PR-35 Cross-monitor & boundary placement.** A window whose minimum size does not fit its tile no longer spills onto the next monitor, and a window moved by GNOME or the app lands beside the window nearest to where it was put.
- [x] **PR-36 Animation correctness.** A resize stops at a neighbour's minimum size instead of pushing it off the monitor.
- [x] **PR-41 Layout survives lock/unlock.** The extension stays alive on the lock screen, so the layout is kept.
- [x] **PR-42 Kept-maximized state per workspace and monitor.** Maximizing on one workspace no longer un-maximizes a window on another.
- [x] **PR-43 Event-driven un-maximize settle.** A window un-maximized to be tiled moves to its tile as soon as the app answers, with one animation from full screen.
- [x] **PR-45 A child window never un-maximizes its parent.**
- [x] **PR-47 Shell-style geometry transitions.** Size changes animate as a crossfade between a snapshot and the live window, as GNOME's own un-maximize does.
- [x] **PR-48 Residual transition flash.** A swap, flip or move during an animation carries on from where the window is drawn, with no jump back.
- [x] **PR-50 Self-sizing clients.** A window that resizes itself right after opening (Firefox) is put back on its tile.
- [x] **PR-54 New windows flash at their spawn size.** A new window stays hidden until it has drawn at its tile.
- [x] **PR-55 Overlaps after a flip or swap.** The split moves so every window fits; a change that cannot fit does nothing.
- [x] **PR-61 Moving back from another monitor stacks the window.** It goes back beside its neighbour.
- [x] **PR-51 Window left translucent after a rapid spawn.**
- [x] **PR-52 Spotify on multiple monitors.** No phantom tile, no stuck window, no runaway CPU.
- [x] **PR-53 Window flip-flops between monitors after unlock.** Fixed by PR-52.
- [x] **PR-37 Drag & focus polish.** A click without a drag shows no drop preview, and directional focus raises the window it focuses.
- [x] **PR-62 Windows left 1px off their tile.**
- [x] **PR-63 Removing a blacklist rule re-tiles the windows it released.** They tile as if just opened. Dialogs and floating windows stay as they are.
- [x] **PR-65 Firefox and VS Code flash oversized when un-maximized.** A manual un-maximize animates straight from full screen to the window's tile.
- [x] **PR-79 Windows flash during a keyboard move.** A moved window eases from where it is drawn, whatever the scale. Issue #108.
- [x] **PR-80 Animation timing.** Neighbours of a window that opens or closes move with GNOME's open animation; moves the user asks for ease more slowly and smoothly. Issue #112.
- [x] **PR-81 New windows open at their tile.** A new window is drawn at its tile from its first frame, with GNOME's own open animation, instead of being hidden until its app has redrawn. The first window an app ever opens still is, to learn the size the app picks, which floating uses.
- [ ] **PR-73 Focus mode waits for the pointer.** Entering a wanted focus mode while a title bar is pressed cancels the drag.
- [ ] **PR-74 Releasing a hidden window leaves it invisible.** A never-tile rule added in focus mode or on a stack shows the released windows, at their tiles. Issue #77.
- [ ] **PR-75 Hidden stacked windows flash on a workspace change.** Switching to a workspace no longer shows the stack's hidden windows on top of the shown one for a frame. Issue #78.
- [ ] **PR-76 Floating a window in focus mode.** The float shortcut works while focus mode is on. Issue #79.

### Enhancements

- [x] **PR-44 Centre and size windows on float.** A floated window is centred at the app's own size, and floating twice returns it to where it was.
- [x] **PR-46 Float-by-default app list.** Listed apps open floating but can still be tiled with `Super+Backspace`.
- [x] **PR-49 Window title rules.** Blacklist and float-list entries can match a window title, e.g. `firefox:Picture-in-Picture`.
- [x] **PR-38 Rotate the focused window.** `Super+E` rotates it clockwise around its neighbour: above, right, below, left.
- [x] **PR-39 Window stacking.** Several windows share one tile, with a libadwaita-style tab bar.
- [x] **PR-56 Move keeps each window's size when it passes its sibling.**
- [x] **PR-57a Focus mode with live thumbnails.** `Shift+Super+F` centres the focused window and shows the others as live thumbnails in a strip.
- [x] **PR-57b Focus mode: interaction rules.** New windows, moves, maximize, monitors, lock and dialogs keep the mode going instead of ending it.
- [x] **PR-57c Focus mode: keyboard selection.** The focus shortcuts select thumbnails; a strip that does not fit scrolls.
- [x] **PR-72 New defaults.** `Super+Backspace` floats, Zoom and Steam's dialogs open floating, and focus mode's window is larger with smaller thumbnails.
- [ ] **PR-77 Clearer "Pick a window" menu.** Better wording, and the choice between never tiling a window and opening it floating. Issue #80.

## M3.6 — Automated tests

Every fix used to be verified by hand. These give the Preferences UI a safety net. CI (was PR-60) is deferred to the backlog.

- [x] **PR-58 Unit tests for the pure modules.** `npm test` and `npm run lint`.
- [x] **PR-59 Scenario tests on the sandboxed shell.** `npm run test:scenarios` drives a headless shell and asserts on what it shows.
- [x] **PR-64 Sandbox coverage for drags, lock/unlock and auto-maximize.**
- [x] **PR-69 Faster tests.** Scenarios run in parallel.

## M3.7 — Smoothness & power

Animations should look the same on every display and in every power state, and the extension should cost nothing when idle.

- [x] **PR-66 Animations at the display's refresh rate.** Drag feedback follows the display's frame clock.
- [x] **PR-67 Do less work.** No wakeups when idle; GNOME's animation setting alone turns animations off.
- [x] **PR-68 Animations that work in power-saver.** Slow clients no longer lose their animation or show at their own size.
- [ ] **PR-78 Overview thumbnail animation.** Windows animate smoothly into and out of the overview. Issue #81.

## M3.8 — Layout modes

- [x] **PR-15 Three modes: tiling, no tiling and focus.** Each workspace and monitor is in one of the three, with tiling the default. One shortcut toggles no tiling and another toggles focus. Turning tiling off scatters the windows around the centre of the screen with an animation: they keep their size, and the focused one stays in the middle.

## M4 — Preferences UI

- [x] **PR-21 Prefs window scaffold.** Pages: General, Keybindings, Appearance, Blacklist, Modes. Welcome slides on first open, and an About section.
- [x] **PR-22 Keybindings page.** Capture-and-bind for every shortcut.
- [x] **PR-23 Modes page.** The default mode, plus overrides per workspace and monitor.
- [x] **PR-24 Blacklist page.** Add, remove and edit rules.
- [x] **PR-25 Appearance page.** Gaps, stack tabs, focus mode and the drop preview. The M5 features add their own rows.
- [x] **PR-70 Top bar button.** Sets the current screen's mode, and picks a window to stop or start tiling it. Its place in the top bar is a setting.

## M5 — Appearance overrides

- [ ] **PR-26 Remove minimum-size limitation.** Override apps' minimum sizes, per app, with its list on the Appearance page.
- [ ] **PR-27 Remove title bars.** Turn server-side decorations off, with a per-window opt-out and a switch on the Appearance page.
- [ ] **PR-28 Rounded corners.** On window actors, with a per-window opt-out and a switch on the Appearance page.

## M6 — Release prep

- [x] **PR-71 Rename to Parquet.** A name of its own, clear of GNOME's and of other tiling extensions'.
- [ ] **PR-32 Final review and refactor.** Structural cleanup, no behaviour changes.
- [ ] **PR-29 Code documentation.** Doc comments good enough that each file explains itself.
- [ ] **PR-30 README.** Install guide, development workflow, screenshots, GIFs, a keybinding cheatsheet and a comparison with similar extensions.
- [ ] **PR-31 EGO submission packaging.** Metadata polish, version 1.0.0.

---

## Post-1.0 / Backlog

Ideas to revisit late in 1.0 development or after release. Not committed scope yet: promote to a numbered PR when ready.

- **Floating window focus and movement.** The directional bindings also work on floating windows.
- **Floating window resize** from the keyboard.
- **Insertion anchor from a window that never enters the layout.** A dialog focused before its first frame can still become the anchor for another new window. Decide which rapid-spawn behaviour is wanted before changing it.
- **Side-aware resize.** Optionally, `Super+Ctrl+L` grows the right edge whichever side the window is on.
- **Keep drawn sizes exact when a move passes a sibling.** With gaps, PR-56 keeps tile sizes but a window can still change by a few pixels.
- **PR-55's refit over-fits by a few pixels.** Harmless; the bounds could use the real gap insets.
- **Firefox flashes when it resizes itself after being tiled.** Issue #47. Hiding the window again was tried and found worse than the flash.
- **A window moved to another monitor can be pulled back** by a resize still in flight. Seen only in a scenario, with slow clients.
- **A second window maximized at creation still flashes for a frame.** A `todo` case in `scenarios/spawn-flash.serial.test.ts`.
- **Honour reduced motion** in the extension's own animations.
- **Cycle the focus-mode strip's side from the keyboard.** `Super+Shift+E` cycles right, bottom, left, top, and the choice persists.
- **Focus mode: a focused window merged in without a move** (hot-plug, unlock) becomes a hidden thumbnail. Not reproduced.
- **CI workflow (was PR-60).** Type-check, lint and unit tests on every PR, and scenarios in an Arch container if the sandbox can run there. Deferred on 2026-12-08.
- **Move window to workspace/monitor (was PR-12).** Dropped on 2026-12-12: GNOME's own shortcuts already do this, and the extension re-tiles both ends.

---

## Changelog

_Update this section as PRs land — newest first._

- **2026-12-19 — PR-81 New windows open at their tile.** They play GNOME's open animation there at once, without waiting for their app to redraw; a maximized window also makes room for a new one at the quicker pace, and neighbours of a window that opens or closes ease more gently in the same 150ms.
- **2026-12-18 — PR-80 Quicker neighbours, smoother moves.** The layout makes room for a new window, or closes a gap, in 150ms with GNOME's open curve; moves, swaps and focus mode ease over 220ms on a smoother curve.
- **2026-12-17 — PR-79 Windows no longer flash during a keyboard move.** A moved window eases to its tile at once, without waiting for its app to answer.
- **2026-12-14 — PR-21 Welcome slides and About.** The basics, shown the first time Preferences opens and again from the General page, which also opens an About dialog.
- **2026-12-14 — PR-70 A button in the top bar.** It sets the screen's mode, picks a window to stop or start tiling, and opens Preferences.
- **2026-12-14 — PR-23 Each workspace and monitor can start in its own mode.** A default mode, picked from drawings of each, and overrides per workspace and monitor.
- **2026-12-14 — PR-25 An Appearance page.** Gaps, the stack tab bar, focus mode's sizes and side, and the drop preview's opacity.
- **2026-12-14 — PR-24 Window rules are edited in Preferences.** Never-tile and open-floating lists, with rules checked as they are typed.
- **2026-12-14 — PR-22 Shortcuts are set from the keyboard.** Press the new chord on its row; Backspace disables it, and a reset button restores the default.
- **2026-12-14 — PR-21 A Preferences window.** Its General page sets resizing, dropping, floating and logging; it speaks Brazilian Portuguese and British English.
- **2026-12-14 — PR-23 Screens can start in a layout mode.** A default, and overrides per workspace and monitor, set through the settings keys.
- **2026-12-14 — PR-72 New defaults.** `Super+Backspace` to float, Zoom and Steam's dialogs floating, and a larger focus-mode window with smaller thumbnails.
- **2026-12-14 — PR-71 The extension is now called Parquet.** New UUID, settings schema and log prefix; settings under the old name are not read.
- **2026-12-14 — PR-15 Tiling can be turned off.** `Shift+Super+T` scatters a screen's windows around the centre and leaves them there; pressing it again restores the layout.
- **2026-12-14 — PR-38 `Super+E` rotates the focused window** clockwise around its neighbour.
- **2026-12-14 — PR-63 Removing a blacklist rule tiles its windows again.** No need to reopen them.
- **2026-12-13 — PR-68 Animations in power-saver.** A new window slow to draw now stays hidden until it has drawn at its tile, up to 400ms. The workspace a window is sent away from closes its gap at once.
- **2026-12-13 — PR-67 Turning animations off turns them off.** The extension follows GNOME's animation setting alone; its own `animations-enabled` key is gone.
- **2026-12-13 — PR-69 Faster tests.** The scenario suite runs several sandboxed shells at once, about four minutes instead of eleven.
- **2026-12-12 — PR-66 Smoother dragging on fast displays.** The drop preview and drag-resizing update once per display frame.
- **2026-12-12 — PR-62 Windows left 1px off their tile** are put back.
- **2026-12-10 — PR-39 Window stacking.** Several windows can share one tile, with a bar of tabs. `Super+Shift+Alt+H/J/K/L` or a Ctrl-drop stacks a window; `Super+]` / `Super+[` or a tab click switches.
- **2026-12-10 — PR-57c Picking a thumbnail from the keyboard.** In focus mode, the focus shortcuts select thumbnails and `Enter` swaps one into the centre. A strip with too many thumbnails scrolls.
- **2026-12-09 — PR-57b Focus mode keeps going.** New windows, moved windows, maximizing, dialogs, workspace switches, unplugged monitors and unlocking no longer end focus mode.
- **2026-12-09 — PR-57a Focus mode with live thumbnails.** `Shift+Super+F` centres the focused window and shows the others as live thumbnails in a strip; clicking one swaps it in.
- **2026-12-09 — PR-65 Un-maximizing by hand animates straight to the tile.**
- **2026-12-09 — PR-54 New windows no longer flash at their own size before tiling.**
- **2026-12-08 — PR-48 No more flicker when windows are swapped, flipped or moved again mid-animation.**
- **2026-12-08 — PR-64 Scenario tests for drags, lock/unlock and auto-maximize.**
- **2026-12-08 — PR-35 Windows that need more room than their tile stay on their monitor, and windows moved by GNOME land where they were put.**
- **2026-12-08 — PR-59 Scenario tests on the sandboxed shell.**
- **2026-12-08 — PR-61 Moving a window back from another monitor puts it beside its neighbour again.**
- **2026-12-08 — PR-56 Moving a window past its neighbour keeps both sizes.**
- **2026-12-08 — PR-55 Windows no longer overlap after an orientation toggle or a swap.**
- **2026-12-08 — PR-58 Unit tests and lint.**
- **2026-12-07 — PR-36 Resizing stops at a neighbour's minimum size.**
- **2026-12-06 — PR-50 Windows that resize themselves are put back on their tile.**
- **2026-12-06 — PR-43 Un-maximized windows reach their tile as soon as the app answers.**
- **2026-12-06 — PR-45 A child window no longer un-maximizes its parent.**
- **2026-12-06 — PR-52, PR-53 Multi-monitor phantom tile, runaway loop and monitor flip-flop.**
- **2026-12-06 — PR-51 Window left translucent after a rapid spawn.** The extension now supports GNOME Shell 51.
- **2026-09-14 — PR-49 Window title rules** for the blacklist and float list.
- **2026-09-13 — PR-47 Shell-style window geometry transitions.**
- **2026-09-11 — PR-46 Float-by-default app list.** Listed apps (Calculator by default) now open floating.
- **2026-09-11 — PR-44 Centre and size windows on float.**
- **2026-09-11 — PR-37 Drag & focus interaction polish.**
- **2026-09-11 — PR-41 Layout survives screen lock/unlock.**
- **2026-09-10 — PR-42 Kept-maximized state per workspace and monitor.**
- **2026-09-10 — PR-33 Spawn placement & flash fix.**
