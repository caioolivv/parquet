# Parquet

[![Stars](https://img.shields.io/github/stars/caioolivv/parquet?style=flat&logo=github)](https://github.com/caioolivv/parquet/stargazers)
[![Latest release](https://img.shields.io/github/v/release/caioolivv/parquet?include_prereleases&label=release)](https://github.com/caioolivv/parquet/releases)
[![GNOME 50 and 51](https://img.shields.io/badge/GNOME-50%20%7C%2051-4A86CF?logo=gnome&logoColor=white)](#gnome-versions)
[![Build](https://img.shields.io/github/actions/workflow/status/caioolivv/parquet/package.yml?branch=main)](https://github.com/caioolivv/parquet/actions/workflows/package.yml)
[![License: GPL-3.0-or-later](https://img.shields.io/badge/license-GPL--3.0--or--later-blue)](LICENSE)

Parquet arranges your windows side by side on GNOME, so nothing is hidden and
nothing overlaps.

![Four windows open one after another and share the screen, then two of them become tabs of one tile](docs/images/tiling.webp)

A new window splits the space of the focused one, and closing a window gives
its space back. Every workspace and monitor has its own layout, and most
things work from the keyboard or the mouse.

## Install

Parquet needs [GNOME Shell 50 or 51](#gnome-versions) and nothing besides what
comes with GNOME. For now it is installed by hand, from a release or from the
source.

### From a release

1. Download `parquet-<version>.zip` from the
   [latest release](https://github.com/caioolivv/parquet/releases).
2. Install it, from the folder you saved it in:

   ```bash
   gnome-extensions install --force parquet-*.zip
   ```

3. Log out and back in, then turn it on:

   ```bash
   gnome-extensions enable parquet@caioolivv.github.io
   ```

To update, do the same with the new version.

### From the source

This builds the newest code, which may be ahead of the last release. It needs a
few tools:

| Tool | What it is for |
| --- | --- |
| Git | getting the source |
| Node.js 26 and npm | compiling the TypeScript |
| gettext (`msgfmt`) | compiling the translations |
| GLib's tools (`glib-compile-schemas`) | compiling the settings |
| zip | packing the extension |

<details>
<summary>Packages on Arch, Fedora, Debian and Ubuntu</summary>

```bash
# Arch
sudo pacman -S --needed git nodejs npm gettext glib2 zip
# Fedora
sudo dnf install git nodejs npm gettext glib2-devel zip
# Debian and Ubuntu
sudo apt install git nodejs npm gettext libglib2.0-bin zip
```

If your distribution has an older Node.js, get version 26 from
[nodejs.org](https://nodejs.org).

</details>

```bash
git clone https://github.com/caioolivv/parquet.git
cd parquet
npm ci
./scripts/install.sh
```

Then log out and back in, and turn it on as above. To update, run `git pull`
and the last two commands again.

A short tour of the shortcuts opens the first time you open Parquet's
preferences.

While Parquet is on, GNOME's automatic maximizing of large new windows and its
edge tiling are off; turning Parquet off puts them back. If you removed it
while logged out, reset both by hand:

```bash
gsettings reset org.gnome.mutter auto-maximize
gsettings reset org.gnome.mutter edge-tiling
```

## What it does

### Move and resize

![A window swaps places with its neighbor, moves across the screen and is resized](docs/images/moving.webp)

Swap a window with its neighbor, move it somewhere else in the layout, or
resize it.

![With the mouse, a window is dropped on another to swap them, another is dropped at the top of a tile to split it, and the border between two windows is dragged](docs/images/moving-mouse.webp)

With the mouse, drag a window onto another to swap them, or near a tile's edge
to split that tile. Drag the border between two windows to resize both.

### Stack

![Three windows share one tile, with a tab for each](docs/images/stacking.webp)

Several windows can share one tile, with a tab for each. Shortcuts send a window
to the tile beside it and switch between the tabs.

![With the mouse, two windows are dropped on a third to share its tile, the tabs are clicked, and one window is dragged out again](docs/images/stacking-mouse.webp)

With the mouse, hold <kbd>Ctrl</kbd> while you drop a window in the middle of a
tile. Click a tab to show its window, and drag the window away to take it out.
Drag a tab to move the whole stack.

### Float

![The calendar leaves the layout, floats above the other windows, and goes back to its tile](docs/images/floating.webp)

Take a window out of the layout and it floats above the others; the same
shortcut puts it back. A window rule keeps an app, or one of its windows,
floating every time.

With the mouse, hold <kbd>Alt</kbd> while you drop a window, or right-click its
title bar and check **Float**.

### Focus mode

![One window fills the middle of the screen and the others become thumbnails at its side](docs/images/focus-mode.webp)

One window takes the screen and the others wait beside it as live thumbnails.
Pick one with the keyboard to bring it to the middle.

![With the mouse, thumbnails are clicked one after another, and each window grows into the middle](docs/images/focus-mode-mouse.webp)

With the mouse, click a thumbnail.

### Make it yours

The preferences set the gaps, the border around the focused window, the window
rules, the mode each workspace and monitor starts in (tiling, no tiling or focus
mode), and the shortcuts.

Parquet's button in the top bar sets the mode of the current screen. With
**Pick a Window…** in its menu, click a window and choose whether it, or its
whole app, tiles or opens floating. The preferences can hide the button.

## Shortcuts

All of them can be changed in the preferences.

<details>
<summary>Default shortcuts</summary>

| Shortcut | What it does |
| --- | --- |
| <kbd>Super</kbd> + <kbd>H</kbd> <kbd>J</kbd> <kbd>K</kbd> <kbd>L</kbd> | Focus the window to the left, below, above or to the right |
| <kbd>Super</kbd> + <kbd>Shift</kbd> + <kbd>H</kbd> <kbd>J</kbd> <kbd>K</kbd> <kbd>L</kbd> | Swap with the window on that side |
| <kbd>Super</kbd> + <kbd>Alt</kbd> + <kbd>H</kbd> <kbd>J</kbd> <kbd>K</kbd> <kbd>L</kbd> | Move the window, or its whole stack, that way |
| <kbd>Super</kbd> + <kbd>Ctrl</kbd> + <kbd>H</kbd> <kbd>J</kbd> <kbd>K</kbd> <kbd>L</kbd> | Resize: narrower, taller, shorter, wider |
| <kbd>Super</kbd> + <kbd>E</kbd> | Rotate around the neighboring window |
| <kbd>Super</kbd> + <kbd>Alt</kbd> + <kbd>Shift</kbd> + <kbd>H</kbd> <kbd>J</kbd> <kbd>K</kbd> <kbd>L</kbd> | Stack with the tile on that side, or leave the stack that way |
| <kbd>Super</kbd> + <kbd>]</kbd> and <kbd>Super</kbd> + <kbd>[</kbd> | Next and previous window of the stack |
| <kbd>Super</kbd> + <kbd>Backspace</kbd> | Float or tile the window |
| <kbd>Super</kbd> + <kbd>Shift</kbd> + <kbd>F</kbd> | Turn focus mode on or off |
| <kbd>Super</kbd> + <kbd>Shift</kbd> + <kbd>T</kbd> | Turn tiling off or on |

In focus mode, the focus shortcuts select a thumbnail, <kbd>Enter</kbd> opens
it and <kbd>Esc</kbd> cancels.

</details>

## GNOME versions

| GNOME | Status |
| --- | --- |
| 51 | Supported. Parquet is developed and tested on it. |
| 50 | Should work, but has not been tested on a GNOME 50 desktop yet. |
| 49 and older | Not supported. |

## Translations

Parquet follows your desktop's language.

| Language | Status |
| --- | --- |
| English (American and British) | Complete |
| Brazilian Portuguese | Complete |
| Spanish | Complete, machine-translated, needs a review |
| French | Complete, machine-translated, needs a review |

If you speak Spanish or French, corrections are very welcome. To add a
language, copy `po/parquet@caioolivv.github.io.pot` to `po/<language>.po`, fill
it in and open a pull request.

## Contributing

Bug reports and ideas are welcome as
[issues](https://github.com/caioolivv/parquet/issues). For a bug, say which
GNOME version and app you use and how to make it happen. Please open an issue
before a pull request, so we can agree on what it should do. [Translations](#translations)
can go straight to a pull request.

## Development

- [CLAUDE.md](CLAUDE.md): building, testing and how work is planned.
- [docs/architecture.md](docs/architecture.md) and
  [docs/style.md](docs/style.md): how the code is organized and written.
- [docs/ego-review.md](docs/ego-review.md): notes for extensions.gnome.org
  reviewers.
- [CHANGELOG.md](CHANGELOG.md): what changed in each version.

### Use of AI tools

Most of Parquet's code, tests and documentation is written with AI tools,
mainly Claude Code. The maintainer decides what it does and how it behaves,
tries the changes and approves what users see.

## Acknowledgements

- [Pop Shell](https://github.com/pop-os/shell): the tiling extension that
  inspired Parquet, and a reference for how tiling can work on GNOME.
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
