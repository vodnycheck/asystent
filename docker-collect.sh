#!/usr/bin/env bash
set -euo pipefail
umask 077
BASE_DIR=$(cd "$(dirname "$0")" && pwd)
exec 9>"$BASE_DIR/.cron.lock"
flock -n 9 || { echo '[LibrusWatcher] Skipping overlapping collection'; exit 0; }
if command -v nm-online >/dev/null 2>&1 && ! nm-online --quiet --timeout=90; then
  echo '[LibrusWatcher] Network is not ready' >&2
  exit 1
fi
# The named service prevents concurrent manual/scheduled collectors. `up`
# attaches until completion and stops the container if the client is stopped.
exec bash "$BASE_DIR/docker-compose.sh" up --no-build --abort-on-container-exit --exit-code-from collector collector
