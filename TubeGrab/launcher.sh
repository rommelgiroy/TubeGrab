#!/usr/bin/env bash
# TubeGrab desktop launcher (Linux).
#
# Clicking the TubeGrab shortcut runs this script:
#   1. starts the TubeGrab server (node server.js) if it isn't running,
#   2. opens TubeGrab in a dedicated browser app window,
#   3. supervises the server while the window is open (restarting it if
#      it ever dies unexpectedly — no more "Failed to fetch"),
#   4. stops the server it started when the app window closes.
#
# The server runs in its own session (setsid) so signals aimed at the
# launcher/desktop launch can't kill it by accident.
# If a server is already running (started some other way), it is reused
# and NOT stopped when the window closes.
#
# Overrides (for testing): TUBEGRAB_PORT, TUBEGRAB_BROWSER_CMD
set -u

APP_DIR="$(cd "$(dirname "$0")" && pwd)"
cd "$APP_DIR"
LOG="${APP_DIR}/tubegrab.log"

PORT="${TUBEGRAB_PORT:-3000}"
URL="http://127.0.0.1:${PORT}"
PROFILE="${HOME}/.local/share/tubegrab/browser-profile"

SERVER_PID=""
cleanup() {
    if [ -n "${SERVER_PID:-}" ]; then
        kill "$SERVER_PID" 2>/dev/null
        wait "$SERVER_PID" 2>/dev/null
    fi
}
trap cleanup EXIT INT TERM HUP

healthy() {
    curl -fsS --max-time 2 "${URL}/api/health" >/dev/null 2>&1
}

start_server() {
    setsid node server.js >> "$LOG" 2>&1 < /dev/null &
    SERVER_PID=$!
    for _ in $(seq 1 50); do
        if healthy; then
            return 0
        fi
        if ! kill -0 "$SERVER_PID" 2>/dev/null; then
            echo "[launcher] server process exited during startup" >> "$LOG"
            return 1
        fi
        sleep 0.2
    done
    return 1
}

# --- start server if needed -------------------------------------------------
if healthy; then
    echo "TubeGrab server already running at ${URL} (left running on close)"
else
    if ! start_server; then
        echo "TubeGrab server failed to start. Log tail:"
        tail -20 "$LOG" 2>/dev/null
        exit 1
    fi
fi

mkdir -p "$PROFILE"

# --- open app window; supervise server until the window closes -------------
# $1 = browser pid (0 = no trackable browser process; wait on server/signal)
wait_for_window() {
    local bpid="$1"
    while :; do
        if [ "$bpid" != "0" ] && ! kill -0 "$bpid" 2>/dev/null; then
            break  # app window closed
        fi
        if [ -n "$SERVER_PID" ] && ! kill -0 "$SERVER_PID" 2>/dev/null; then
            if [ "$bpid" != "0" ] && ! kill -0 "$bpid" 2>/dev/null; then
                break  # window closed at the same time
            fi
            echo "[launcher] server exited unexpectedly while app is open — restarting" >> "$LOG"
            SERVER_PID=""
            if ! start_server; then
                echo "[launcher] server restart failed" >> "$LOG"
                sleep 2
            fi
            continue
        fi
        sleep 1
    done
}

if [ -n "${TUBEGRAB_BROWSER_CMD:-}" ]; then
    eval "$TUBEGRAB_BROWSER_CMD" &
    wait_for_window $!
elif command -v chromium >/dev/null 2>&1; then
    chromium --app="${URL}" --user-data-dir="${PROFILE}" --no-first-run >/dev/null 2>&1 &
    wait_for_window $!
elif command -v google-chrome >/dev/null 2>&1; then
    google-chrome --app="${URL}" --user-data-dir="${PROFILE}" --no-first-run >/dev/null 2>&1 &
    wait_for_window $!
elif command -v flatpak >/dev/null 2>&1 && flatpak info com.brave.Browser >/dev/null 2>&1; then
    flatpak run --command=brave com.brave.Browser \
        --app="${URL}" --user-data-dir="${PROFILE}" --no-first-run >/dev/null 2>&1 &
    wait_for_window $!
elif command -v brave-browser >/dev/null 2>&1; then
    brave-browser --app="${URL}" --user-data-dir="${PROFILE}" --no-first-run >/dev/null 2>&1 &
    wait_for_window $!
elif command -v firefox >/dev/null 2>&1; then
    # Firefox has no --app mode and reuses its process; closing its window
    # can't be tracked reliably, so wait on the server (Ctrl+C stops it).
    firefox --new-window "${URL}" >/dev/null 2>&1 &
    wait_for_window 0
else
    xdg-open "${URL}" >/dev/null 2>&1
    wait_for_window 0
fi

# Window closed -> EXIT trap stops the server we started (if any).
exit 0
