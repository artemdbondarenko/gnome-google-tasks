#!/bin/sh
# Builds google-tasks@teppopgamer.shell-extension.zip (with compiled schemas).
#
# If credentials.json exists next to this script (it is git-ignored), its OAuth
# client ID and secret become the defaults of the client-id / client-secret
# settings in the built zip, so nothing has to be typed in preferences.
# Both Google's downloaded file ({"installed": {...}}) and a flat
# {"client_id": "...", "client_secret": "..."} are accepted.
set -e
cd "$(dirname "$0")"
OUT="google-tasks@teppopgamer.shell-extension.zip"
SCHEMA="org.gnome.shell.extensions.google-tasks.gschema.xml"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT INT TERM
cp -r metadata.json extension.js prefs.js stylesheet.css lib icons schemas "$TMP/"

if [ -f credentials.json ]; then
    python3 - credentials.json "$TMP/schemas/$SCHEMA" <<'PY'
import json, sys

creds_path, schema_path = sys.argv[1], sys.argv[2]
with open(creds_path, encoding='utf-8') as f:
    data = json.load(f)
creds = data.get('installed') or data.get('web') or data
client_id = (creds.get('client_id') or '').strip()
client_secret = (creds.get('client_secret') or '').strip()
if not client_id:
    sys.exit('credentials.json: client_id not found')

def gvariant_string(s):
    v = "'" + s.replace('\\', '\\\\').replace("'", "\\'") + "'"
    return v.replace('&', '&amp;').replace('<', '&lt;').replace('>', '&gt;')

with open(schema_path, encoding='utf-8') as f:
    schema = f.read()
for key, value in (('client-id', client_id), ('client-secret', client_secret)):
    old = f'<key name="{key}" type="s">\n      <default>\'\'</default>'
    if old not in schema:
        sys.exit(f'build.sh: default of {key} not found in the schema')
    schema = schema.replace(old, old.replace("''", gvariant_string(value)))
with open(schema_path, 'w', encoding='utf-8') as f:
    f.write(schema)
print('Using OAuth client from credentials.json')
PY
fi

glib-compile-schemas --strict "$TMP/schemas"
rm -f "$OUT"
(cd "$TMP" && zip -qr - .) > "$OUT"
echo "Built $OUT"
