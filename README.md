# Parquet

A tiling extension for GNOME Shell: windows on each workspace and monitor are
laid out in a binary split tree, with keyboard focus, swap, move and resize,
drag-to-move and drag-to-resize, gaps, floating windows and a focus mode.

Supported shell versions are listed in [metadata.json](metadata.json). Build,
install and testing instructions are in [CLAUDE.md](CLAUDE.md), and the
changelog is [CHANGELOG.md](CHANGELOG.md).

Notes for extensions.gnome.org reviewers are in
[docs/ego-review.md](docs/ego-review.md).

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
