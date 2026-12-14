#!/usr/bin/env bash
set -euo pipefail
umask 077

BASE_DIR=$(cd "$(dirname "$0")" && pwd)
cd "$BASE_DIR"

# Cron has a minimal environment. Prefer a system Node.js installation, then
# fall back to the runtime available on this workstation.
export PATH="/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin:$PATH"
if ! command -v node >/dev/null 2>&1; then
  export PATH="/usr/lib/chatgpt/resources/cua_node/bin:/usr/lib/chatgpt/resources/cua_node/lib/node_modules/corepack/shims:$PATH"
fi

# Keep school data in ignored local files rather than cron email. Leave
# undelivered records in SQLite for the future Telegram delivery integration.
exec >> "$BASE_DIR/cron.log" 2>&1
exec 9> "$BASE_DIR/.cron.lock"
if ! flock -n 9; then
  printf '[LibrusWatcher] %s Skipping overlapping scheduled run\n' "$(date --iso-8601=seconds)"
  exit 0
fi

printf '[LibrusWatcher] %s Scheduled run started\n' "$(date --iso-8601=seconds)"
# Network connections can take a moment to return after waking the laptop.
if command -v nm-online >/dev/null 2>&1 && ! nm-online --quiet --timeout=90; then
  printf '[LibrusWatcher] %s Network is not ready\n' "$(date --iso-8601=seconds)"
  exit 1
fi
if timeout --kill-after=30s 15m bash "$BASE_DIR/run.sh" "$@"; then
  printf '[LibrusWatcher] %s Scheduled run completed\n' "$(date --iso-8601=seconds)"
else
  status=$?
  printf '[LibrusWatcher] %s Scheduled run failed (exit %s)\n' "$(date --iso-8601=seconds)" "$status"
  exit "$status"
fi
