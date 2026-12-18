#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

find_node() {
  if command -v node >/dev/null 2>&1; then
    command -v node
    return 0
  fi
  for candidate in \
    "$HOME/.local/share/mise/shims/node" \
    "/usr/bin/node" \
    "/usr/local/bin/node"; do
    if [[ -x "$candidate" ]]; then
      printf '%s\n' "$candidate"
      return 0
    fi
  done
  if [[ -d "$HOME/.nvm/versions/node" ]]; then
    local nvm_node
    nvm_node="$(ls -1d "$HOME/.nvm/versions/node"/*/bin/node 2>/dev/null | sort -V | tail -n 1 || true)"
    if [[ -n "$nvm_node" && -x "$nvm_node" ]]; then
      printf '%s\n' "$nvm_node"
      return 0
    fi
  fi
  return 1
}

NODE_BIN="$(find_node || true)"
if [[ -z "$NODE_BIN" ]]; then
  if command -v notify-send >/dev/null 2>&1; then
    notify-send -u critical "Antigravity Proxy" "Node.js не найден. Установи: sudo pacman -S nodejs (или mise use -g node@lts)"
  fi
  echo "ERROR: Node.js not found. Install via: sudo pacman -S nodejs (or mise use -g node@lts)" >&2
  exit 1
fi

exec "$NODE_BIN" "$SCRIPT_DIR/launcher.js" "$@"
