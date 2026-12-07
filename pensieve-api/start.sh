#!/bin/bash
# Example production supervisor script for server.cjs.
# Fill in real values for your deployment before use — none of the
# values below are real credentials.
cd "$(dirname "$0")"

export PORT=8080
export REQUIRE_SSO=true
# SSO_ALLOWLIST compares against whatever raw value your reverse proxy forwards
# in the identity header (see SSO_HEADERS) — typically a short username, not
# an email address.
export SSO_ALLOWLIST=staff1,staff2
export NODE_ENV=production
export API_TOKEN=changeme-production-token
export ROOT_DIR=/srv/pensieve/pensieve-solutions
export UPLOADS_ROOT=/srv/pensieve/uploads
export WORK_ROOT=/srv/pensieve/pensieve-work

NODE=/srv/pensieve-code/node-v20/bin/node
LOG=/tmp/pensieve-server.log

# Don't start a second copy if one is already running.
if pgrep -f "server.cjs" >/dev/null; then
    echo "[$(date)] server.cjs already running; exiting." >> "$LOG"
    exit 0
fi

# Supervisor loop: restart server if it ever exits.
while true; do
    echo "[$(date)] starting server.cjs" >> "$LOG"
    "$NODE" server.cjs >> "$LOG" 2>&1
    echo "[$(date)] server.cjs exited with code $?; restarting in 5s" >> "$LOG"
    sleep 5
done
