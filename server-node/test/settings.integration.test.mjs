// 设置集成测试：恢复默认必须真正删除配置；环境变量优先级需在接口中可识别。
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

async function startServer(t, config, extraEnv = {}) {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'settings-test-'));
  const appDir = path.join(temp, 'app');
  const targetDist = path.join(appDir, 'server-node', 'dist');
  fs.mkdirSync(path.dirname(targetDist), { recursive: true });
  fs.cpSync(distDir, targetDist, { recursive: true });
  fs.mkdirSync(path.join(appDir, 'server'), { recursive: true });
  const roomsFile = path.join(appDir, 'server', 'rooms.json');
  fs.writeFileSync(roomsFile, JSON.stringify(config), 'utf8');
  fs.mkdirSync(path.join(appDir, 'recordings'), { recursive: true });

  const port = await freePort();
  const child = spawn(process.execPath, [path.join(targetDist, 'main.js')], {
    cwd: targetDist,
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

  let ready = false;
  for (let i = 0; i < 40; i++) {
    try {
      if ((await request(port, '/api/health')).status === 200) { ready = true; break; }
    } catch { /* retry */ }
    await delay(250);
  }
  assert.ok(ready, 'server did not start:\n' + log);
  return { port, appDir, roomsFile };
}

function data(res) {
  return JSON.parse(res.body.toString()).data;
}

test('settings: clearing the root really removes rooms.json config even when it resolves to the current path', { timeout: 30000 }, async t => {
  const custom = path.join(os.tmpdir(), 'settings-custom-' + Date.now());
  fs.mkdirSync(custom, { recursive: true });
  t.after(() => fs.rmSync(custom, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const { port, appDir, roomsFile } = await startServer(t, {
    rooms: [],
    recordings_root: custom,
  });

  const before = data(await request(port, '/api/settings'));
  assert.equal(path.resolve(before.recordings_root), path.resolve(custom));
  assert.equal(before.source, 'config');
  assert.equal(before.env_locked, false);
  assert.equal(path.resolve(before.default_root), path.resolve(path.join(appDir, 'recordings')));

  const cleared = data(await request(port, '/api/settings', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ recordings_root: '' }),
  }));
  assert.equal(path.resolve(cleared.recordings_root), path.resolve(path.join(appDir, 'recordings')));
  assert.equal(cleared.source, 'default');

  const cfg = JSON.parse(fs.readFileSync(roomsFile, 'utf8'));
  assert.ok(!Object.prototype.hasOwnProperty.call(cfg, 'recordings_root'), 'recordings_root must be removed from rooms.json');
});

test('settings: RECORDINGS_ROOT is reported as the dominant source even when config has the same path', { timeout: 30000 }, async t => {
  const envRoot = path.join(os.tmpdir(), 'settings-env-' + Date.now());
  fs.mkdirSync(envRoot, { recursive: true });
  t.after(() => fs.rmSync(envRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));

  const { port, appDir, roomsFile } = await startServer(t, {
    rooms: [],
    recordings_root: envRoot,
  }, { RECORDINGS_ROOT: envRoot });

  const before = data(await request(port, '/api/settings'));
  assert.equal(path.resolve(before.recordings_root), path.resolve(envRoot));
  assert.equal(path.resolve(before.default_root), path.resolve(envRoot));
  assert.equal(before.source, 'env');
  assert.equal(before.env_locked, true);
  assert.equal(path.resolve(before.env_root), path.resolve(envRoot));

  const cleared = data(await request(port, '/api/settings', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ recordings_root: '' }),
  }));
  assert.equal(path.resolve(cleared.recordings_root), path.resolve(envRoot));
  assert.equal(cleared.source, 'env');
  assert.equal(cleared.env_locked, true);

  const cfg = JSON.parse(fs.readFileSync(roomsFile, 'utf8'));
  assert.ok(!Object.prototype.hasOwnProperty.call(cfg, 'recordings_root'), 'env must survive and config must be cleared');
  assert.ok(fs.existsSync(path.join(appDir, 'recordings')), 'fallback directory remains available');
});
