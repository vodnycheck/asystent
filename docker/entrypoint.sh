#!/usr/bin/env bash
set -euo pipefail
umask 077
if [ ! -r /run/secrets/credentials ]; then
  echo '[LibrusWatcher] Readable credentials secret is required' >&2
  exit 1
fi
set -a
# This is the same trusted shell-format configuration used by native runners.
# Suppress shell parse diagnostics, which could contain a credential value.
source /run/secrets/credentials 2>/dev/null
set +a
# Host paths in the secret must never redirect container state into the image.
export LIBRUS_DB_PATH=/data/librus.db
export LIBRUS_REVIEW_DIR=/data/reviews
export LIBRUS_READY_FILE=/tmp/librus/listener.ready
export PUPPETEER_EXECUTABLE_PATH=/usr/bin/chromium
export HOME=/tmp/librus
export XDG_CONFIG_HOME=/tmp/librus/config
export XDG_CACHE_HOME=/tmp/librus/cache
mkdir -p "$XDG_CONFIG_HOME" "$XDG_CACHE_HOME"
command=${1:-bot}
if [ "$#" -gt 0 ]; then shift; fi
if [ "$command" = bot ]; then
  exec 7>/data/.telegram-listener.lock
  flock -n 7 || { echo '[LibrusWatcher] Another Telegram listener is running' >&2; exit 1; }
  exec node /app/bot-runtime.js "$@"
fi
exec 8>/data/.run.lock
flock -w 60 8 || { echo '[LibrusWatcher] Another collection or delivery is running' >&2; exit 1; }
case "$command" in
  collect)
    # Worker stdout can contain school text: keep it in the private data mount,
    # never in Docker's general logs. Keep one previous bounded log per stream.
    for log in /data/run.log /data/collection-output.log; do
      if [ -f "$log" ] && [ "$(stat -c %s "$log")" -gt 10485760 ]; then mv -f "$log" "$log.1"; fi
    done
    echo '[LibrusWatcher] Container collection started'
    if timeout --kill-after=30s 15m node /app/browser_worker.js >>/data/collection-output.log 2>>/data/run.log; then
      echo '[LibrusWatcher] Container collection completed'
    else
      status=$?
      echo "[LibrusWatcher] Container collection failed (exit $status); see private data logs" >&2
      exit "$status"
    fi
    ;;
  telegram) exec node /app/telegram-cli.js "$@" ;;
  llm) exec node /app/llm-cli.js "$@" ;;
  query) exec node /app/query.js "$@" ;;
  *) echo '[LibrusWatcher] Commands: bot, collect, telegram, llm, query' >&2; exit 1 ;;
esac
