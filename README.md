# Parquet

A tiling extension for GNOME Shell: windows on each workspace and monitor are
laid out in a binary split tree, with keyboard focus, swap, move and resize,
drag-to-move and drag-to-resize, gaps, floating windows and a focus mode.

Supported shell versions are listed in [metadata.json](metadata.json). Build,
install and testing instructions are in [CLAUDE.md](CLAUDE.md), and the
changelog is [CHANGELOG.md](CHANGELOG.md).

## Notes for reviewers

- **`unlock-dialog` in `session-modes`.** The shell disables an extension that
  does not list the current session mode and enables it afresh on leaving it,
  so without `unlock-dialog` every lock would lose the modes, layouts and
  floats the user set up. While locked Parquet handles no input: its
  keybindings are registered for the normal action mode only, and locking ends
  focus mode, removes the top-bar button and drops any window pick, which are
  the only places it holds a keyboard or pointer grab, and layout work,
  including the handling of moved windows, waits until the session is unlocked
  ([src/shell/LockGuard.ts](src/shell/LockGuard.ts)).
- **The window-rules program.** GTK cannot be loaded into the shell, so the
  window that asks what to do with a picked window is a GTK4 program of the
  extension's own, `ruleWindow.js`, run as `gjs -m` with `Gio.Subprocess`. It
  runs only while that window is open. The shell writes the app's name, the
  window's title and the choices to offer to its standard input, and reads two
  words back from its output, which it checks against what it offered before
  writing the rule. The process is killed when the picked window closes, on
  lock and on disable
  ([src/shell/RuleWindowProcess.ts](src/shell/RuleWindowProcess.ts)).
- **State file.** The size each app opens its windows at is kept in
  `app-sizes.json` under `GLib.get_user_state_dir()`, in a `parquet` folder
  (mode 0700). It is a JSON object from an app's identifier (its Flatpak or
  GTK application id, or its window class) to a width and height, plus a
  `lateDialogs` flag for an app whose dialogs name their parent late, and at
  most 200 apps are kept. It is read and written asynchronously, one write at
  a time, and synchronously once when the extension is disabled, to save what
  changed since the last write
  ([src/placement/SpawnPresize.ts](src/placement/SpawnPresize.ts)).
- **State kept across a re-enable.** When an extension enabled before Parquet
  is disabled or uninstalled, or the screen locks with a `user`-only one
  there, the shell turns Parquet off and straight back on in the same call.
  During that `disable()` the shell still reports Parquet `ACTIVE`; a disable
  for good reads `DEACTIVATING`. Only then, `disable()` keeps a plain-data copy
  of the layout on the `Extension` object: window stable-sequence numbers,
  workspace and monitor indices, rects and mode names, with no GObject,
  window or actor reference. It still tears down everything else. The next
  `enable()` takes the copy and clears it, and ignores it if it is over 2
  seconds old ([src/extension.ts](src/extension.ts)).
- **Shell privates.** Each is read only in
  [src/shell/ShellPrivate.ts](src/shell/ShellPrivate.ts). They are guarded,
  so a shell without them leaves the extension working:
  - `PopupImageMenuItem._ornamentIcon` (`js/ui/popupMenu.js`), to put a menu
    item's dot before its label;
  - `Main.wm._skippedActors`, `_resizePending` and `_sizeChangeWindowDone`
    (`js/ui/windowManager.js`), to withdraw a skipped effect and end a
    size-change effect the shell prepared and never started;
  - `MonitorGroup._workspaceGroups` and `WorkspaceGroup._monitor`
    (`js/ui/workspaceAnimation.js`), to draw thumbnails in the workspace-switch
    slide, and to hide the clones of hidden windows there.
- **Debug hooks.** `debugSnapshot`, `debugWork` and `debugAnimations` on the
  extension object only read state, for the scenario tests. They change
  nothing, and the extension itself never calls them.

## Acknowledgements

- [Rounded Window Corners](https://github.com/ztrahmet/rounded-window-corners)
  (GPL-3.0-or-later): focus mode's thumbnails stay sharp at fractional scales
  thanks to the approach of its sharp mode, re-implemented in
  [src/ui/RoundedClip.ts](src/ui/RoundedClip.ts).
- [MosaicWM](https://github.com/CleoMenezesJr/MosaicWM): its miniatures
  inspired focus mode's thumbnails.

## License

Copyright (C) 2026 Caio Lima de Oliveira

This program is free software: you can redistribute it and/or modify it under
the terms of the GNU General Public License as published by the Free Software
Foundation, either version 3 of the License, or (at your option) any later
version.

This program is distributed in the hope that it will be useful, but WITHOUT
ANY WARRANTY; without even the implied warranty of MERCHANTABILITY or FITNESS
FOR A PARTICULAR PURPOSE. See the [GNU General Public License](LICENSE) for
more details.

SPDX-License-Identifier: GPL-3.0-or-later
