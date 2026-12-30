#!/usr/bin/env bash
# SPDX-License-Identifier: GPL-3.0-or-later
# Builds the extension as it ships: staged in build/pack/<uuid>/ and zipped
# to build/parquet-<version>.zip, the file uploaded to extensions.gnome.org.
# The version is package.json's, written to metadata.json as `version-name`
# (what users see); `version` is left out, since EGO sets it on upload.
set -euo pipefail
HERE="$(cd "$(dirname "$0")/.." && pwd)"
UUID="parquet@caioolivv.github.io"
STAGE="$HERE/build/pack/$UUID"
VERSION="$(node -p "require('$HERE/package.json').version")"

# tsc never deletes the output of a removed module: start from an empty dist/.
rm -rf "$HERE/dist"
npm --prefix "$HERE" run --silent build
rm -rf "$STAGE"
mkdir -p "$STAGE/schemas"
node -e '
  const fs = require("fs");
  const [src, dest, version] = process.argv.slice(1);
  // EGO: 1-16 letters, digits, spaces and periods, at least one letter or digit.
  if (!/^(?!^[. ]+$)[a-zA-Z0-9 .]{1,16}$/.test(version)) {
    console.error(`version "${version}" is not a valid version-name`);
    process.exit(1);
  }
  const meta = JSON.parse(fs.readFileSync(src, "utf8"));
  delete meta.version;
  meta["version-name"] = version;
  fs.writeFileSync(dest, JSON.stringify(meta, null, 2) + "\n");
' "$HERE/metadata.json" "$STAGE/metadata.json" "$VERSION"
cp "$HERE/schemas/org.gnome.shell.extensions.parquet.gschema.xml" "$STAGE/schemas/"
glib-compile-schemas "$STAGE/schemas"
cp -r "$HERE/LICENSE" "$HERE/icons" "$HERE/illustrations" "$STAGE/"
cp -r "$HERE/dist/." "$STAGE/"
for po in "$HERE"/po/*.po; do
  lang="$(basename "$po" .po)"
  mkdir -p "$STAGE/locale/$lang/LC_MESSAGES"
  msgfmt --check -o "$STAGE/locale/$lang/LC_MESSAGES/$UUID.mo" "$po"
done

ZIP="$HERE/build/parquet-$VERSION.zip"
rm -f "$ZIP"
# GNOME compiles the schema when it installs a zip; build/pack/ keeps its own
# for install.sh and the scenarios, which use that folder as it is.
(cd "$STAGE" && zip -qr "$ZIP" . -x schemas/gschemas.compiled)
echo "$ZIP"
