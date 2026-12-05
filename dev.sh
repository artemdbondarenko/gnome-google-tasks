#!/bin/sh
# Quick test loop without logging out: build, install, and start a nested
# GNOME Shell window with the new code. Close the window to stop it.
#
#   sh dev.sh          # build + install + nested shell
#   sh dev.sh prefs    # build + install + open preferences only (no relogin needed)
#
# GNOME 49+ needs the devkit viewer: `sudo apt install mutter-dev-bin`
# (Ubuntu/Debian) or `mutter-devkit` (Fedora/Arch).
set -e
cd "$(dirname "$0")"
UUID="google-tasks@teppopgamer"

sh build.sh
gnome-extensions install --force "$UUID.shell-extension.zip"

if [ "$1" = "prefs" ]; then
    gnome-extensions prefs "$UUID"
    exit 0
fi

# The nested shell gets its own D-Bus, so it can't reach the keyring.
# Copy the refresh token into a private temp file for it (removed on exit).
# $XDG_RUNTIME_DIR is a per-user tmpfs (0700) wiped at logout, so the token
# doesn't outlive the session even if this script is killed before cleanup.
TOKEN_FILE="$(mktemp -p "${XDG_RUNTIME_DIR:-/tmp}" gtasks-token.XXXXXX)"
chmod 600 "$TOKEN_FILE"
trap 'rm -f "$TOKEN_FILE"' EXIT
trap 'exit 130' INT TERM
python3 - "$TOKEN_FILE" <<'PY' || echo "dev.sh: no token in the keyring, sign in from preferences first"
import sys, gi
gi.require_version('Secret', '1')
from gi.repository import Secret
schema = Secret.Schema.new('org.gnome.shell.extensions.google-tasks', Secret.SchemaFlags.NONE,
                           {'account': Secret.SchemaAttributeType.STRING})
token = Secret.password_lookup_sync(schema, {'account': 'default'}, None)
if not token:
    sys.exit(1)
open(sys.argv[1], 'w').write(token)
PY
export GTASKS_DEV_TOKEN_FILE="$TOKEN_FILE"

export G_MESSAGES_DEBUG=all
export SHELL_DEBUG=all
export MUTTER_DEBUG_DUMMY_MODE_SPECS="${MUTTER_DEBUG_DUMMY_MODE_SPECS:-1600x1000}"

if [ "$(gnome-shell --version | awk '{print int($3)}')" -ge 49 ]; then
    MODE=--devkit
else
    MODE=--nested
fi
dbus-run-session gnome-shell $MODE --wayland 2>&1 | grep --line-buffered -i -E 'google-tasks|JS ERROR|Extension' || true
