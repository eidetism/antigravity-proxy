'use strict';

const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const BASE_DIR = __dirname;
const CONFIG_PATH = path.join(BASE_DIR, 'proxy.json');
const BRIDGE_SCRIPT = path.join(BASE_DIR, 'socks-bridge.js');
const LOG_PATH = path.join(BASE_DIR, 'bridge.log');
const DEFAULT_EXTRA_FLAGS = [
  '--disable-quic',
  '--disable-background-timer-throttling',
  '--disable-renderer-backgrounding',
];
const REQUIRED_NO_PROXY = ['localhost', '127.0.0.1', '::1'];

function log(level, message) {
  try {
    fs.appendFileSync(LOG_PATH, `[${new Date().toISOString()}] [LAUNCHER/${level}] ${message}\n`, 'utf8');
  } catch (_) {}
}

function notify(title, body, urgency = 'normal') {
  try {
    const child = spawn('notify-send', ['-u', urgency, title, body], {
      detached: true,
      stdio: 'ignore',
    });
    child.on('error', () => {});
    child.unref();
  } catch (_) {}
}

function openConfigFile() {
  try {
    const child = spawn('xdg-open', [CONFIG_PATH], {
      detached: true,
      stdio: 'ignore',
    });
    child.on('error', () => {});
    child.unref();
  } catch (_) {}
}

function parseArgs(argv) {
  let execBin = null;
  let ensureBridgeOnly = false;
  const forwardedArgs = [];

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--ensure-bridge' && !execBin) {
      ensureBridgeOnly = true;
    } else if (arg === '--exec' && i + 1 < argv.length && !execBin) {
      execBin = argv[++i];
    } else if (arg.startsWith('--exec=') && !execBin) {
      execBin = arg.slice('--exec='.length);
    } else {
      forwardedArgs.push(arg);
    }
  }

  if (!ensureBridgeOnly && !execBin) {
    throw new Error('Usage: launcher.js --exec <binary> [args...] | launcher.js --ensure-bridge');
  }
  return { execBin, ensureBridgeOnly, forwardedArgs };
}

function readAndValidateConfig() {
  if (!fs.existsSync(CONFIG_PATH)) {
    throw new Error(`Файл настроек не найден: ${CONFIG_PATH}`);
  }
  const raw = fs.readFileSync(CONFIG_PATH, 'utf8').replace(/^\uFEFF/, '');
  let cfg;
  try {
    cfg = JSON.parse(raw);
  } catch (err) {
    throw new Error(`Ошибка JSON в proxy.json: ${err.message}`);
  }

  const socksHost = String(cfg.socksHost || '').trim();
  const socksPort = Number(cfg.socksPort);
  const localPort = Number(cfg.localPort || 17891);

  if (!socksHost || socksHost === 'YOUR_PROXY_HOST') {
    const err = new Error(`Заполни SOCKS5-прокси в ${CONFIG_PATH} и запусти приложение снова.`);
    err.needsConfig = true;
    throw err;
  }
  if (!Number.isInteger(socksPort) || socksPort < 1 || socksPort > 65535) {
    const err = new Error(`Некорректный socksPort (${cfg.socksPort}) в proxy.json.`);
    err.needsConfig = true;
    throw err;
  }
  if (!Number.isInteger(localPort) || localPort < 1 || localPort > 65535) {
    const err = new Error(`Некорректный localPort (${cfg.localPort}) в proxy.json.`);
    err.needsConfig = true;
    throw err;
  }

  return { socksHost, socksPort, localPort };
}

function checkBridgeHealth(localPort) {
  return new Promise((resolve) => {
    const req = http.get({
      hostname: '127.0.0.1',
      port: localPort,
      path: '/__antigravity_proxy_health',
      timeout: 500,
    }, (res) => {
      let body = '';
      res.on('data', (chunk) => { body += chunk; });
      res.on('end', () => {
        try {
          const parsed = JSON.parse(body);
          resolve(res.statusCode === 200 && parsed.ok === true);
        } catch (_) {
          resolve(false);
        }
      });
    });
    req.on('error', () => resolve(false));
    req.on('timeout', () => {
      req.destroy();
      resolve(false);
    });
  });
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function ensureBridgeRunning(localPort) {
  if (await checkBridgeHealth(localPort)) {
    return;
  }

  log('INFO', `Starting SOCKS5 bridge on 127.0.0.1:${localPort}`);
  const bridge = spawn(process.execPath, [BRIDGE_SCRIPT], {
    cwd: BASE_DIR,
    detached: true,
    stdio: 'ignore',
  });
  bridge.unref();

  for (let i = 0; i < 50; i++) {
    await sleep(100);
    if (await checkBridgeHealth(localPort)) {
      return;
    }
  }

  throw new Error(`Не удалось запустить локальный мост на 127.0.0.1:${localPort}. Проверь ${LOG_PATH}`);
}

function hasFlagKey(args, flag) {
  const eqIdx = flag.indexOf('=');
  const key = eqIdx === -1 ? flag : flag.slice(0, eqIdx);
  return args.some((arg) => arg === key || arg.startsWith(`${key}=`));
}

function mergeNoProxy(sourceEnv) {
  const existing = String(sourceEnv.NO_PROXY || sourceEnv.no_proxy || '');
  const entries = [];
  const seen = new Set();
  for (const part of [...existing.split(','), ...REQUIRED_NO_PROXY]) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const lower = trimmed.toLowerCase();
    if (!seen.has(lower)) {
      seen.add(lower);
      entries.push(trimmed);
    }
  }
  return entries.join(',');
}

function cleanStaleSingletonLock(execBin) {
  if (process.platform !== 'linux') return;
  const base = path.basename(execBin || '').toLowerCase();
  if (!base.includes('antigravity')) return;

  const xdgConfig = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config');
  const configDir = path.join(xdgConfig, 'Antigravity');
  const lockFile = path.join(configDir, 'SingletonLock');

  let stat;
  try {
    stat = fs.lstatSync(lockFile);
  } catch (_) {
    return;
  }
  if (!stat.isSymbolicLink()) return;

  let target;
  try {
    target = fs.readlinkSync(lockFile);
  } catch (_) {
    return;
  }

  const dashIdx = target.lastIndexOf('-');
  const pidStr = dashIdx !== -1 ? target.slice(dashIdx + 1) : '';
  if (!/^\d+$/.test(pidStr)) return;
  const pid = Number(pidStr);
  if (!Number.isInteger(pid) || pid <= 1) return;

  try {
    process.kill(pid, 0);
    return;
  } catch (err) {
    if (err && err.code !== 'ESRCH') {
      return;
    }
  }

  for (const name of ['SingletonLock', 'SingletonSocket', 'SingletonCookie']) {
    try {
      fs.unlinkSync(path.join(configDir, name));
    } catch (err) {
      if (!err || err.code !== 'ENOENT') {
        log('WARN', `Failed to remove stale ${name}: ${err.message}`);
      }
    }
  }
  log('INFO', `Removed stale SingletonLock for dead PID ${pid} in ${configDir}`);
}

async function main() {
  const { execBin, ensureBridgeOnly, forwardedArgs } = parseArgs(process.argv.slice(2));

  let cfg;
  try {
    cfg = readAndValidateConfig();
  } catch (err) {
    log('WARN', err.message);
    if (ensureBridgeOnly) {
      console.error(`ERROR: ${err.message}`);
    } else {
      notify('Antigravity Proxy — Настройка', err.message, 'normal');
      if (err.needsConfig) {
        openConfigFile();
      }
    }
    process.exit(1);
  }

  try {
    await ensureBridgeRunning(cfg.localPort);
  } catch (err) {
    log('ERROR', err.message);
    if (ensureBridgeOnly) {
      console.error(`ERROR: ${err.message}`);
    } else {
      notify('Antigravity Proxy — Ошибка', err.message, 'critical');
    }
    process.exit(1);
  }

  const proxyUrl = `http://127.0.0.1:${cfg.localPort}`;

  if (ensureBridgeOnly) {
    process.stdout.write(`${proxyUrl}\n`);
    return;
  }

  cleanStaleSingletonLock(execBin);

  const args = [
    `--proxy-server=${proxyUrl}`,
    '--proxy-bypass-list=localhost;127.0.0.1;::1;<local>',
  ];
  for (const flag of DEFAULT_EXTRA_FLAGS) {
    if (!hasFlagKey(forwardedArgs, flag)) {
      args.push(flag);
    }
  }
  args.push(...forwardedArgs);

  const noProxy = mergeNoProxy(process.env);
  const env = {
    ...process.env,
    HTTP_PROXY: proxyUrl,
    HTTPS_PROXY: proxyUrl,
    ALL_PROXY: proxyUrl,
    GRPC_PROXY: proxyUrl,
    http_proxy: proxyUrl,
    https_proxy: proxyUrl,
    all_proxy: proxyUrl,
    grpc_proxy: proxyUrl,
    NO_PROXY: noProxy,
    no_proxy: noProxy,
    NODE_USE_ENV_PROXY: '1',
  };

  log('INFO', `Launching ${execBin} with proxy ${proxyUrl}`);
  const app = spawn(execBin, args, {
    env,
    detached: true,
    stdio: 'ignore',
  });
  app.on('error', (err) => {
    log('ERROR', `Failed to spawn ${execBin}: ${err.message}`);
    notify('Antigravity Proxy — Ошибка', `Не удалось запустить ${execBin}: ${err.message}`, 'critical');
  });
  app.unref();
}

main().catch((err) => {
  log('ERROR', err.stack || err.message);
  notify('Antigravity Proxy — Ошибка', err.message, 'critical');
  process.exit(1);
});
