// 服务集成测试：路径穿越必须被拒绝；首次快照必须直接成功。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import http from 'node:http';
import { spawn, spawnSync } from 'node:child_process';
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

test('server integration: traversal blocked and first snapshot succeeds', { timeout: 30000 }, async t => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'server-test-'));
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
      const health = await request(port, '/api/health');
      if (health.status === 200) { ready = true; break; }
    } catch { /* retry */ }
    await delay(250);
  }
  assert.ok(ready, 'server did not start:\n' + log);

  assert.equal((await request(port, '/api/recordings/%2E%2E%2F%2E%2E/secret.txt')).status, 400);
  assert.equal((await request(port, '/api/rooms/%2E%2E%2F%2E%2E/timeline')).status, 400);

  const sameOrigin = `http://127.0.0.1:${port}`;
  assert.equal((await request(port, '/api/settings', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: 'http://evil.example' },
    body: '{"retention_days":1}',
  })).status, 403);
  assert.equal((await request(port, '/api/settings', {
    method: 'POST',
    headers: { 'Content-Type': 'text/plain' },
    body: '{"retention_days":1}',
  })).status, 415);
  assert.equal((await request(port, '/api/rooms', {
    method: 'POST',
    headers: { 'Content-Type': 'text/plain' },
    body: '{"rid":"12345"}',
  })).status, 415);
  assert.equal((await request(port, '/api/settings', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: sameOrigin },
    body: '{"retention_days":1}',
  })).status, 200);

  const ffmpegAvailable = (() => {
    const probe = spawnSync('ffmpeg', ['-version'], { stdio: 'ignore' });
    return !probe.error && probe.status === 0;
  })();
  if (!ffmpegAvailable) {
    t.diagnostic('ffmpeg not found; snapshot test skipped');
    return;
  }

  const roomDir = path.join(recordings, 'douyin', '12345');
  fs.mkdirSync(roomDir, { recursive: true });
  const mp4 = path.join(roomDir, '20261020-120000.mp4');
  const encoded = spawnSync('ffmpeg', [
    '-v', 'error', '-f', 'lavfi', '-i', 'color=c=red:s=160x90:d=2',
    '-c:v', 'mpeg4', '-q:v', '5', '-y', mp4,
  ], { stdio: 'ignore' });
  if (encoded.error || encoded.status !== 0) {
    t.diagnostic('ffmpeg encode failed; snapshot test skipped');
    return;
  }

  const snapshot = await request(port, '/api/rooms/12345/snapshot');
  assert.equal(snapshot.status, 200);
  assert.match(String(snapshot.headers['content-type']), /^image\/jpeg/);
  assert.ok(fs.existsSync(path.join(roomDir, '.snap.jpg')));
  assert.equal((await request(port, '/api/recordings/12345/20261020-120000.mp4')).status, 200);
});
