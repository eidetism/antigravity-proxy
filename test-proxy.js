'use strict';

const fs = require('fs');
const http = require('http');
const tls = require('tls');
const path = require('path');
const { spawn } = require('child_process');

const BASE_DIR = __dirname;
const CONFIG_PATH = path.join(BASE_DIR, 'proxy.json');
const BRIDGE_SCRIPT = path.join(BASE_DIR, 'socks-bridge.js');

function checkHealth(port) {
  return new Promise((resolve) => {
    const req = http.get({ hostname: '127.0.0.1', port, path: '/__antigravity_proxy_health', timeout: 500 }, (res) => {
      res.resume();
      resolve(res.statusCode === 200);
    });
    req.on('error', () => resolve(false));
    req.on('timeout', () => { req.destroy(); resolve(false); });
  });
}

function httpsViaProxy(localPort, host, urlPath) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1',
      port: localPort,
      method: 'CONNECT',
      path: `${host}:443`,
      timeout: 15000,
    });

    req.on('connect', (res, socket) => {
      if (res.statusCode !== 200) {
        socket.destroy();
        reject(new Error(`Proxy CONNECT returned HTTP ${res.statusCode}`));
        return;
      }
      const tlsSocket = tls.connect({ socket, servername: host }, () => {
        tlsSocket.write(`GET ${urlPath} HTTP/1.1\r\nHost: ${host}\r\nConnection: close\r\n\r\n`);
      });
      let data = '';
      tlsSocket.on('data', (chunk) => { data += chunk.toString('utf8'); });
      tlsSocket.on('end', () => {
        const bodyIdx = data.indexOf('\r\n\r\n');
        resolve(bodyIdx !== -1 ? data.slice(bodyIdx + 4).trim() : data.trim());
      });
      tlsSocket.on('error', reject);
    });

    req.on('error', reject);
    req.on('timeout', () => req.destroy(new Error('Connection timed out')));
    req.end();
  });
}

async function main() {
  const raw = fs.readFileSync(CONFIG_PATH, 'utf8').replace(/^\uFEFF/, '');
  const cfg = JSON.parse(raw);

  if (!cfg.socksHost || cfg.socksHost === 'YOUR_PROXY_HOST') {
    console.error(`ERROR: Fill in socksHost, socksPort, username, and password in ${CONFIG_PATH} first.`);
    process.exit(1);
  }

  const localPort = Number(cfg.localPort || 17891);
  let spawnedBridge = null;

  if (!(await checkHealth(localPort))) {
    console.log(`Starting local bridge on 127.0.0.1:${localPort}...`);
    spawnedBridge = spawn(process.execPath, [BRIDGE_SCRIPT], {
      cwd: BASE_DIR,
      stdio: 'ignore',
      env: { ...process.env, ANTIGRAVITY_PROXY_NO_AUTO_EXIT: '1' },
    });
    for (let i = 0; i < 40; i++) {
      await new Promise((r) => setTimeout(r, 100));
      if (await checkHealth(localPort)) break;
    }
  }

  if (!(await checkHealth(localPort))) {
    console.error('ERROR: Local bridge failed to start. See bridge.log');
    if (spawnedBridge) spawnedBridge.kill();
    process.exit(1);
  }

  console.log(`Testing HTTPS via socks5://${cfg.socksHost}:${cfg.socksPort}...`);
  try {
    const ip = await httpsViaProxy(localPort, 'api.ipify.org', '/?format=text');
    console.log(`SUCCESS! External IP through proxy: ${ip}`);
  } catch (err) {
    console.error(`FAILED: ${err.message}`);
    console.error('Check proxy.json credentials and bridge.log for details.');
    process.exitCode = 1;
  } finally {
    if (spawnedBridge) spawnedBridge.kill();
  }
}

main().catch((err) => {
  console.error(err.message);
  process.exit(1);
});
