#!/bin/bash
# firefox.sh <address of the page>. Runs as the image's own user, in a container without capabilities.
set -eu
mkdir -p /tmp/profile /tmp/run
chmod 700 /tmp/run
cp /rig-browser/firefox.user.js /tmp/profile/user.js
export XDG_RUNTIME_DIR=/tmp/run DISPLAY=:99
# Without a sound device the audio clock does not run.
pulseaudio --daemonize=yes --exit-idle-time=-1 -n \
  -L 'module-null-sink sink_name=empty rate=48000' -L module-native-protocol-unix
Xvfb "$DISPLAY" -screen 0 1400x1100x24 -nolisten tcp &
for _ in $(seq 50); do [ -S /tmp/.X11-unix/X99 ] && break; sleep 0.1; done
exec firefox --no-remote --profile /tmp/profile --width 1280 --height 1000 "$1"
