#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
TARGET_DIR="${HOME}/.gemini/config/plugins/swarm-studio"

mkdir -p "$TARGET_DIR"
for item in plugin.json README.md assets sidecars; do
  if [ -e "${SCRIPT_DIR}/${item}" ]; then
    cp -Rf "${SCRIPT_DIR}/${item}" "${TARGET_DIR}/"
  fi
done

echo "Swarm Studio installed/updated successfully at: ${TARGET_DIR}"
