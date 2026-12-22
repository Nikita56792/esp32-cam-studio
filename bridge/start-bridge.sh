#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
RECORDINGS_DIR="${RECORDINGS_DIR:-${ROOT_DIR}/recordings}"
BRIDGE_HOST="${BRIDGE_HOST:-127.0.0.1}"
BRIDGE_PORT="${BRIDGE_PORT:-8787}"

# Ensure recordings folder hierarchy exists
mkdir -p \
  "${RECORDINGS_DIR}/photos" \
  "${RECORDINGS_DIR}/videos" \
  "${RECORDINGS_DIR}/timelapses"

# Check Node.js availability
if ! command -v node >/dev/null 2>&1; then
  echo "[start-bridge] ERROR: node is not installed or not in PATH." >&2
  exit 1
fi

# Free stale listener on BRIDGE_PORT if present
if command -v lsof >/dev/null 2>&1; then
  STALE_PIDS="$(lsof -tiTCP:"${BRIDGE_PORT}" -sTCP:LISTEN 2>/dev/null || true)"
  if [[ -n "${STALE_PIDS}" ]]; then
    echo "[start-bridge] Port ${BRIDGE_PORT} in use by PID(s): ${STALE_PIDS}. Stopping stale process..."
    # shellcheck disable=SC2086
    kill -TERM ${STALE_PIDS} 2>/dev/null || true

    for _ in 1 2 3 4 5 6 7 8 9 10; do
      sleep 0.2
      REMAINING="$(lsof -tiTCP:"${BRIDGE_PORT}" -sTCP:LISTEN 2>/dev/null || true)"
      if [[ -z "${REMAINING}" ]]; then
        break
      fi
    done

    REMAINING="$(lsof -tiTCP:"${BRIDGE_PORT}" -sTCP:LISTEN 2>/dev/null || true)"
    if [[ -n "${REMAINING}" ]]; then
      echo "[start-bridge] Force-killing remaining PID(s): ${REMAINING}"
      # shellcheck disable=SC2086
      kill -KILL ${REMAINING} 2>/dev/null || true
      sleep 0.2
    fi
  fi
fi

echo "[start-bridge] Node: $(node -v) | ffmpeg: $(command -v ffmpeg || echo 'not found')"
echo "[start-bridge] Recordings: ${RECORDINGS_DIR}"
echo "[start-bridge] Starting ESP32-CAM Studio Bridge on http://${BRIDGE_HOST}:${BRIDGE_PORT}..."

export BRIDGE_HOST BRIDGE_PORT RECORDINGS_DIR
cd "${SCRIPT_DIR}"
exec node server.mjs
