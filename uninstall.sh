#!/usr/bin/env bash
set -euo pipefail

INSTALL_DIR="$HOME/.local/share/antigravity-proxy"
USER_APPS_DIR="$HOME/.local/share/applications"

if [[ -d "$USER_APPS_DIR" ]]; then
  while IFS= read -r -d '' f; do
    if grep -q "antigravity-proxy/launch.sh" "$f" 2>/dev/null; then
      rm -f "$f"
      echo "Removed override: $f"
    fi
  done < <(find "$USER_APPS_DIR" -maxdepth 1 -type f \( -iname '*antigravity*.desktop' -o -iname '*thorium*.desktop' \) -print0 2>/dev/null)

  AGY_DESKTOP="$USER_APPS_DIR/omarchy-agent-agy.desktop"
  if [[ -f "$AGY_DESKTOP" ]] && grep -Fq "$INSTALL_DIR/with-path.sh " "$AGY_DESKTOP" 2>/dev/null; then
    sed -i "s|^Exec=$INSTALL_DIR/with-path.sh |Exec=|" "$AGY_DESKTOP"
    echo "Restored CLI desktop entry: $AGY_DESKTOP"
  fi
fi

if command -v update-desktop-database >/dev/null 2>&1; then
  update-desktop-database "$USER_APPS_DIR" 2>/dev/null || true
fi

if [[ -f "$INSTALL_DIR/bin/agy" ]]; then
  rm -f "$INSTALL_DIR/bin/agy"
  rmdir "$INSTALL_DIR/bin" 2>/dev/null || true
  echo "Removed CLI wrapper: $INSTALL_DIR/bin/agy"
fi

remove_shell_path() {
  local rc_file="$1"
  [[ -f "$rc_file" ]] || return 0
  if grep -Fq "# >>> antigravity-proxy >>>" "$rc_file" 2>/dev/null; then
    local tmp
    tmp="$(mktemp)"
    awk '
      /# >>> antigravity-proxy >>>/ { skip=1; next }
      /# <<< antigravity-proxy <<</ { skip=0; next }
      !skip { print }
    ' "$rc_file" > "$tmp"
    mv "$tmp" "$rc_file"
    echo "Removed PATH block from: $rc_file"
  fi
}

remove_shell_path "$HOME/.bashrc"
remove_shell_path "$HOME/.zshrc"

FISH_CONF_FILE="$HOME/.config/fish/conf.d/99-antigravity-proxy.fish"
if [[ -f "$FISH_CONF_FILE" ]]; then
  rm -f "$FISH_CONF_FILE"
  echo "Removed Fish PATH config: $FISH_CONF_FILE"
fi

SYSTEMD_ENV_FILE="$HOME/.config/environment.d/99-antigravity-proxy.conf"
if [[ -f "$SYSTEMD_ENV_FILE" ]]; then
  rm -f "$SYSTEMD_ENV_FILE"
  echo "Removed systemd PATH config: $SYSTEMD_ENV_FILE"
fi

if command -v systemctl >/dev/null 2>&1; then
  cur_path="$(systemctl --user show-environment 2>/dev/null | sed -n 's/^PATH=//p' | head -n 1 || true)"
  if [[ -n "$cur_path" && ":$cur_path:" == *":$INSTALL_DIR/bin:"* ]]; then
    new_path="$(printf '%s' "$cur_path" | awk -v rm="$INSTALL_DIR/bin" -F: '{
      out="";
      for (i=1; i<=NF; i++) {
        if ($i != rm && $i != "") out = (out == "" ? $i : out ":" $i);
      }
      print out;
    }')"
    if [[ -n "$new_path" ]]; then
      systemctl --user set-environment "PATH=$new_path" 2>/dev/null || true
      echo "Cleaned live systemd user session PATH."
    fi
  fi
fi

if [[ -L "/usr/local/bin/agy" ]] && [[ "$(readlink -f /usr/local/bin/agy 2>/dev/null || true)" == "$INSTALL_DIR/bin/agy" ]]; then
  if [[ -w "/usr/local/bin" ]]; then
    rm -f "/usr/local/bin/agy"
    echo "Removed global symlink: /usr/local/bin/agy"
  else
    echo "Note: also remove global symlink with: sudo rm -f /usr/local/bin/agy"
  fi
fi

pkill -f "antigravity-proxy/socks-bridge.js" 2>/dev/null || true

echo "Desktop overrides and CLI wrapper removed. Original system entries and /usr/bin/agy are active again."
echo "To also delete scripts and proxy.json, run: rm -rf $INSTALL_DIR"
