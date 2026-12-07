// HTTPS 集成测试：强制 HTTPS、反向代理 X-Forwarded-Proto、直接 TLS 与 Secure Cookie。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import http from 'node:http';
import https from 'node:https';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';

const testDir = path.dirname(fileURLToPath(import.meta.url));
const serverNodeRoot = path.resolve(testDir, '..');
const distDir = path.join(serverNodeRoot, 'dist');
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const TOKEN = 'https-token-0123456789abcdef';

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

function request(port, rawPath, options = {}, secure = false) {
  const method = options.method || 'GET';
  const headers = { ...(options.headers || {}) };
  const body = options.body;
  if (body != null && headers['Content-Length'] == null) {
    headers['Content-Length'] = Buffer.byteLength(body);
  }
  const client = secure ? https : http;
  const requestOptions = {
    host: '127.0.0.1',
    port,
    path: rawPath,
    method,
    headers,
    ...(secure ? { rejectUnauthorized: false } : {}),
  };
  return new Promise((resolve, reject) => {
    const req = client.request(requestOptions, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => resolve({
        status: res.statusCode || 0,
        headers: res.headers,
        body: Buffer.concat(chunks),
      }));
    });
    req.setTimeout(5000, () => req.destroy(new Error('request timeout: ' + rawPath)));
    req.once('error', reject);
    if (body != null) req.write(body);
    req.end();
  });
}

function prepareApp(base) {
  const appDir = path.join(base, 'app');
  const targetDist = path.join(appDir, 'server-node', 'dist');
  fs.mkdirSync(path.dirname(targetDist), { recursive: true });
  fs.cpSync(distDir, targetDist, { recursive: true });
  fs.mkdirSync(path.join(appDir, 'server'), { recursive: true });
  fs.writeFileSync(path.join(appDir, 'server', 'rooms.json'), JSON.stringify({ rooms: [] }), 'utf8');
  fs.mkdirSync(path.join(appDir, 'recordings'), { recursive: true });
  return { appDir, targetDist };
}

function spawnServer(t, base, extraEnv = {}) {
  const app = prepareApp(base);
  const holder = { child: null, log: '', port: 0 };
  holder.ready = freePort().then(port => {
    holder.port = port;
    const child = spawn(process.execPath, [path.join(app.targetDist, 'main.js')], {
      cwd: app.targetDist,
      env: {
        ...process.env,
        PORT: String(port),
        HOST: '127.0.0.1',
        RECORDINGS_ROOT: '',
        LIVE_MONITOR_TOKEN: '',
        LIVE_MONITOR_CORE: '',
        ...extraEnv,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    holder.child = child;
    child.stdout.on('data', chunk => { holder.log += chunk.toString(); });
    child.stderr.on('data', chunk => { holder.log += chunk.toString(); });
    return holder;
  });
  t.after(async () => {
    const child = holder.child;
    if (child && child.exitCode === null) {
      try {
        child.kill();
        await Promise.race([once(child, 'exit'), delay(2000)]);
      } catch { /* ignore */ }
    }
    await delay(300);
    try {
      fs.rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    } catch { /* best effort */ }
  });
  return holder;
}

async function waitExit(holder, timeoutMs = 8000) {
  await holder.ready;
  if (holder.child.exitCode !== null) return holder.child.exitCode;
  const code = await Promise.race([
    once(holder.child, 'exit').then(([value]) => value),
    delay(timeoutMs).then(() => null),
  ]);
  await delay(100);
  return code;
}

async function waitHealth(holder, secure = false, headers = {}) {
  await holder.ready;
  const deadline = Date.now() + 10000;
  while (Date.now() < deadline) {
    if (holder.child.exitCode !== null) throw new Error('server exited early:\n' + holder.log);
    try {
      if ((await request(holder.port, '/api/health', { headers }, secure)).status === 200) return;
    } catch { /* retry */ }
    await delay(200);
  }
  throw new Error('server did not start:\n' + holder.log);
}

test('https: REQUIRE_HTTPS without TLS or trusted proxy refuses to start', { timeout: 30000 }, async t => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'https-misconfig-'));
  const holder = spawnServer(t, base, { LIVE_MONITOR_REQUIRE_HTTPS: '1' });
  const code = await waitExit(holder);
  assert.equal(code, 1);
  assert.match(holder.log, /REQUIRE_HTTPS=1|TLS/);
});

test('https: trusted proxy can enforce HTTPS and receives HSTS/Secure cookies', { timeout: 30000 }, async t => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'https-proxy-'));
  const holder = spawnServer(t, base, {
    LIVE_MONITOR_TOKEN: TOKEN,
    LIVE_MONITOR_TRUST_PROXY: '1',
    LIVE_MONITOR_REQUIRE_HTTPS: '1',
  });
  await waitHealth(holder, false, {
    'X-Forwarded-Proto': 'https',
    Authorization: 'Bearer ' + TOKEN,
  });

  assert.equal((await request(holder.port, '/api/health')).status, 426);

  const secure = await request(holder.port, '/api/health', {
    headers: { 'X-Forwarded-Proto': 'https', Authorization: 'Bearer ' + TOKEN },
  });
  assert.equal(secure.status, 200);
  assert.equal(secure.headers['strict-transport-security'], 'max-age=15552000');

  const login = await request(holder.port, '/api/login', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json',
      'X-Forwarded-Proto': 'https',
      'X-Forwarded-For': '198.51.100.8',
    },
    body: JSON.stringify({ token: TOKEN }),
  });
  assert.equal(login.status, 200);
  assert.match(String(login.headers['set-cookie']), /lm_session=[a-f0-9]{64}.*;\s*Secure/i);
});

test('https: direct TLS serves requests and marks cookies Secure', { timeout: 40000 }, async t => {
  if (spawnSync('openssl', ['version'], { stdio: 'ignore' }).status !== 0) {
    t.diagnostic('openssl not available; direct TLS test skipped');
    return;
  }
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'https-direct-'));
  const cert = path.join(base, 'cert.pem');
  const key = path.join(base, 'key.pem');
  const generated = spawnSync('openssl', [
    'req', '-x509', '-newkey', 'rsa:2048', '-nodes',
    '-keyout', key, '-out', cert, '-days', '1', '-subj', '/CN=localhost',
  ], { stdio: 'ignore' });
  assert.equal(generated.status, 0);

  const holder = spawnServer(t, base, {
    LIVE_MONITOR_TOKEN: TOKEN,
    LIVE_MONITOR_REQUIRE_HTTPS: '1',
    LIVE_MONITOR_TLS_CERT: cert,
    LIVE_MONITOR_TLS_KEY: key,
  });
  await waitHealth(holder, true, { Authorization: 'Bearer ' + TOKEN });
  assert.match(holder.log, /https:\/\/127\.0\.0\.1:/);

  const health = await request(holder.port, '/api/health', {
    headers: { Authorization: 'Bearer ' + TOKEN },
  }, true);
  assert.equal(health.status, 200);
  assert.equal(health.headers['strict-transport-security'], 'max-age=15552000');

  const login = await request(holder.port, '/api/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({ token: TOKEN }),
  }, true);
  assert.equal(login.status, 200);
  assert.match(String(login.headers['set-cookie']), /lm_session=[a-f0-9]{64}.*;\s*Secure/i);
});
