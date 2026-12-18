<p align="center">
  <strong>English</strong> | <a href="README.ru.md">Русский</a>
</p>

<p align="center">
  <img src="assets/ap-logo.svg" alt="Antigravity Proxy Logo" width="220">
</p>

<h1 align="center">antigravity-proxy</h1>

<p align="center">
  Lightweight local HTTP-to-SOCKS5 proxy bridge and launcher for Google Antigravity, <code>agy</code> CLI, and Thorium on Linux (no TUN mode, zero npm dependencies).
</p>

---

## What it does

- **Local HTTP-to-SOCKS5 bridge (`socks-bridge.js`)** - exposes a local HTTP proxy on `127.0.0.1:<localPort>` (default `17891`) backed by an upstream SOCKS5 proxy, including username/password auth (RFC 1929), which Chromium/Electron does not handle directly.
- **Remote DNS via SOCKS5** - forwards domain hostnames (`ATYP=0x03`) directly to the SOCKS5 server instead of resolving them locally.
- **Fail-closed kill-switch** - persists kill-switch state in `killswitch.json`, drops active sockets on enable, and trips automatically on upstream SOCKS5 transport/auth failures.
- **Chromium/Electron launch flags (`launcher.js`)** - passes `--proxy-server`, `--proxy-bypass-list=localhost;127.0.0.1;::1;<local>`, `--disable-quic`, `--disable-background-timer-throttling`, and `--disable-renderer-backgrounding` without duplicating user-supplied flags.
- **Proxy environment variables** - sets `HTTP_PROXY`, `HTTPS_PROXY`, `ALL_PROXY`, `GRPC_PROXY` (and lowercase variants) plus `NODE_USE_ENV_PROXY=1`. Merges your existing `NO_PROXY`/`no_proxy` instead of overwriting it.
- **CLI wrapper (`agy-proxy.sh`)** - installs `~/.local/share/antigravity-proxy/bin/agy` ahead of the real `agy` in `PATH` (bash, zsh, fish, and `systemd --user` environment).
- **Safe `.desktop` patching (`patch-desktop.js`)** - creates user-level overrides in `~/.local/share/applications/` and rewrites only `Exec=` (preserving existing `env VAR=...` prefixes and other fields). Also wraps `omarchy-agent-agy.desktop` if present.
- **Stale `SingletonLock` cleanup** - before launching Antigravity on Linux, removes `SingletonLock`/`SingletonSocket`/`SingletonCookie` only when the symlink PID no longer exists (`ESRCH`).
- **TCP keepalive and auto-exit** - uses 15-second TCP keepalive on client and upstream sockets for long-lived streams, and exits automatically once no watched apps (`antigravity`, `thorium`, `agy`) are running.

## What it does NOT do

- Does not patch Antigravity binaries, `language_server`, or `app.asar`.
- Does not bypass account eligibility checks or server-side rate limits.
- Does not require root privileges or a system-wide VPN/TUN interface.
- Does not fall back to a direct connection if the proxy is unreachable.

## Requirements

- Linux (tested on Arch Linux / Omarchy)
- Node.js
- `bash`
- Optional: `notify-send` for desktop error notifications, `xdg-open` to open `proxy.json` on first run

## Installation

```bash
git clone https://github.com/eidetism/antigravity-proxy.git
cd antigravity-proxy
bash install.sh
```

The installer copies files to `~/.local/share/antigravity-proxy`, creates `proxy.json` from `proxy.json.example` (mode `600`), configures `PATH` for the `agy` wrapper, and writes user `.desktop` overrides for Antigravity and Thorium.

Edit your SOCKS5 proxy settings:

```bash
nvim ~/.local/share/antigravity-proxy/proxy.json
```

```json
{
  "socksHost": "YOUR_PROXY_HOST",
  "socksPort": 1080,
  "username": "",
  "password": "",
  "localPort": 17891
}
```

Test the connection through the local bridge (checks external IP via `api.ipify.org`):

```bash
~/.local/share/antigravity-proxy/test-proxy.sh
```

Then close Antigravity/Thorium completely and launch them again from your app launcher. For `agy`, open a new terminal or reload your shell config (`source ~/.bashrc`).

## Local control endpoints

`socks-bridge.js` binds strictly to `127.0.0.1:<localPort>` and provides three local JSON endpoints (useful for status bar widgets or custom guard scripts):

- `GET /__antigravity_proxy_health` - returns bridge PID, port, active connection count, and kill-switch status.
- `GET /__antigravity_proxy_killswitch` - returns the current kill-switch state.
- `POST /__antigravity_proxy_killswitch` - toggles the kill-switch with JSON body `{"blocked": true, "reason": "...", "country": "...", "ip": "..."}`.
- `GET /__antigravity_proxy_geo` - queries `api.country.is` (fallback: `ipwho.is`) through the configured SOCKS5 proxy.

## Security notes

- Keep `proxy.json` private (`chmod 600` is set by `install.sh`). It is listed in `.gitignore` and should never be committed.
- Logs (`bridge.log`) are capped at 256 KB and do not print proxy passwords (`auth=true/false` only).
- Control endpoints have no authentication and rely on `127.0.0.1` loopback binding.

## Uninstall

```bash
bash ~/.local/share/antigravity-proxy/uninstall.sh
```

This removes `.desktop` overrides, the `agy` wrapper, and `PATH` hooks, and stops the running bridge. To delete the scripts and `proxy.json` as well:

```bash
rm -rf ~/.local/share/antigravity-proxy
```

## License

[MIT](LICENSE)
