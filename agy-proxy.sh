#!/usr/bin/env bash
set -euo pipefail

SELF_PATH="${BASH_SOURCE[0]}"
SELF_REAL="$(readlink -f "$SELF_PATH" 2>/dev/null || realpath "$SELF_PATH" 2>/dev/null || printf '%s' "$SELF_PATH")"
SELF_DIR="$(cd "$(dirname "$SELF_REAL")" && pwd)"

if [[ -x "$SELF_DIR/../launch.sh" ]]; then
  LAUNCH_SH="$SELF_DIR/../launch.sh"
elif [[ -x "$SELF_DIR/launch.sh" ]]; then
  LAUNCH_SH="$SELF_DIR/launch.sh"
else
  LAUNCH_SH="$HOME/.local/share/antigravity-proxy/launch.sh"
fi

find_real_agy() {
  local IFS=':'
  local dir candidate resolved
  for dir in $PATH; do
    [[ -z "$dir" ]] && dir="."
    candidate="$dir/agy"
    if [[ -x "$candidate" && ! -d "$candidate" ]]; then
      resolved="$(readlink -f "$candidate" 2>/dev/null || realpath "$candidate" 2>/dev/null || printf '%s' "$candidate")"
      if [[ "$resolved" != "$SELF_REAL" ]]; then
        printf '%s\n' "$candidate"
        return 0
      fi
    fi
  done
  if [[ -x "/usr/bin/agy" ]]; then
    printf '%s\n' "/usr/bin/agy"
    return 0
  fi
  return 1
}

REAL_AGY="$(find_real_agy || true)"
if [[ -z "$REAL_AGY" ]]; then
  echo "ERROR: Original 'agy' binary not found in PATH or /usr/bin/agy." >&2
  exit 127
fi

merge_no_proxy() {
  local existing="${NO_PROXY:-${no_proxy:-}}"
  local item trimmed lower
  local -a raw=()
  local -a entries=()
  local -A seen=()
  local IFS=','

  if [[ -n "$existing" ]]; then
    read -r -a raw <<< "$existing"
  fi
  raw+=("localhost" "127.0.0.1" "::1")

  for item in "${raw[@]}"; do
    trimmed="${item#"${item%%[![:space:]]*}"}"
    trimmed="${trimmed%"${trimmed##*[![:space:]]}"}"
    [[ -z "$trimmed" ]] && continue
    lower="${trimmed,,}"
    if [[ -z "${seen[$lower]+x}" ]]; then
      seen["$lower"]=1
      entries+=("$trimmed")
    fi
  done

  printf '%s' "${entries[*]}"
}

PROXY_URL="$("$LAUNCH_SH" --ensure-bridge)"
MERGED_NO_PROXY="$(merge_no_proxy)"

exec env \
  HTTP_PROXY="$PROXY_URL" \
  HTTPS_PROXY="$PROXY_URL" \
  ALL_PROXY="$PROXY_URL" \
  GRPC_PROXY="$PROXY_URL" \
  http_proxy="$PROXY_URL" \
  https_proxy="$PROXY_URL" \
  all_proxy="$PROXY_URL" \
  grpc_proxy="$PROXY_URL" \
  NO_PROXY="$MERGED_NO_PROXY" \
  no_proxy="$MERGED_NO_PROXY" \
  NODE_USE_ENV_PROXY="1" \
  "$REAL_AGY" "$@"
