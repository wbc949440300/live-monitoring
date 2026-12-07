// 轮询间隔自适应与房间上限：
// 单房间保持配置值；房间多时自动放宽，避免串行探测互相拖慢。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const SERVER_NODE = path.resolve(import.meta.dirname, '..');
const DIST = path.join(SERVER_NODE, 'dist');

function startServer() {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'poll-test-'));
  const appDir = path.join(temp, 'app');
  const targetDist = path.join(appDir, 'server-node', 'dist');
  fs.mkdirSync(path.dirname(targetDist), { recursive: true });
  fs.cpSync(DIST, targetDist, { recursive: true });
  fs.mkdirSync(path.join(appDir, 'server'), { recursive: true });
  fs.writeFileSync(path.join(appDir, 'server', 'rooms.json'), JSON.stringify({ rooms: [] }));
  return { temp, appDir, targetDist, port: 14000 + Math.floor(Math.random() * 2000) };
}

// 直接用房间列表推导间隔的纯逻辑测试：通过 /api/health 的 poll_interval_s 读取结果
test('poll interval stays at configured value with few rooms', { timeout: 30000 }, async t => {
  const { temp, appDir, targetDist, port } = startServer();
  const rooms = [];
  for (let i = 0; i < 3; i++) {
    rooms.push({ rid: String(10000 + i), platform: 'douyin', alias: 'r' + i });
  }
  fs.writeFileSync(path.join(appDir, 'server', 'rooms.json'),
    JSON.stringify({ rooms, poll_interval_s: 12, record_default: false }));

  const child = (await import('node:child_process')).spawn(process.execPath,
    [path.join(targetDist, 'main.js')], {
      cwd: targetDist,
      env: { ...process.env, PORT: String(port), HOST: '127.0.0.1',
        RECORDINGS_ROOT: path.join(appDir, 'recordings'), LIVE_MONITOR_TOKEN: '', LIVE_MONITOR_CORE: '' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  let log = '';
  child.stdout.on('data', c => { log += c.toString(); });
  child.stderr.on('data', c => { log += c.toString(); });
  t.after(() => { try { child.kill(); } catch { /* ignore */ }
    try { fs.rmSync(temp, { recursive: true, force: true }); } catch { /* ignore */ } });

  let health = null;
  for (let i = 0; i < 40; i++) {
    try {
      const res = await fetch('http://127.0.0.1:' + port + '/api/health');
      if (res.status === 200) { health = await res.json(); break; }
    } catch { /* retry */ }
    await new Promise(r => setTimeout(r, 250));
  }
  assert.ok(health, 'server did not start:\n' + log);
  assert.equal(health.data.recorder.poll_interval_s, 12,
    '3 rooms should keep configured 12s, got ' + health.data.recorder.poll_interval_s);
  assert.ok(!log.includes('轮询间隔自动调整'),
    'should not log auto-adjust for 3 rooms');
});

test('poll interval widens automatically with many rooms', { timeout: 30000 }, async t => {
  const { temp, appDir, targetDist, port } = startServer();
  const rooms = [];
  for (let i = 0; i < 21; i++) {
    rooms.push({ rid: String(20000 + i), platform: 'douyin', alias: 'r' + i });
  }
  fs.writeFileSync(path.join(appDir, 'server', 'rooms.json'),
    JSON.stringify({ rooms, poll_interval_s: 12, record_default: false }));

  const child = (await import('node:child_process')).spawn(process.execPath,
    [path.join(targetDist, 'main.js')], {
      cwd: targetDist,
      env: { ...process.env, PORT: String(port), HOST: '127.0.0.1',
        RECORDINGS_ROOT: path.join(appDir, 'recordings'), LIVE_MONITOR_TOKEN: '', LIVE_MONITOR_CORE: '' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  let log = '';
  child.stdout.on('data', c => { log += c.toString(); });
  child.stderr.on('data', c => { log += c.toString(); });
  t.after(() => { try { child.kill(); } catch { /* ignore */ }
    try { fs.rmSync(temp, { recursive: true, force: true }); } catch { /* ignore */ } });

  let health = null;
  for (let i = 0; i < 40; i++) {
    try {
      const res = await fetch('http://127.0.0.1:' + port + '/api/health');
      if (res.status === 200) { health = await res.json(); break; }
    } catch { /* retry */ }
    await new Promise(r => setTimeout(r, 250));
  }
  assert.ok(health, 'server did not start:\n' + log);
  assert.ok(health.data.recorder.poll_interval_s >= 60,
    '21 rooms should widen to >=60s, got ' + health.data.recorder.poll_interval_s);
  assert.ok(log.includes('轮询间隔自动调整'), 'should log the auto-adjust');
});
