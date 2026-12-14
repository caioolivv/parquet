#!/usr/bin/env bash
# SPDX-License-Identifier: GPL-3.0-or-later
set -euo pipefail
HERE="$(cd "$(dirname "$0")/.." && pwd)"
UUID="parquet@caioolivv.github.io"
DEST="$HOME/.local/share/gnome-shell/extensions/$UUID"
npm --prefix "$HERE" run build
mkdir -p "$HERE/dist/schemas"
cp "$HERE/schemas/org.gnome.shell.extensions.parquet.gschema.xml" "$HERE/dist/schemas/"
glib-compile-schemas "$HERE/dist/schemas"
rm -rf "$DEST"
mkdir -p "$DEST"
cp "$HERE/metadata.json" "$DEST/"
cp -r "$HERE/dist/." "$DEST/"
echo "Installed to $DEST"
echo "Enable: gnome-extensions enable $UUID"
echo "Logs:   journalctl -f -o cat _COMM=gnome-shell"