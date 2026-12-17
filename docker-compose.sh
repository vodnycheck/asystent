#!/usr/bin/env bash
set -euo pipefail
BASE_DIR=$(cd "$(dirname "$0")" && pwd)
cd "$BASE_DIR"
if [ ! -f "$BASE_DIR/.docker.env" ]; then
  echo 'Run python3 scripts/prepare-docker.py before Docker Compose.' >&2
  exit 1
fi
# Do not let Compose automatically interpret the private application .env.
exec docker compose --env-file "$BASE_DIR/.docker.env" --project-directory "$BASE_DIR" \
  --project-name librus-watcher --file "$BASE_DIR/compose.yaml" "$@"
