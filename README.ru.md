<p align="center">
  <a href="README.md">English</a> | <strong>Русский</strong>
</p>

<p align="center">
  <img src="assets/ap-logo.svg" alt="Antigravity Proxy Logo" width="220">
</p>

<h1 align="center">antigravity-proxy</h1>

<p align="center">
  Легковесный локальный HTTP-to-SOCKS5 мост и лаунчер для Google Antigravity, CLI <code>agy</code> и Thorium на Linux (без TUN-режима, без npm-зависимостей).
</p>

---

## Что делает

- **Локальный HTTP-to-SOCKS5 мост (`socks-bridge.js`)** - поднимает локальный HTTP-прокси на `127.0.0.1:<localPort>` (по умолчанию `17891`) поверх вашего SOCKS5-прокси, включая авторизацию по логину и паролю (RFC 1929), с которой Chromium/Electron напрямую не работает.
- **Удаленный DNS через SOCKS5** - передает доменные имена (`ATYP=0x03`) напрямую на SOCKS5-сервер, не резолвя их локально.
- **Fail-closed kill-switch** - сохраняет состояние в `killswitch.json`, рвет активные соединения при включении и автоматически срабатывает при ошибке транспорта или авторизации SOCKS5.
- **Флаги запуска Chromium/Electron (`launcher.js`)** - передает `--proxy-server`, `--proxy-bypass-list=localhost;127.0.0.1;::1;<local>`, `--disable-quic`, `--disable-background-timer-throttling` и `--disable-renderer-backgrounding`, не дублируя флаги, переданные вручную.
- **Переменные окружения** - выставляет `HTTP_PROXY`, `HTTPS_PROXY`, `ALL_PROXY`, `GRPC_PROXY` (и в нижнем регистре) плюс `NODE_USE_ENV_PROXY=1`. Существующий `NO_PROXY`/`no_proxy` мержится, а не перезаписывается.
- **Обертка для CLI (`agy-proxy.sh`)** - ставит `~/.local/share/antigravity-proxy/bin/agy` в начало `PATH` (bash, zsh, fish и `systemd --user`).
- **Аккуратный патч `.desktop` (`patch-desktop.js`)** - создает пользовательские переопределения в `~/.local/share/applications/` и меняет только `Exec=`, сохраняя `env VAR=...` и остальные поля. Также оборачивает `omarchy-agent-agy.desktop`, если он есть.
- **Очистка протухшего `SingletonLock`** - перед запуском Antigravity на Linux удаляет `SingletonLock`/`SingletonSocket`/`SingletonCookie`, только если PID из симлинка уже мертв (`ESRCH`).
- **TCP keepalive и автовыход** - держит TCP keepalive 15 секунд на клиентском и upstream-сокетах для длинных стримов и автоматически завершается, когда ни одно из отслеживаемых приложений (`antigravity`, `thorium`, `agy`) не запущено.

## Чего НЕ делает

- Не патчит бинарники Antigravity, `language_server` и `app.asar`.
- Не обходит проверки аккаунта и серверные лимиты (429).
- Не требует root и системного VPN/TUN-интерфейса.
- Не переключается на прямое соединение (fail-open), если прокси недоступен.

## Требования

- Linux (проверено на Arch Linux / Omarchy)
- Node.js
- `bash`
- Опционально: `notify-send` для уведомлений об ошибках, `xdg-open` для открытия `proxy.json` при первом запуске

## Установка

```bash
git clone https://github.com/eidetism/antigravity-proxy.git
cd antigravity-proxy
bash install.sh
```

Установщик копирует файлы в `~/.local/share/antigravity-proxy`, создает `proxy.json` из `proxy.json.example` (права `600`), прописывает `PATH` для обертки `agy` и создает пользовательские `.desktop`-файлы для Antigravity и Thorium.

Заполните данные SOCKS5-прокси:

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

Проверьте подключение через локальный мост (проверяет внешний IP через `api.ipify.org`):

```bash
~/.local/share/antigravity-proxy/test-proxy.sh
```

После этого полностью закройте Antigravity/Thorium и запустите их заново из лаунчера. Для `agy` откройте новый терминал или перечитайте конфиг оболочки (`source ~/.bashrc`).

## Локальные HTTP-эндпоинты управления

`socks-bridge.js` слушает строго на `127.0.0.1:<localPort>` и предоставляет локальные JSON-эндпоинты (для виджетов панели или внешних скриптов):

- `GET /__antigravity_proxy_health` - PID моста, порт, число активных соединений и статус kill-switch.
- `GET /__antigravity_proxy_killswitch` - текущее состояние kill-switch.
- `POST /__antigravity_proxy_killswitch` - переключение kill-switch с JSON-телом `{"blocked": true, "reason": "...", "country": "...", "ip": "..."}`.
- `GET /__antigravity_proxy_geo` - запрос гео через настроенный SOCKS5 (`api.country.is`, fallback: `ipwho.is`).

## Безопасность

- Не публикуйте `proxy.json` (`install.sh` выставляет права `600`, файл добавлен в `.gitignore`).
- Логи (`bridge.log`) ограничены 256 КБ и не содержат пароль от прокси (пишется только `auth=true/false`).
- У локальных эндпоинтов управления нет авторизации - доступ ограничен интерфейсом `127.0.0.1`.

## Удаление

```bash
bash ~/.local/share/antigravity-proxy/uninstall.sh
```

Удаляет `.desktop`-переопределения, обертку `agy`, записи из `PATH` и останавливает запущенный мост. Чтобы также удалить скрипты и `proxy.json`:

```bash
rm -rf ~/.local/share/antigravity-proxy
```

## Лицензия

[MIT](LICENSE)
