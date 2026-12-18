#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
NODE_BIN="$(command -v node || echo "$HOME/.local/share/mise/shims/node")"
exec "$NODE_BIN" "$SCRIPT_DIR/test-proxy.js"
