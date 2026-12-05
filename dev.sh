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

export G_MESSAGES_DEBUG=all
export SHELL_DEBUG=all
export MUTTER_DEBUG_DUMMY_MODE_SPECS="${MUTTER_DEBUG_DUMMY_MODE_SPECS:-1600x1000}"

if [ "$(gnome-shell --version | awk '{print int($3)}')" -ge 49 ]; then
    MODE=--devkit
else
    MODE=--nested
fi
dbus-run-session gnome-shell $MODE --wayland 2>&1 | grep --line-buffered -i -E 'google-tasks|JS ERROR|Extension'
