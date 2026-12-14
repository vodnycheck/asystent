#!/usr/bin/env bash
set -e
umask 077

BASE_DIR=$(cd "$(dirname "$0")" && pwd)
cd "$BASE_DIR"
exec 8> "$BASE_DIR/.run.lock"
flock -w 60 8 || { echo '[LibrusWatcher] Another collection or delivery is running' >&2; exit 1; }
ENV_FILE="$BASE_DIR/.env.school"
if [ ! -f "$ENV_FILE" ] && [ -f "$BASE_DIR/.env" ]; then
  ENV_FILE="$BASE_DIR/.env"
fi
LOG="$BASE_DIR/run.log"

# Default: run on weekdays only (use --force to bypass)
WEEKDAY_ONLY=true
if [ "$1" = "--force" ]; then
  WEEKDAY_ONLY=false
fi

# Load credentials (ENV format: LIBRUS_LOGIN, LIBRUS_PASSWORD)
if [ -f "$ENV_FILE" ]; then
  set -a
  source "$ENV_FILE"
  set +a
else
  echo "[LibrusWatcher] Missing credentials file: $ENV_FILE" | tee -a "$LOG"
  exit 1
fi

# Keep Chromium's runtime files and downloaded browser in writable user cache
# locations. This also works in restricted containers with read-only home dirs.
RUNTIME_CACHE="${TMPDIR:-/tmp}/librus-watcher-${UID:-$(id -u)}"
export XDG_CONFIG_HOME="${XDG_CONFIG_HOME:-$RUNTIME_CACHE/config}"
export XDG_CACHE_HOME="${XDG_CACHE_HOME:-$RUNTIME_CACHE/cache}"
export PUPPETEER_CACHE_DIR="${PUPPETEER_CACHE_DIR:-$XDG_CACHE_HOME/puppeteer}"
mkdir -p "$XDG_CONFIG_HOME" "$XDG_CACHE_HOME" "$PUPPETEER_CACHE_DIR"

# Weekday check (1-5 are Mon-Fri)
DAYOFWEEK=$(date -u +"%u")
if [ "$WEEKDAY_ONLY" = true ] && [ "$DAYOFWEEK" -ge 6 ]; then
  echo "[LibrusWatcher] Skipping run on weekend (weekday-only policy)" >> "$LOG"
  exit 0
fi

# Install dependencies if needed
if [ ! -d "$BASE_DIR/node_modules" ]; then
  echo "[LibrusWatcher] Installing dependencies..." | tee -a "$LOG"
  cd "$BASE_DIR" && npm ci --omit=dev >> "$LOG" 2>&1
fi

# Install Chrome for Testing if it is not present in Puppeteer's cache
CHROME_PATH=$(node -e 'process.stdout.write(require("puppeteer").executablePath())')
if [ ! -x "$CHROME_PATH" ]; then
  echo "[LibrusWatcher] Installing Chrome..." | tee -a "$LOG"
  cd "$BASE_DIR" && npx puppeteer browsers install chrome >> "$LOG" 2>&1
fi

# Check Chrome system deps (installed by container-init.sh at startup)
if ! ldconfig -p 2>/dev/null | grep -q libnspr4; then
  echo "[LibrusWatcher] ERROR: Chrome system libraries are missing. Install the Puppeteer/Chromium Linux dependencies before running." | tee -a "$LOG"
  exit 1
fi

# Run the browser worker (uses SQLite DB for state)
# stdout = JSON output (for agent), stderr = log messages
node "$BASE_DIR/browser_worker.js" 2>> "$LOG"

exit 0
