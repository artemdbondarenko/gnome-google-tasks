#!/bin/sh
# Builds google-tasks@teppopgamer.shell-extension.zip (with compiled schemas).
set -e
cd "$(dirname "$0")"
OUT="google-tasks@teppopgamer.shell-extension.zip"
TMP="$(mktemp -d)"
cp -r metadata.json extension.js prefs.js stylesheet.css lib icons schemas "$TMP/"
glib-compile-schemas "$TMP/schemas"
rm -f "$OUT"
(cd "$TMP" && zip -qr - .) > "$OUT"
rm -rf "$TMP"
echo "Built $OUT"
