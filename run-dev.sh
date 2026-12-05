#!/bin/bash
# Run a development instance on port 7791 with its own state directory,
# leaving a live service on 7790 untouched.
# Configure PLUG_CONSOLE_BIND, PLUG_CONSOLE_HOSTS, and PLUG_CONSOLE_ALLOW_LOGINS
# in the environment if exposing over Tailscale.
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
PORT="${PLUG_CONSOLE_PORT:-7791}"
STATE_DIR="${PLUG_CONSOLE_STATE:-/tmp/plug-console-dev-state}"

pid=$(ss -ltnp 2>/dev/null | awk -v p=":${PORT} " '$0 ~ p {match($0,/pid=[0-9]+/); print substr($0,RSTART+4,RLENGTH-4); exit}')
[ -n "$pid" ] && kill "$pid" && sleep 1
mkdir -p "$STATE_DIR"
cp -n "$SCRIPT_DIR/state/projects.json" "$STATE_DIR/" 2>/dev/null || true
cd "$SCRIPT_DIR"
PLUG_CONSOLE_ME="${PLUG_CONSOLE_ME:-}" \
  PLUG_CONSOLE_BIND="${PLUG_CONSOLE_BIND:-127.0.0.1}" \
  PLUG_CONSOLE_PORT="$PORT" \
  PLUG_CONSOLE_ALLOW_LOGINS="${PLUG_CONSOLE_ALLOW_LOGINS:-}" \
  PLUG_CONSOLE_HOSTS="${PLUG_CONSOLE_HOSTS:-}" \
  PLUG_CONSOLE_STATE="$STATE_DIR" \
  setsid nohup python3 -I server.py > /tmp/plug-console-dev.log 2>&1 < /dev/null &
