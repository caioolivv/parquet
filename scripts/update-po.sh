#!/usr/bin/env bash
# SPDX-License-Identifier: GPL-3.0-or-later
# Extracts the translatable strings into po/parquet@caioolivv.github.io.pot and
# merges them into every po/*.po. Run after adding or changing a string,
# then translate what msgmerge marks fuzzy or leaves empty.
set -euo pipefail
HERE="$(cd "$(dirname "$0")/.." && pwd)"
DOMAIN="parquet@caioolivv.github.io"
cd "$HERE"
find src -name '*.ts' ! -name '*.d.ts' | sort | xgettext \
  --files-from=- --language=TypeScript --from-code=UTF-8 \
  --keyword=_ --keyword=N_ --keyword=ngettext:1,2 \
  --add-comments=Translators: --package-name="$DOMAIN" \
  --output="po/$DOMAIN.pot"
for po in po/*.po; do
  [ -e "$po" ] || continue
  msgmerge --quiet --update --backup=none "$po" "po/$DOMAIN.pot"
done
echo "Updated po/$DOMAIN.pot"
