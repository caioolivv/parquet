#!/usr/bin/env bash
# SPDX-License-Identifier: GPL-3.0-or-later
# Packs the extension (scripts/pack.sh) and installs what was packed.
set -euo pipefail
HERE="$(cd "$(dirname "$0")/.." && pwd)"
UUID="parquet@caioolivv.github.io"
DEST="$HOME/.local/share/gnome-shell/extensions/$UUID"
"$HERE/scripts/pack.sh" >/dev/null
rm -rf "$DEST"
mkdir -p "$DEST"
cp -r "$HERE/build/pack/$UUID/." "$DEST/"
echo "Installed to $DEST"
echo "Enable: gnome-extensions enable $UUID"
echo "Logs:   journalctl -f -o cat _COMM=gnome-shell"
