#!/usr/bin/env bash
set -euo pipefail

SRC_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
INSTALL_DIR="$HOME/.local/share/antigravity-proxy"
USER_APPS_DIR="$HOME/.local/share/applications"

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
  return 1
}

NODE_BIN="$(find_node || true)"
if [[ -z "$NODE_BIN" ]]; then
  echo "ERROR: Node.js is required."
  echo "Install on Omarchy / Arch Linux:"
  echo "  sudo pacman -S nodejs"
  echo "  (or: mise use -g node@lts)"
  exit 1
fi

mkdir -p "$INSTALL_DIR" "$INSTALL_DIR/bin" "$USER_APPS_DIR"

for f in socks-bridge.js launcher.js launch.sh agy-proxy.sh with-path.sh patch-desktop.js test-proxy.js test-proxy.sh install.sh uninstall.sh; do
  if [[ "$SRC_DIR/$f" != "$INSTALL_DIR/$f" ]]; then
    cp -f "$SRC_DIR/$f" "$INSTALL_DIR/$f"
  fi
done

cp -f "$INSTALL_DIR/agy-proxy.sh" "$INSTALL_DIR/bin/agy"

if [[ ! -f "$INSTALL_DIR/proxy.json" ]]; then
  if [[ -f "$SRC_DIR/proxy.json.example" ]]; then
    cp "$SRC_DIR/proxy.json.example" "$INSTALL_DIR/proxy.json"
  elif [[ -f "$SRC_DIR/proxy.json" ]]; then
    cp "$SRC_DIR/proxy.json" "$INSTALL_DIR/proxy.json"
  else
    echo "ERROR: Missing proxy.json.example in $SRC_DIR" >&2
    exit 1
  fi
  echo "Created config template: $INSTALL_DIR/proxy.json"
else
  echo "Keeping existing config: $INSTALL_DIR/proxy.json"
fi

chmod 600 "$INSTALL_DIR/proxy.json"
chmod +x "$INSTALL_DIR/launch.sh" "$INSTALL_DIR/agy-proxy.sh" "$INSTALL_DIR/with-path.sh" "$INSTALL_DIR/bin/agy" "$INSTALL_DIR/test-proxy.sh" "$INSTALL_DIR/install.sh" "$INSTALL_DIR/uninstall.sh"

ensure_shell_path() {
  local rc_file="$1"
  [[ -f "$rc_file" ]] || return 0
  if grep -Fq "# >>> antigravity-proxy >>>" "$rc_file" 2>/dev/null; then
    echo "Shell PATH already configured: $rc_file"
    return 0
  fi
  cat >> "$rc_file" <<'EOF'

# >>> antigravity-proxy >>>
export PATH="$HOME/.local/share/antigravity-proxy/bin:$PATH"
# <<< antigravity-proxy <<<
EOF
  echo "Added agy proxy wrapper to PATH in: $rc_file"
}

ensure_shell_path "$HOME/.bashrc"
ensure_shell_path "$HOME/.zshrc"

ensure_fish_path() {
  local fish_conf_dir="$HOME/.config/fish/conf.d"
  local fish_conf_file="$fish_conf_dir/99-antigravity-proxy.fish"
  if [[ -d "$HOME/.config/fish" ]] || command -v fish >/dev/null 2>&1; then
    mkdir -p "$fish_conf_dir"
    cat > "$fish_conf_file" <<'EOF'
# Managed by antigravity-proxy
fish_add_path --prepend --path "$HOME/.local/share/antigravity-proxy/bin"
EOF
    echo "Added agy proxy wrapper to Fish PATH: $fish_conf_file"
  fi
}

ensure_fish_path

ensure_systemd_path() {
  local env_dir="$HOME/.config/environment.d"
  local env_file="$env_dir/99-antigravity-proxy.conf"
  mkdir -p "$env_dir"
  cat > "$env_file" <<EOF
# Managed by antigravity-proxy
PATH=$INSTALL_DIR/bin:\${PATH}
EOF
  echo "Added agy proxy wrapper to systemd user PATH: $env_file"

  if command -v systemctl >/dev/null 2>&1; then
    local cur_path
    cur_path="$(systemctl --user show-environment 2>/dev/null | sed -n 's/^PATH=//p' | head -n 1 || true)"
    if [[ -n "$cur_path" && ":$cur_path:" != *":$INSTALL_DIR/bin:"* ]]; then
      systemctl --user set-environment "PATH=$INSTALL_DIR/bin:$cur_path" 2>/dev/null || true
      echo "Updated live systemd user session PATH."
    fi
  fi
}

ensure_systemd_path

LAUNCH_SH="$INSTALL_DIR/launch.sh"
PATCHED_COUNT=0
declare -A SEEN=()

SEARCH_DIRS=(
  "/usr/share/applications"
  "/usr/local/share/applications"
  "$HOME/.local/share/flatpak/exports/share/applications"
  "/var/lib/flatpak/exports/share/applications"
  "$USER_APPS_DIR"
)

for dir in "${SEARCH_DIRS[@]}"; do
  [[ -d "$dir" ]] || continue
  while IFS= read -r -d '' desktop_file; do
    base="$(basename "$desktop_file")"
    [[ -n "${SEEN[$base]:-}" ]] && continue
    SEEN[$base]=1

    dst="$USER_APPS_DIR/$base"
    "$NODE_BIN" "$INSTALL_DIR/patch-desktop.js" "$desktop_file" "$dst" "$LAUNCH_SH"
    echo "Patched desktop entry: $dst (from $desktop_file)"
    PATCHED_COUNT=$((PATCHED_COUNT + 1))
  done < <(find "$dir" -maxdepth 1 \( -type f -o -type l \) \( -iname '*antigravity*.desktop' -o -iname '*thorium*.desktop' \) -print0 2>/dev/null)
done

AGY_DESKTOP="$USER_APPS_DIR/omarchy-agent-agy.desktop"
WITH_PATH_SH="$INSTALL_DIR/with-path.sh"
if [[ -f "$AGY_DESKTOP" ]]; then
  if ! grep -Fq "$WITH_PATH_SH" "$AGY_DESKTOP" 2>/dev/null; then
    sed -i "s|^Exec=|Exec=$WITH_PATH_SH |" "$AGY_DESKTOP"
    echo "Patched CLI desktop entry: $AGY_DESKTOP"
  else
    echo "CLI desktop entry already patched: $AGY_DESKTOP"
  fi
  PATCHED_COUNT=$((PATCHED_COUNT + 1))
fi

if command -v update-desktop-database >/dev/null 2>&1; then
  update-desktop-database "$USER_APPS_DIR" 2>/dev/null || true
fi

echo ""
if [[ "$PATCHED_COUNT" -eq 0 ]]; then
  echo "WARNING: No Antigravity or Thorium .desktop files were found yet."
  echo "Install Antigravity / Thorium first, then re-run:"
  echo "  bash $INSTALL_DIR/install.sh"
else
  echo "Done! Patched $PATCHED_COUNT .desktop override(s) in $USER_APPS_DIR."
fi

echo ""
echo "Next steps:"
echo "  1. Edit your SOCKS5 credentials:"
echo "       nvim $INSTALL_DIR/proxy.json"
echo "  2. Test proxy connection:"
echo "       $INSTALL_DIR/test-proxy.sh"
echo "  3. Fully close Antigravity / Thorium and launch them from Super+Space (or Super+Shift+B)."
echo "  4. For Antigravity CLI (agy), open a new terminal (or run: source ~/.bashrc) and use 'agy' as usual."
