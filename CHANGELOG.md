# Changelog

What changed for people using Parquet, newest first. Planning lives on GitHub: the
[issues](https://github.com/caioolivv/parquet/issues), the
[`1.0`](https://github.com/caioolivv/parquet/milestone/7) and
[`Post-1.0`](https://github.com/caioolivv/parquet/milestone/5) milestones, and the
[Parquet 1.0 project](https://github.com/users/caioolivv/projects/2), whose order
is the plan. Versions follow semantic versioning and stay in `0.x` until the
first release on extensions.gnome.org, `1.0.0`; each one is a
[GitHub Release](https://github.com/caioolivv/parquet/releases) with the packed
extension. Entries until 2026-12-19 name the item of the old `ROADMAP.md`
(PR-NN), which git history keeps.

## Unreleased

- **2027-01-01 — #297 Keep picture-in-picture windows on top.** Two new switches on the General page, both off at first, keep picture-in-picture windows above the others and show them on every workspace, so no second extension is needed for it.
- **2026-12-31 — #271 Thin gap between some windows and the focus border.** At fractional scales such as 150% or 166%, the focus border now covers one screen pixel of the window's edge, so no line of wallpaper shows between them.
- **2026-12-31 — #258 GNOME's automatic maximizing and edge tiling.** Both are off while Parquet is on, so large new windows no longer open maximized and dragging a window to a screen edge no longer maximizes or half-tiles it; turning Parquet off puts them back as they were.

## 1.1.0 — 2026-12-31

- **2026-12-31 — #264 Border on dialogs with no parent.** An extension's preferences opened from Extension Manager now have the focus border too.
- **2026-12-30 — #277 Order and title the preferences like GNOME's own.** Shortcuts is now the last page, titles are capitalized as GNOME does, and the top bar setting and the rules' restore button read "Show Button" and "Restore Defaults".
- **2026-12-30 — #283 Slow windows during quick shortcuts.** With an app that is slow to redraw, swapping windows in quick succession no longer shows one far too narrow, or on a tile it has already left, for a moment, and a stack's bar stays as wide as its window while quick resizes overlap.
- **2026-12-30 — #263 A main menu in Preferences.** The welcome slides and About moved from the bottom of the General page to a menu in the header bar, reachable from every page and with F10. The window opens narrower, with shorter page titles in Portuguese, Spanish and French.
- **2026-12-30 — #273 Drag from a screen with tiling off onto focus mode.** The window now floats where it is dropped, as it does on a screen that tiles, instead of joining the thumbnails. Hold Ctrl to have it join them.
- **2026-12-29 — #92 Keyboard resize for floating windows.** The resize shortcuts make a floating window wider, narrower, taller or shorter around its center, held to keep going, down to its minimum size and up to its maximum or the screen. They too do nothing with tiling off.
- **2026-12-29 — #91 Directional focus and movement for floating windows.** The focus shortcuts go from a floating window to the tile in that direction, and the move shortcuts move it a step at a time, held to keep going, and from the screen edge onto the next monitor. With tiling off, neither does anything, for any window.
- **2026-12-29 — #261 Resize one window at a time with animations off.** With GNOME's animations off, dragging a window's edge no longer resizes the windows beside it as you drag; they take their new size once, when you let go.
- **2026-12-29 — #264 Border on child windows.** A focused window that belongs to another one, such as an extension's preferences, has the focus border; dialogs attached to their parent, menus and pop-ups do not.
- **2026-12-29 — #109 Center windows that cannot fill their tile.** A window whose app limits it to less than its tile, such as a small fixed-size window or a Windows app in Wine, now sits in the middle of the tile instead of its top-left corner. In a stack it is centered below the tab bar, which stays as wide as the tile.

## 1.0.0 — 2026-12-29

- **2026-12-29 — First stable release.** The extension is the same as 0.5.0; the README is now written for users, with recordings of each feature (#89).

## 0.5.0 — 2026-12-23

- **2026-12-23 — #238 Reset saved window sizes.** The General preferences have a button that forgets the size saved for each app, so a wrong one no longer means deleting a file by hand.
- **2026-12-23 — #250 Move whole stacks with the pointer.** Drag any tab or the tab bar to move the entire stack, swap with another tile, or join another stack with Ctrl.
- **2026-12-23 — #251 Float a window with the pointer.** Drop a tiled window with Alt held to float it where it is, or check Float in the menu a right-click on its title bar opens.
- **2026-12-23 — #234 Border on windows that open floating.** A window that an "Open floating" rule floats as it opens has its focus border at once, not only after the focus leaves and comes back.
- **2026-12-23 — #233 Even thumbnail spacing.** Focus mode's thumbnails stay the same distance apart whatever the gap between windows is, so a wide gap no longer spreads them along the strip.
- **2026-12-23 — #236 One window rule.** "Never tile" is gone: its entries move to "Open floating", and adding or removing a rule now floats or tiles the windows already open.
- **2026-12-22 — #237 Floating windows stay centered.** Floating a window that cannot be as small as its floating size, such as GNOME Calendar, now centers it instead of leaving it low or to the right.
- **2026-12-22 — #241 Less rounded thumbnails.** Focus mode's thumbnails have smaller corners, which suit their wide and tall shapes better.
- **2026-12-22 — #240 Stack tabs stay in place.** Switching between the windows of a stack no longer makes the tabs jump out of the bar and slide back when the apps' windows have different invisible margins.

## 0.4.0 — 2026-12-22

- **2026-12-22 — #209 Stack bar with a dialog open.** A stack's tab bar stays highlighted while you work in a dialog of the window it shows, instead of dimming.
- **2026-12-22 — #180 Never-tile rules float the window.** A window that a new never-tile rule takes out of the layout now moves as if floated by hand, centered at its own size and on top, in tiling and in focus mode. It used to stay at its tile's size under its neighbors.
- **2026-12-22 — #218 Focus border while a window closes.** Closing or switching windows in a stack keeps the focus border visible, even during a resize. In focus mode the border stays attached to the next window, transparent while it grows from its thumbnail.
- **2026-12-22 — #206 Stack bar entrance.** When a window joins a one-window tile, the new tab bar now fades in as the window starts sliding into place, also in apps that redraw slowly, instead of arriving fully drawn from under the top bar.
- **2026-12-22 — #153 Spanish and French translations.** Parquet now speaks Spanish and French.
- **2026-12-22 — #213 Stack bar through moves.** A stack's tab bar now stays in place above its window through a move, a swap and a rotation, without stretching or fading out and back.
- **2026-12-22 — #157 Small and scaled displays.** A stack's tab bar is 36px tall instead of 34, which removes a thin dark line under it at 125% scaling, and tabs now keep at least 160px so their titles stay readable, scrolling sooner.
- **2026-12-22 — #116 Smooth held resize.** Holding a resize shortcut now resizes continuously from the first step until you let go, with no key-repeat pause; a tap still moves one step.
- **2026-12-22 — #80 A window of its own to pick rules.** "Pick a Window…" now opens a small window, not a system dialog, to tile a window normally, open it floating or never tile it, for the whole app or only that title. Opening floating also floats the picked window at once.
- **2026-12-22 — #190 Pick a window from the preferences.** The Window Rules page has a "Pick a Window…" button: the preferences step aside for the pick and come back when you apply, cancel or press Escape, also with the top-bar button hidden.
- **2026-12-22 — #191 Fewer settings.** Nine settings are gone and now always use their default: the height of a stack's tab bar, resize step, drop zone edges, drop preview opacity, centering and default size of floated windows, and the top bar button's section, position and Top Bar Organizer switch. The button starts on the right, and an extension that sorts the top bar can move it.
- **2026-12-22 — #196 Focus border and stack bar survive closing a window.** Closing the focused window now keeps the focus border on the next window and the tab bar visible on the remaining stack.
- **2026-12-22 — #104 Focus thumbnails keep window proportions.** Focus mode keeps each hidden window at its own size and fits its thumbnail into a square slot.
- **2026-12-22 — #205 Refused layout changes.** The focused window shakes briefly when a move, stack, swap, rotate or drop cannot fit, or a resize shortcut is at its limit, unless animations are off.
- **2026-12-21 — #146 Modes illustration layout.** The introduction now shows evenly spaced tiles, distinct overlapping windows, and tidy focus thumbnails.
- **2026-12-21 — #204 Move and stack shortcuts.** Moving a stacked window carries the whole stack, while the stack shortcut takes the focused window out into its own tile beside the stack.
- **2026-12-21 — #81 Overview strip animations.** Focus mode thumbnails and stack bars fade out as the overview opens and back in as it closes.
- **2026-12-21 — #202 Stack bar is no longer wiped.** A tab that was fading in when the stack was moved or resized stayed invisible; tabs now always finish fading in.
- **2026-12-21 — #203 Stack bar follows focus again.** A resize during a focus change could leave the tabs half dimmed while their window had focus, or half bright while it didn't; they now always settle at the right brightness.

- **2026-12-21 — #198 Stacked windows in focus mode.** Every window of a stack is a thumbnail in focus mode, not only the one the stack shows; focusing one centers it and makes it the stack's shown window when the mode ends.

- **2026-12-21 — #197 Focus border waits for slow windows.** A new window whose app is slow to draw no longer shows an empty focus border first; the border appears with the window.

- **2026-12-21 — #105 Stack bar fades in after the overview.** Coming back from the overview, a stack's tab bar fades in instead of appearing all at once.

- **2026-12-21 — #105 Stack bar fits its window while it resizes.** While a window waits for its app to take a new size, its tab bar is as wide as the window is, not as the new tile, so it no longer sticks out past it.

- **2026-12-21 — #145 Focus mode fills the space beside the thumbnails.** The focused window now takes all the room the thumbnail strip leaves, inset by the outer gap like a window alone in its tile; the "Size of the centered window" setting is gone.
- **2026-12-21 — #79 Float from focus mode.** Super+Backspace now floats the focused window in focus mode: it is centered above the window that takes the center and leaves the thumbnail strip; floating it again brings it back as the centered window.
- **2026-12-21 — #105 Stack bar follows its window.** When a stack's tile moves or resizes, its tab bar moves and resizes with the window frame by frame, instead of jumping to the final tile first.

## 0.3.0 — 2026-12-21

- **2026-12-21 — #82 Focused-window border.** The focused window has a 3px border in GNOME's accent colour that moves with it through every animation; none on a maximized or full-screen window, and a switch on the Appearance page turns it off.
- **2026-12-21 — #184 Keep the normal pointer while picking a window.** "Pick a window…" no longer turns the pointer into a crosshair; the outline on the window under it shows what a click picks.
- **2026-12-21 — #78 Hidden windows stay hidden in the workspace slide.** Switching workspaces no longer draws a stack's hidden windows, or the windows behind focus mode's thumbnails, over the shown ones while the workspaces slide.

## 0.2.0 — 2026-12-21

- **2026-12-21 — #107 Layouts survive another extension being turned off.** When GNOME briefly turns Parquet off and on because an extension enabled before it was disabled or uninstalled, or the screen locked with one there, each screen keeps its mode, splits, stacks, floating windows, focus mode and maximized windows. Turning Parquet itself off and on still starts afresh.
- **2026-12-21 — #77 A never-tile rule shows the windows focus mode or a stack had hidden.** Windows behind a focus-mode thumbnail or under a stack's tab are shown again when a rule stops tiling them, and windows released from focus mode return to the size and place their tiles had.
- **2026-12-21 — #150 The window picker shows a crosshair.** The pointer turns into a crosshair while the top bar button waits for a click, and back to the arrow when the pick ends.
- **2026-12-21 — #160 A window dragged out of floating forgets where it was centered.** Floated again later and moved there, it now re-tiles from where it is rather than from where it was dropped.

## 0.1.0 — 2026-12-19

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
