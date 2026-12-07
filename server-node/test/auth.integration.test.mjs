// 鉴权集成测试：反代绕过、登录限速、会话 Cookie、退出登录。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';

const testDir = path.dirname(fileURLToPath(import.meta.url));
const serverNodeRoot = path.resolve(testDir, '..');
const distDir = path.join(serverNodeRoot, 'dist');
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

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

function request(port, rawPath, options = {}) {
  const method = options.method || 'GET';
  const headers = { ...(options.headers || {}) };
  const body = options.body;
  if (body != null && headers['Content-Length'] == null) {
    headers['Content-Length'] = Buffer.byteLength(body);
  }
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: rawPath, method, headers }, res => {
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

function cookieFrom(res) {
  const raw = res.headers['set-cookie'];
  const list = Array.isArray(raw) ? raw : (raw ? [raw] : []);
  const session = list.find(value => value.startsWith('lm_session='));
  return session ? session.split(';')[0] : '';
}

async function startServer(t, extraEnv = {}) {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'auth-test-'));
  const appDir = path.join(temp, 'app');
  const targetDist = path.join(appDir, 'server-node', 'dist');
  fs.mkdirSync(path.dirname(targetDist), { recursive: true });
  fs.cpSync(distDir, targetDist, { recursive: true });
  fs.mkdirSync(path.join(appDir, 'server'), { recursive: true });
  fs.writeFileSync(path.join(appDir, 'server', 'rooms.json'), JSON.stringify({ rooms: [] }), 'utf8');
  const recordings = path.join(appDir, 'recordings');
  fs.mkdirSync(recordings, { recursive: true });

  const port = await freePort();
  const child = spawn(process.execPath, [path.join(targetDist, 'main.js')], {
    cwd: targetDist,
    env: {
      ...process.env,
      PORT: String(port),
      HOST: '127.0.0.1',
      RECORDINGS_ROOT: recordings,
      LIVE_MONITOR_TOKEN: '',
      LIVE_MONITOR_CORE: '',
      LIVE_MONITOR_TRUST_PROXY: '',
      LIVE_MONITOR_COOKIE_SECURE: '',
      ...extraEnv,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = '';
  child.stdout.on('data', chunk => { log += chunk.toString(); });
  child.stderr.on('data', chunk => { log += chunk.toString(); });

  t.after(async () => {
    try {
      child.kill();
      await Promise.race([once(child, 'exit'), delay(2000)]);
    } catch { /* ignore */ }
    fs.rmSync(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  const token = extraEnv.LIVE_MONITOR_TOKEN || '';
  const authHeaders = token ? { Authorization: 'Bearer ' + token } : {};
  let ready = false;
  for (let i = 0; i < 40; i++) {
    try {
      const health = await request(port, '/api/health', { headers: authHeaders });
      if (health.status === 200) { ready = true; break; }
    } catch { /* retry */ }
    await delay(250);
  }
  assert.ok(ready, 'server did not start:\n' + log);
  return { port, token };
}

test('auth: no token accepts local direct access but blocks proxy headers and external Host', { timeout: 30000 }, async t => {
  const { port } = await startServer(t);

  assert.equal((await request(port, '/api/health')).status, 200);
  const authStatus = await request(port, '/api/auth');
  assert.equal(authStatus.status, 200);
  assert.equal(JSON.parse(authStatus.body.toString()).data.enabled, false);

  assert.equal((await request(port, '/api/health', {
    headers: { 'X-Forwarded-For': '203.0.113.9' },
  })).status, 403);
  assert.equal((await request(port, '/api/health', {
    headers: { Host: 'monitor.example.com' },
  })).status, 403);

  const proxiedLogin = await request(port, '/api/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '203.0.113.9' },
    body: JSON.stringify({ token: 'anything' }),
  });
  assert.equal(proxiedLogin.status, 403);
});

test('auth: login failures are rate limited and sessions can be logged out', { timeout: 30000 }, async t => {
  const token = 'test-token-0123456789abcdef';
  const { port } = await startServer(t, {
    LIVE_MONITOR_TOKEN: token,
    LIVE_MONITOR_LOGIN_MAX_FAILS: '2',
    LIVE_MONITOR_LOGIN_WINDOW_S: '60',
    LIVE_MONITOR_LOGIN_BLOCK_S: '60',
    LIVE_MONITOR_TRUST_PROXY: '1',
  });

  assert.equal((await request(port, '/api/rooms')).status, 401);
  assert.equal((await request(port, '/api/health', {
    headers: { Authorization: 'Bearer ' + token },
  })).status, 200);

  const login = body => request(port, '/api/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify(body),
  });

  assert.equal((await login({ token: 'wrong' })).status, 401);
  assert.equal((await login({ token: 'wrong' })).status, 429);

  const blocked = await login({ token });
  assert.equal(blocked.status, 429);
  assert.ok(Number(blocked.headers['retry-after']) > 0);
});

test('auth: session cookie never contains the token, logout invalidates it, HTTPS marks it Secure', { timeout: 30000 }, async t => {
  const token = 'test-token-0123456789abcdef';
  const { port } = await startServer(t, {
    LIVE_MONITOR_TOKEN: token,
    LIVE_MONITOR_LOGIN_MAX_FAILS: '5',
    LIVE_MONITOR_TRUST_PROXY: '1',
  });

  const loginPage = await request(port, '/', { headers: { Accept: 'text/html' } });
  assert.equal(loginPage.status, 200);
  assert.equal(loginPage.headers['referrer-policy'], 'same-origin');

  const sameOrigin = 'http://127.0.0.1:' + port;
  const formLogin = await request(port, '/api/login', {
    method: 'POST',
    headers: { Origin: sameOrigin, 'Content-Type': 'application/x-www-form-urlencoded' },
    body: 'token=' + encodeURIComponent(token),
  });
  assert.equal(formLogin.status, 303);
  assert.equal(formLogin.headers.location, '/');

  const login = await request(port, '/api/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({ token }),
  });
  assert.equal(login.status, 200);
  const cookie = cookieFrom(login);
  assert.match(cookie, /^lm_session=[a-f0-9]{64}$/);
  assert.ok(!cookie.includes(token), 'cookie must not contain the long-lived token');
  const setCookie = String(login.headers['set-cookie']);
  assert.match(setCookie, /HttpOnly/i);
  assert.match(setCookie, /SameSite=Lax/i);

  const status = await request(port, '/api/auth', { headers: { Cookie: cookie } });
  assert.equal(status.status, 200);
  assert.equal(JSON.parse(status.body.toString()).data.enabled, true);

  const logout = await request(port, '/api/logout', {
    method: 'POST',
    headers: { Cookie: cookie },
  });
  assert.equal(logout.status, 200);
  assert.match(String(logout.headers['set-cookie']), /lm_session=;.*Max-Age=0/i);
  assert.equal((await request(port, '/api/rooms', { headers: { Cookie: cookie } })).status, 401);

  const secureLogin = await request(port, '/api/login', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json',
      'X-Forwarded-Proto': 'https',
      'X-Forwarded-For': '198.51.100.7',
    },
    body: JSON.stringify({ token }),
  });
  assert.equal(secureLogin.status, 200);
  assert.match(String(secureLogin.headers['set-cookie']), /lm_session=[a-f0-9]{64}.*;\s*Secure/i);

  const queryLogin = await request(port, '/?token=' + encodeURIComponent(token), {
    headers: { Accept: 'text/html' },
  });
  assert.equal(queryLogin.status, 303);
  assert.equal(queryLogin.headers.location, '/');
  assert.match(cookieFrom(queryLogin), /^lm_session=[a-f0-9]{64}$/);
  assert.ok(!String(queryLogin.headers['set-cookie']).includes(token));
});
