#!/usr/bin/env bash
set -euo pipefail
umask 077
BASE_DIR=$(cd "$(dirname "$0")" && pwd)
cd "$BASE_DIR"
export PATH="/usr/local/bin:/usr/bin:/bin:$PATH"
if ! command -v node >/dev/null 2>&1; then
  export PATH="/usr/lib/chatgpt/resources/cua_node/bin:$PATH"
fi
ENV_FILE="$BASE_DIR/.env.school"
if [ ! -f "$ENV_FILE" ]; then ENV_FILE="$BASE_DIR/.env"; fi
if [ -f "$ENV_FILE" ]; then
  set -a
  source "$ENV_FILE"
  set +a
fi
exec 8> "$BASE_DIR/.run.lock"
flock -w 60 8 || { echo 'Another collection or delivery is running' >&2; exit 1; }
exec node "$BASE_DIR/telegram-cli.js" "$@"
