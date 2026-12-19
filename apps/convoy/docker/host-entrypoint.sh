#!/bin/sh
# Starts the virtual display, then Convoy on it. Convoy exiting ends the
# container, so the restart policy brings both back together.
set -eu

rm -f /tmp/.X99-lock /tmp/.X11-unix/X99
Xvfb :99 -screen 0 1600x1000x24 -nolisten tcp &
for _ in 1 2 3 4 5 6 7 8 9 10; do
  [ -e /tmp/.X11-unix/X99 ] && break
  sleep 0.5
done

exec dbus-run-session -- convoy --headless "$@"
