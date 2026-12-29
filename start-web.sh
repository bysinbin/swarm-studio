#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PORT="${PORT:-4789}"
ARGS=("${SCRIPT_DIR}/sidecars/swarm_studio/main.mjs" "--web" "--port" "${PORT}")

for arg in "$@"; do
  ARGS+=("$arg")
done

echo "Starting Swarm Studio Web App on port ${PORT}..."
exec node "${ARGS[@]}"
