#!/usr/bin/env bash
set -e
umask 077

BASE_DIR=$(cd "$(dirname "$0")" && pwd)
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

# Weekday check (1-5 are Mon-Fri)
DAYOFWEEK=$(date -u +"%u")
if [ "$WEEKDAY_ONLY" = true ] && [ "$DAYOFWEEK" -ge 6 ]; then
  echo "[LibrusWatcher] Skipping run on weekend (weekday-only policy)" >> "$LOG"
  exit 0
fi

# Install dependencies if needed
if [ ! -d "$BASE_DIR/node_modules" ]; then
  echo "[LibrusWatcher] Installing dependencies..." | tee -a "$LOG"
  cd "$BASE_DIR" && npm install --production >> "$LOG" 2>&1
fi

# Ensure Puppeteer cache symlink exists (persistent across container restarts)
CACHE_DIR="/home/node/.openclaw/.puppeteer-cache"
LINK_DIR="/home/node/.cache/puppeteer"
if [ -d "$CACHE_DIR" ] && [ ! -L "$LINK_DIR" ]; then
  mkdir -p "$(dirname "$LINK_DIR")"
  ln -sf "$CACHE_DIR" "$LINK_DIR"
fi

# Install Chrome if not present
if [ ! -d "$CACHE_DIR" ]; then
  echo "[LibrusWatcher] Installing Chrome..." | tee -a "$LOG"
  cd "$BASE_DIR" && npx puppeteer browsers install chrome >> "$LOG" 2>&1
  if [ -d "$LINK_DIR" ] && [ ! -L "$LINK_DIR" ]; then
    mv "$LINK_DIR" "$CACHE_DIR"
    ln -sf "$CACHE_DIR" "$LINK_DIR"
  fi
fi

# Check Chrome system deps (installed by container-init.sh at startup)
if ! ldconfig -p 2>/dev/null | grep -q libnspr4; then
  echo "[LibrusWatcher] ERROR: Chrome system deps missing. container-init.sh must run as root." | tee -a "$LOG"
  echo "[LibrusWatcher] Fix: docker exec --user root openclaw-openclaw-gateway-1 bash /home/node/.openclaw/container-init.sh" | tee -a "$LOG"
  exit 1
fi

# Run the browser worker (uses SQLite DB for state)
# stdout = JSON output (for agent), stderr = log messages
node "$BASE_DIR/browser_worker.js" 2>> "$LOG"

exit 0
