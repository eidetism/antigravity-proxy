'use strict';

const fs = require('fs');
const http = require('http');
const https = require('https');
const net = require('net');
const path = require('path');
const tls = require('tls');

const CONFIG_PATH = process.env.ANTIGRAVITY_PROXY_CONFIG || path.join(__dirname, 'proxy.json');
const LOG_PATH = process.env.ANTIGRAVITY_PROXY_LOG || path.join(__dirname, 'bridge.log');
const KILLSWITCH_PATH = process.env.ANTIGRAVITY_PROXY_KILLSWITCH || path.join(__dirname, 'killswitch.json');
const DISABLE_AUTO_EXIT = process.env.ANTIGRAVITY_PROXY_NO_AUTO_EXIT === '1';

const HANDSHAKE_TIMEOUT_MS = 15000;
const SOCKET_KEEPALIVE_MS = 15000;
const GEO_TIMEOUT_MS = 6000;
const MAX_CONTROL_BODY_BYTES = 8192;
const STARTUP_GRACE_MS = 60000;
const IDLE_CHECK_INTERVAL_MS = 30000;
const MAX_LOG_BYTES = 256 * 1024;
const WATCHED_PROCESS_PATTERNS = ['antigravity', 'thorium'];
const WATCHED_EXACT_NAMES = new Set(['agy']);

let cachedConfig = null;
let cachedMtimeMs = 0;
let lastStatCheck = 0;
let activeConnections = 0;
let emptyChecks = 0;
const activeSockets = new Set();
const startedAt = Date.now();
let killswitchState = {
  blocked: false,
  reason: '',
  country: '',
  ip: '',
  updatedAt: '',
};

function log(level, message) {
  try {
    if (fs.existsSync(LOG_PATH) && fs.statSync(LOG_PATH).size > MAX_LOG_BYTES) {
      fs.writeFileSync(LOG_PATH, '');
    }
    const line = `[${new Date().toISOString()}] [${level}] ${message}\n`;
    fs.appendFileSync(LOG_PATH, line, 'utf8');
  } catch (_) {}
}

function loadConfig(force = false) {
  const now = Date.now();
  if (!force && cachedConfig && now - lastStatCheck < 2000) {
    return cachedConfig;
  }
  lastStatCheck = now;

  const stat = fs.statSync(CONFIG_PATH);
  if (!force && cachedConfig && stat.mtimeMs === cachedMtimeMs) {
    return cachedConfig;
  }

  const raw = fs.readFileSync(CONFIG_PATH, 'utf8').replace(/^\uFEFF/, '');
  const parsed = JSON.parse(raw);

  const socksHost = String(parsed.socksHost || '').trim();
  const socksPort = Number(parsed.socksPort);
  const localPort = Number(parsed.localPort || 17891);
  const username = parsed.username != null ? String(parsed.username) : '';
  const password = parsed.password != null ? String(parsed.password) : '';

  if (!socksHost || socksHost === 'YOUR_PROXY_HOST') {
    throw new Error('socksHost is not configured in proxy.json');
  }
  if (!Number.isInteger(socksPort) || socksPort < 1 || socksPort > 65535) {
    throw new Error(`Invalid socksPort in proxy.json: ${parsed.socksPort}`);
  }
  if (!Number.isInteger(localPort) || localPort < 1 || localPort > 65535) {
    throw new Error(`Invalid localPort in proxy.json: ${parsed.localPort}`);
  }

  cachedConfig = { socksHost, socksPort, username, password, localPort };
  cachedMtimeMs = stat.mtimeMs;
  log('INFO', `Loaded config: socks5://${socksHost}:${socksPort} (auth=${Boolean(username || password)}) -> 127.0.0.1:${localPort}`);
  return cachedConfig;
}

function encodeIPv6(ip) {
  let addr = ip.toLowerCase();
  const zoneIdx = addr.indexOf('%');
  if (zoneIdx !== -1) addr = addr.slice(0, zoneIdx);

  const lastColon = addr.lastIndexOf(':');
  const tail = addr.slice(lastColon + 1);
  if (tail.includes('.')) {
    const octets = tail.split('.').map(Number);
    if (octets.length !== 4 || octets.some((n) => Number.isNaN(n) || n < 0 || n > 255)) {
      throw new Error(`Invalid IPv6 address: ${ip}`);
    }
    const hi = ((octets[0] << 8) | octets[1]).toString(16);
    const lo = ((octets[2] << 8) | octets[3]).toString(16);
    addr = `${addr.slice(0, lastColon + 1)}${hi}:${lo}`;
  }

  const parts = addr.split('::');
  if (parts.length > 2) throw new Error(`Invalid IPv6 address: ${ip}`);

  const left = parts[0] ? parts[0].split(':') : [];
  const right = parts.length === 2 && parts[1] ? parts[1].split(':') : [];
  const missing = 8 - (left.length + right.length);
  if (missing < 0) throw new Error(`Invalid IPv6 address: ${ip}`);

  const full = parts.length === 2
    ? [...left, ...new Array(missing).fill('0'), ...right]
    : left;
  if (full.length !== 8) throw new Error(`Invalid IPv6 address: ${ip}`);

  const buf = Buffer.alloc(16);
  for (let i = 0; i < 8; i++) {
    const val = parseInt(full[i], 16);
    if (Number.isNaN(val) || val < 0 || val > 0xffff) {
      throw new Error(`Invalid IPv6 hextet in ${ip}`);
    }
    buf.writeUInt16BE(val, i * 2);
  }
  return buf;
}

function buildSocks5ConnectRequest(targetHost, targetPort) {
  const cleanHost = targetHost.startsWith('[') && targetHost.endsWith(']')
    ? targetHost.slice(1, -1)
    : targetHost;

  let atyp;
  let addrBuf;

  if (net.isIPv4(cleanHost)) {
    atyp = 0x01;
    addrBuf = Buffer.from(cleanHost.split('.').map(Number));
  } else if (net.isIPv6(cleanHost)) {
    atyp = 0x04;
    addrBuf = encodeIPv6(cleanHost);
  } else {
    const domainBuf = Buffer.from(cleanHost, 'utf8');
    if (domainBuf.length > 255) {
      throw new Error(`Target hostname too long: ${cleanHost}`);
    }
    atyp = 0x03;
    addrBuf = Buffer.concat([Buffer.from([domainBuf.length]), domainBuf]);
  }

  const portBuf = Buffer.alloc(2);
  portBuf.writeUInt16BE(targetPort, 0);

  return Buffer.concat([
    Buffer.from([0x05, 0x01, 0x00, atyp]),
    addrBuf,
    portBuf,
  ]);
}

const SOCKS5_ERRORS = {
  0x01: 'General SOCKS server failure',
  0x02: 'Connection not allowed by ruleset',
  0x03: 'Network unreachable',
  0x04: 'Host unreachable',
  0x05: 'Connection refused',
  0x06: 'TTL expired',
  0x07: 'Command not supported',
  0x08: 'Address type not supported',
};

function connectViaSocks5(targetHost, targetPort, cfg, callback) {
  let done = false;
  let stage = 'greeting';
  let buffer = Buffer.alloc(0);

  const socket = net.createConnection({
    host: cfg.socksHost,
    port: cfg.socksPort,
  });

  socket.setNoDelay(true);
  socket.setKeepAlive(true, SOCKET_KEEPALIVE_MS);
  socket.setTimeout(HANDSHAKE_TIMEOUT_MS);

  function finish(err, extra) {
    if (done) return;
    done = true;
    socket.removeListener('data', onData);
    socket.removeListener('error', onError);
    socket.removeListener('timeout', onTimeout);
    socket.removeListener('close', onClose);
    socket.setTimeout(0);

    if (err) {
      socket.destroy();
      callback(err);
      return;
    }

    if (extra && extra.length > 0) {
      socket.unshift(extra);
    }
    callback(null, socket);
  }

  function onError(err) { finish(err); }
  function onTimeout() { finish(new Error(`SOCKS5 handshake timed out (${cfg.socksHost}:${cfg.socksPort})`)); }
  function onClose() { finish(new Error('SOCKS5 connection closed during handshake')); }

  function sendConnect() {
    stage = 'connect';
    try {
      socket.write(buildSocks5ConnectRequest(targetHost, targetPort));
    } catch (err) {
      finish(err);
    }
  }

  function onData(chunk) {
    buffer = Buffer.concat([buffer, chunk]);

    while (!done) {
      if (stage === 'greeting') {
        if (buffer.length < 2) return;
        const ver = buffer[0];
        const method = buffer[1];
        buffer = buffer.subarray(2);

        if (ver !== 0x05) {
          finish(new Error(`Invalid SOCKS version from server: ${ver}`));
          return;
        }
        if (method === 0x00) {
          sendConnect();
          continue;
        }
        if (method === 0x02) {
          const uBuf = Buffer.from(cfg.username, 'utf8');
          const pBuf = Buffer.from(cfg.password, 'utf8');
          if (uBuf.length > 255 || pBuf.length > 255) {
            finish(new Error('SOCKS5 username or password exceeds 255 bytes'));
            return;
          }
          stage = 'auth';
          socket.write(Buffer.concat([
            Buffer.from([0x01, uBuf.length]),
            uBuf,
            Buffer.from([pBuf.length]),
            pBuf,
          ]));
          continue;
        }
        finish(new Error(`SOCKS5 server rejected authentication methods (0x${method.toString(16)})`));
        return;
      }

      if (stage === 'auth') {
        if (buffer.length < 2) return;
        const ver = buffer[0];
        const status = buffer[1];
        buffer = buffer.subarray(2);

        if (ver !== 0x01 || status !== 0x00) {
          finish(new Error(`SOCKS5 authentication failed (status=0x${status.toString(16)})`));
          return;
        }
        sendConnect();
        continue;
      }

      if (stage === 'connect') {
        if (buffer.length < 4) return;
        const ver = buffer[0];
        const rep = buffer[1];
        const atyp = buffer[3];

        if (ver !== 0x05) {
          finish(new Error(`Invalid SOCKS5 reply version: ${ver}`));
          return;
        }

        let needed;
        if (atyp === 0x01) {
          needed = 10;
        } else if (atyp === 0x04) {
          needed = 22;
        } else if (atyp === 0x03) {
          if (buffer.length < 5) return;
          needed = 5 + buffer[4] + 2;
        } else {
          finish(new Error(`Unknown SOCKS5 reply ATYP: 0x${atyp.toString(16)}`));
          return;
        }

        if (buffer.length < needed) return;

        const extra = buffer.subarray(needed);
        if (rep !== 0x00) {
          const reason = SOCKS5_ERRORS[rep] || `Code 0x${rep.toString(16)}`;
          const targetErr = new Error(`SOCKS5 CONNECT to ${targetHost}:${targetPort} failed: ${reason}`);
          targetErr.isTargetReply = true;
          finish(targetErr);
          return;
        }

        finish(null, extra);
        return;
      }
    }
  }

  socket.on('error', onError);
  socket.on('timeout', onTimeout);
  socket.on('close', onClose);
  socket.on('data', onData);

  socket.on('connect', () => {
    const hasAuth = Boolean(cfg.username || cfg.password);
    const greeting = hasAuth
      ? Buffer.from([0x05, 0x02, 0x00, 0x02])
      : Buffer.from([0x05, 0x01, 0x00]);
    socket.write(greeting);
  });
}

function parseConnectTarget(authority) {
  if (authority.startsWith('[')) {
    const closeIdx = authority.indexOf(']');
    if (closeIdx === -1) return null;
    const host = authority.slice(1, closeIdx);
    const portPart = authority.slice(closeIdx + 1);
    const port = portPart.startsWith(':') ? Number(portPart.slice(1)) : 443;
    return Number.isInteger(port) && port > 0 && port <= 65535 ? { host, port } : null;
  }
  const idx = authority.lastIndexOf(':');
  if (idx === -1) return { host: authority, port: 443 };
  const host = authority.slice(0, idx);
  const port = Number(authority.slice(idx + 1));
  return host && Number.isInteger(port) && port > 0 && port <= 65535 ? { host, port } : null;
}

function trackConnection(socket) {
  activeConnections++;
  activeSockets.add(socket);
  let decremented = false;
  socket.once('close', () => {
    activeSockets.delete(socket);
    if (!decremented) {
      decremented = true;
      activeConnections = Math.max(0, activeConnections - 1);
    }
  });
}

function destroyActiveConnections() {
  for (const sock of Array.from(activeSockets)) {
    try {
      if (!sock.destroyed) sock.destroy();
    } catch (_) {}
  }
  activeSockets.clear();
}

function persistKillswitch() {
  try {
    fs.mkdirSync(path.dirname(KILLSWITCH_PATH), { recursive: true });
    fs.writeFileSync(KILLSWITCH_PATH, JSON.stringify(killswitchState, null, 2) + '\n', { mode: 0o600 });
  } catch (err) {
    log('WARN', `Failed to persist killswitch.json: ${err.message}`);
  }
}

function loadPersistedKillswitch() {
  try {
    if (!fs.existsSync(KILLSWITCH_PATH)) return;
    const parsed = JSON.parse(fs.readFileSync(KILLSWITCH_PATH, 'utf8'));
    if (parsed && typeof parsed === 'object') {
      killswitchState = {
        blocked: Boolean(parsed.blocked),
        reason: String(parsed.reason || ''),
        country: String(parsed.country || ''),
        ip: String(parsed.ip || ''),
        updatedAt: String(parsed.updatedAt || ''),
      };
      if (killswitchState.blocked) {
        log('WARN', `Restored active kill-switch from disk: ${killswitchState.country || 'ERR'} (${killswitchState.reason})`);
      }
    }
  } catch (err) {
    log('WARN', `Failed to load killswitch.json: ${err.message}`);
  }
}

function setKillswitch(nextState) {
  killswitchState = {
    blocked: Boolean(nextState.blocked),
    reason: String(nextState.reason || ''),
    country: String(nextState.country || ''),
    ip: String(nextState.ip || ''),
    updatedAt: String(nextState.updatedAt || new Date().toISOString()),
  };
  persistKillswitch();
  if (killswitchState.blocked) {
    log('WARN', `Kill-switch ENABLED (${killswitchState.country || 'ERR'}): ${killswitchState.reason}`);
    destroyActiveConnections();
  } else {
    log('INFO', `Kill-switch DISABLED (${killswitchState.country || '?'})`);
  }
}

function httpsJsonViaSocks5(hostname, reqPath, cfg) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (err, data) => {
      if (settled) return;
      settled = true;
      if (err) reject(err);
      else resolve(data);
    };

    connectViaSocks5(hostname, 443, cfg, (err, socksSocket) => {
      if (err) {
        finish(err);
        return;
      }

      const tlsSocket = tls.connect({
        socket: socksSocket,
        servername: hostname,
      });

      const req = https.request(
        {
          hostname,
          port: 443,
          path: reqPath,
          method: 'GET',
          headers: {
            'User-Agent': 'antigravity-guard/1.0',
            Accept: 'application/json',
            Connection: 'close',
          },
          createConnection: () => tlsSocket,
        },
        (res) => {
          const chunks = [];
          let total = 0;
          res.on('data', (chunk) => {
            total += chunk.length;
            if (total > MAX_CONTROL_BODY_BYTES) {
              req.destroy(new Error(`Geo response exceeded ${MAX_CONTROL_BODY_BYTES} bytes`));
              return;
            }
            chunks.push(chunk);
          });
          res.on('end', () => {
            const raw = Buffer.concat(chunks).toString('utf8');
            if ((res.statusCode || 0) < 200 || (res.statusCode || 0) >= 300) {
              finish(new Error(`HTTP ${res.statusCode}`));
              return;
            }
            try {
              finish(null, raw ? JSON.parse(raw) : {});
            } catch (parseErr) {
              finish(new Error(`Invalid JSON: ${parseErr.message}`));
            }
          });
        }
      );

      req.setTimeout(GEO_TIMEOUT_MS, () => {
        req.destroy(new Error(`Geo request timeout (${hostname})`));
      });
      req.on('error', (reqErr) => {
        if (!tlsSocket.destroyed) tlsSocket.destroy();
        if (!socksSocket.destroyed) socksSocket.destroy();
        finish(reqErr);
      });
      req.end();
    });
  });
}

async function fetchGeoViaSocks5(cfg) {
  const errors = [];
  try {
    const data = await httpsJsonViaSocks5('api.country.is', '/', cfg);
    if (data && data.ip && data.country) {
      return {
        ok: true,
        ip: String(data.ip),
        country: String(data.country).toUpperCase(),
        countryName: '',
        source: 'api.country.is',
      };
    }
    throw new Error('Missing ip/country in api.country.is response');
  } catch (err) {
    errors.push(`api.country.is: ${err.message}`);
  }

  try {
    const data = await httpsJsonViaSocks5('ipwho.is', '/', cfg);
    if (data && data.success === false) {
      throw new Error(data.message || 'success=false');
    }
    if (data && data.ip && data.country_code) {
      return {
        ok: true,
        ip: String(data.ip),
        country: String(data.country_code).toUpperCase(),
        countryName: String(data.country || ''),
        source: 'ipwho.is',
      };
    }
    throw new Error('Missing ip/country_code in ipwho.is response');
  } catch (err) {
    errors.push(`ipwho.is: ${err.message}`);
  }

  throw new Error(errors.join('; '));
}

function sendJson(res, statusCode, obj) {
  const payload = JSON.stringify(obj);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json',
    'Content-Length': Buffer.byteLength(payload),
  });
  res.end(payload);
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > MAX_CONTROL_BODY_BYTES) {
        reject(new Error('Request body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      try {
        resolve(raw ? JSON.parse(raw) : {});
      } catch (err) {
        reject(new Error(`Invalid JSON: ${err.message}`));
      }
    });
    req.on('error', reject);
  });
}

function isAnyWatchedProcessRunningLinux() {
  try {
    const entries = fs.readdirSync('/proc');
    const selfPid = String(process.pid);
    for (const entry of entries) {
      if (entry === selfPid || !/^\d+$/.test(entry)) continue;
      try {
        const rawCmdline = fs.readFileSync(`/proc/${entry}/cmdline`, 'utf8');
        if (!rawCmdline) continue;
        const argv0 = rawCmdline.split('\0')[0] || '';
        const base = path.basename(argv0).toLowerCase();
        if (base === 'node' || base === 'nodejs' || base === 'bash' || base === 'sh') continue;
        if (WATCHED_EXACT_NAMES.has(base) || WATCHED_PROCESS_PATTERNS.some((p) => base.includes(p))) {
          return true;
        }
      } catch (_) {
        // Process may have exited or belong to another user
      }
    }
  } catch (_) {
    return true;
  }
  return false;
}

function startServer() {
  const initialCfg = loadConfig(true);
  loadPersistedKillswitch();

  const server = http.createServer((req, res) => {
    if (req.url === '/__antigravity_proxy_health') {
      sendJson(res, 200, {
        ok: true,
        pid: process.pid,
        localPort: initialCfg.localPort,
        activeConnections,
        blocked: killswitchState.blocked,
      });
      return;
    }

    if (req.url === '/__antigravity_proxy_killswitch') {
      if (req.method === 'GET') {
        sendJson(res, 200, { ok: true, ...killswitchState });
        return;
      }
      if (req.method === 'POST') {
        readJsonBody(req)
          .then((body) => {
            setKillswitch({
              blocked: Boolean(body && body.blocked),
              reason: body && body.reason ? String(body.reason) : '',
              country: body && body.country ? String(body.country) : '',
              ip: body && body.ip ? String(body.ip) : '',
              updatedAt: body && body.updatedAt ? String(body.updatedAt) : new Date().toISOString(),
            });
            sendJson(res, 200, { ok: true, ...killswitchState });
          })
          .catch((err) => {
            sendJson(res, 400, { ok: false, error: err.message });
          });
        return;
      }
      sendJson(res, 405, { ok: false, error: 'Method Not Allowed' });
      return;
    }

    if (req.url === '/__antigravity_proxy_geo') {
      let cfg;
      try {
        cfg = loadConfig();
      } catch (err) {
        sendJson(res, 502, { ok: false, error: err.message });
        return;
      }
      fetchGeoViaSocks5(cfg)
        .then((geo) => sendJson(res, 200, geo))
        .catch((err) => sendJson(res, 502, { ok: false, error: err.message }));
      return;
    }

    if (killswitchState.blocked) {
      res.writeHead(403, { 'Content-Type': 'text/plain' });
      res.end(`Blocked by Antigravity Guard: ${killswitchState.reason || killswitchState.country || 'blocked'}`);
      return;
    }

    let cfg;
    try {
      cfg = loadConfig();
    } catch (err) {
      log('ERROR', `Config reload error: ${err.message}`);
      res.writeHead(502, { 'Content-Type': 'text/plain' });
      res.end('Proxy configuration error');
      return;
    }

    let targetUrl;
    try {
      targetUrl = new URL(req.url.startsWith('http://') || req.url.startsWith('https://')
        ? req.url
        : `http://${req.headers.host}${req.url}`);
    } catch (_) {
      res.writeHead(400, { 'Content-Type': 'text/plain' });
      res.end('Bad Request');
      return;
    }

    const targetHost = targetUrl.hostname;
    const targetPort = Number(targetUrl.port) || (targetUrl.protocol === 'https:' ? 443 : 80);

    const headers = { ...req.headers };
    delete headers['proxy-connection'];
    delete headers['proxy-authorization'];
    headers.host = targetUrl.host;

    connectViaSocks5(targetHost, targetPort, cfg, (err, socksSocket) => {
      if (err) {
        log('ERROR', `HTTP ${req.method} ${targetHost}:${targetPort} failed: ${err.message}`);
        if (!err.isTargetReply) {
          setKillswitch({
            blocked: true,
            country: 'ERR',
            ip: '',
            reason: `SOCKS5 error: ${err.message}`,
          });
        }
        if (!res.headersSent) {
          res.writeHead(502, { 'Content-Type': 'text/plain' });
          res.end(`Bad Gateway: ${err.message}`);
        } else {
          res.destroy();
        }
        return;
      }

      trackConnection(socksSocket);

      const proxyReq = http.request({
        method: req.method,
        path: `${targetUrl.pathname}${targetUrl.search}`,
        headers,
        createConnection: () => socksSocket,
      }, (proxyRes) => {
        res.writeHead(proxyRes.statusCode || 502, proxyRes.headers);
        proxyRes.pipe(res);
      });

      proxyReq.on('error', (proxyErr) => {
        log('ERROR', `HTTP upstream error (${targetHost}:${targetPort}): ${proxyErr.message}`);
        if (!res.headersSent) {
          res.writeHead(502, { 'Content-Type': 'text/plain' });
          res.end('Bad Gateway');
        } else {
          res.destroy();
        }
        socksSocket.destroy();
      });

      req.on('aborted', () => {
        proxyReq.destroy();
        socksSocket.destroy();
      });

      req.pipe(proxyReq);
    });
  });

  server.on('connect', (req, clientSocket, head) => {
    if (killswitchState.blocked) {
      clientSocket.end('HTTP/1.1 403 Forbidden\r\nContent-Type: text/plain\r\n\r\nBlocked by Antigravity Guard\r\n');
      return;
    }

    trackConnection(clientSocket);

    const target = parseConnectTarget(req.url || '');
    if (!target) {
      clientSocket.end('HTTP/1.1 400 Bad Request\r\n\r\n');
      return;
    }

    let cfg;
    try {
      cfg = loadConfig();
    } catch (err) {
      log('ERROR', `Config reload error: ${err.message}`);
      clientSocket.end('HTTP/1.1 502 Bad Gateway\r\n\r\n');
      return;
    }

    clientSocket.setNoDelay(true);
    clientSocket.setKeepAlive(true, SOCKET_KEEPALIVE_MS);

    let clientClosed = false;
    clientSocket.once('close', () => { clientClosed = true; });
    clientSocket.on('error', () => { clientClosed = true; });

    connectViaSocks5(target.host, target.port, cfg, (err, socksSocket) => {
      if (err) {
        log('ERROR', `CONNECT ${target.host}:${target.port} failed: ${err.message}`);
        if (!err.isTargetReply) {
          setKillswitch({
            blocked: true,
            country: 'ERR',
            ip: '',
            reason: `SOCKS5 error: ${err.message}`,
          });
        }
        if (!clientClosed && clientSocket.writable) {
          clientSocket.end('HTTP/1.1 502 Bad Gateway\r\n\r\n');
        }
        return;
      }

      if (clientClosed) {
        socksSocket.destroy();
        return;
      }

      trackConnection(socksSocket);

      const cleanup = () => {
        if (!clientSocket.destroyed) clientSocket.destroy();
        if (!socksSocket.destroyed) socksSocket.destroy();
      };

      socksSocket.on('error', cleanup);
      clientSocket.on('error', cleanup);
      socksSocket.on('close', () => {
        if (!clientSocket.destroyed) clientSocket.end();
      });
      clientSocket.on('close', () => {
        if (!socksSocket.destroyed) socksSocket.end();
      });

      clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head && head.length > 0) {
        socksSocket.write(head);
      }

      socksSocket.pipe(clientSocket);
      clientSocket.pipe(socksSocket);
    });
  });

  server.on('clientError', (_err, socket) => {
    if (socket.writable) {
      socket.end('HTTP/1.1 400 Bad Request\r\n\r\n');
    } else {
      socket.destroy();
    }
  });

  server.on('error', (err) => {
    log('ERROR', `Server listen error on 127.0.0.1:${initialCfg.localPort}: ${err.message}`);
    process.exit(1);
  });

  server.listen(initialCfg.localPort, '127.0.0.1', () => {
    log('INFO', `Bridge listening on 127.0.0.1:${initialCfg.localPort} (pid=${process.pid})`);
  });

  if (!DISABLE_AUTO_EXIT && process.platform === 'linux') {
    const timer = setInterval(() => {
      if (Date.now() - startedAt < STARTUP_GRACE_MS) return;
      if (activeConnections > 0) {
        emptyChecks = 0;
        return;
      }
      if (isAnyWatchedProcessRunningLinux()) {
        emptyChecks = 0;
      } else {
        emptyChecks++;
        if (emptyChecks >= 2) {
          log('INFO', 'No watched apps (Antigravity/Thorium/agy) are running; shutting down proxy bridge.');
          server.close(() => process.exit(0));
          setTimeout(() => process.exit(0), 2000).unref();
        }
      }
    }, IDLE_CHECK_INTERVAL_MS);
    timer.unref();
  }
}

process.on('uncaughtException', (err) => {
  log('ERROR', `Uncaught exception: ${err.stack || err.message}`);
});

process.on('unhandledRejection', (reason) => {
  log('ERROR', `Unhandled rejection: ${reason}`);
});

startServer();
