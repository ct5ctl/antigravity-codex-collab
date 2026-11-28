#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# Forward bridge flags verbatim, including repeated --scope-paths and --config.
exec python3 "$SCRIPT_DIR/codex_bridge.py" "$@"
