#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# Forward all bridge flags, including --fast and --strict-preflight.
exec python3 -X utf8 "$SCRIPT_DIR/codex_bridge.py" "$@"
