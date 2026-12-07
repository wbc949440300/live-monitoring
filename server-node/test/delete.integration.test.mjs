// 录像硬删除集成测试：单个/全部删除、parts 归档、路径校验、录制中保护。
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
  if (body != null && headers['Content-Length'] == null) headers['Content-Length'] = Buffer.byteLength(body);
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: rawPath, method, headers }, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode || 0, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.setTimeout(5000, () => req.destroy(new Error('request timeout')));
    req.once('error', reject);
    if (body != null) req.write(body);
    req.end();
  });
}

function data(res) {
  return JSON.parse(res.body.toString()).data;
}

async function startServer(t) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'delete-test-'));
  const appDir = path.join(base, 'app');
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
    if (child.exitCode === null) {
      try {
        child.kill();
        await Promise.race([once(child, 'exit'), delay(2000)]);
      } catch { /* ignore */ }
    }
    await delay(300);
    try { fs.rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); } catch { /* ignore */ }
  });

  let ready = false;
  for (let i = 0; i < 40; i++) {
    try {
      if ((await request(port, '/api/health')).status === 200) { ready = true; break; }
    } catch { /* retry */ }
    await delay(250);
  }
  assert.ok(ready, 'server did not start:\n' + log);
  return { port, recordings };
}

function makeHourly(room, stamp, bytes = 1024) {
  const hourly = path.join(room, 'hourly');
  fs.mkdirSync(hourly, { recursive: true });
  const file = path.join(hourly, stamp + '.mp4');
  fs.writeFileSync(file, 'x'.repeat(bytes));
  fs.writeFileSync(path.join(hourly, stamp + '.meta.json'), JSON.stringify({ duration_s: 60, start_ms: 0 }));
  const partDir = path.join(room, 'parts', stamp);
  fs.mkdirSync(partDir, { recursive: true });
  const partFile = path.join(partDir, stamp + '-000010.mp4');
  fs.writeFileSync(partFile, 'y'.repeat(bytes));
  return { file, meta: path.join(hourly, stamp + '.meta.json'), partDir, partFile };
}

test('recordings delete: single/all hard delete removes hourly+parts and keeps active top-level', { timeout: 30000 }, async t => {
  const { port, recordings } = await startServer(t);
  const room = path.join(recordings, 'douyin', '12345');
  fs.mkdirSync(room, { recursive: true });
  const first = makeHourly(room, '20261020-120000');
  const second = makeHourly(room, '20261020-130000');
  const activeTop = path.join(room, '20261020-140000.mp4');
  fs.writeFileSync(activeTop, 'z'.repeat(100));

  const list = data(await request(port, '/api/rooms/12345/files?kind=hourly'));
  assert.equal(list.total, 2);

  const one = await request(port, '/api/rooms/12345/files', {
    method: 'DELETE',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ file: 'hourly/20261020-120000.mp4' }),
  });
  assert.equal(one.status, 200);
  assert.ok(data(one).freed_bytes > 0);
  assert.equal(fs.existsSync(first.file), false);
  assert.equal(fs.existsSync(first.meta), false);
  assert.equal(fs.existsSync(first.partDir), false);
  assert.equal(fs.existsSync(second.file), true);
  assert.equal(fs.existsSync(activeTop), true);

  const all = await request(port, '/api/rooms/12345/files', {
    method: 'DELETE',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ all: true }),
  });
  assert.equal(all.status, 200);
  assert.equal(fs.existsSync(second.file), false);
  assert.equal(fs.existsSync(second.meta), false);
  assert.equal(fs.existsSync(path.join(room, 'parts')), false);
  assert.equal(fs.existsSync(activeTop), true);
});

test('recordings delete: raw cleanup removes closed top-level segments and keeps the active one', { timeout: 30000 }, async t => {
  const { port, recordings } = await startServer(t);
  const room = path.join(recordings, 'douyin', '12345');
  fs.mkdirSync(room, { recursive: true });
  const oldA = path.join(room, '20261020-160000.mp4');
  const oldB = path.join(room, '20261020-160010.mp4');
  const active = path.join(room, '20261020-160020.mp4');
  fs.writeFileSync(oldA, 'a'.repeat(2048));
  fs.writeFileSync(oldB, 'b'.repeat(1024));
  fs.writeFileSync(active, 'c'.repeat(512));
  const oldTime = new Date(Date.now() - 10 * 60 * 1000);
  fs.utimesSync(oldA, oldTime, oldTime);
  fs.utimesSync(oldB, oldTime, oldTime);

  const before = data(await request(port, '/api/rooms/12345/files?kind=hourly'));
  assert.equal(before.summary.segment.count, 3);
  assert.equal(before.summary.segment.bytes, 2048 + 1024 + 512);

  const cleaned = await request(port, '/api/rooms/12345/files', {
    method: 'DELETE',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ raw: true }),
  });
  assert.equal(cleaned.status, 200);
  const result = data(cleaned);
  assert.equal(result.deleted_files, 2);
  assert.equal(result.freed_bytes, 2048 + 1024);
  assert.equal(result.skipped_files, 1);
  assert.equal(fs.existsSync(oldA), false);
  assert.equal(fs.existsSync(oldB), false);
  assert.equal(fs.existsSync(active), true);
});

test('recordings delete: rejects traversal, non-hourly, non-JSON and in-progress consolidation', { timeout: 30000 }, async t => {
  const { port, recordings } = await startServer(t);
  const room = path.join(recordings, 'douyin', '12345');
  fs.mkdirSync(room, { recursive: true });
  const hourly = makeHourly(room, '20261020-150000');
  const top = path.join(room, '20261020-150030.mp4');
  fs.writeFileSync(top, 'x');

  const traversal = await request(port, '/api/rooms/12345/files', {
    method: 'DELETE',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ file: 'hourly/../../secret.mp4' }),
  });
  assert.equal(traversal.status, 400);

  const nonHourly = await request(port, '/api/rooms/12345/files', {
    method: 'DELETE',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ file: '20261020-150030.mp4' }),
  });
  assert.equal(nonHourly.status, 400);

  const wrongType = await request(port, '/api/rooms/12345/files', {
    method: 'DELETE',
    headers: { 'Content-Type': 'text/plain' },
    body: JSON.stringify({ all: true }),
  });
  assert.equal(wrongType.status, 415);

  // 合并中的 .part 存在时拒绝删除，避免和整时合并竞争
  fs.writeFileSync(path.join(room, 'hourly', '20261020-150000.mp4.part'), 'x');
  const inProgress = await request(port, '/api/rooms/12345/files', {
    method: 'DELETE',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ all: true }),
  });
  assert.equal(inProgress.status, 409);
  assert.equal(fs.existsSync(hourly.file), true);
  assert.equal(fs.existsSync(top), true);
});
