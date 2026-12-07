// 实例锁集成测试：同一安装目录/同一录制根目录只允许一个服务进程；死进程锁可接管。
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

function request(port, rawPath) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: rawPath }, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode || 0, body: Buffer.concat(chunks) }));
    });
    req.setTimeout(5000, () => req.destroy(new Error('request timeout')));
    req.once('error', reject);
    req.end();
  });
}

function prepareApp(base, name) {
  const appDir = path.join(base, name);
  const targetDist = path.join(appDir, 'server-node', 'dist');
  fs.mkdirSync(path.dirname(targetDist), { recursive: true });
  fs.cpSync(distDir, targetDist, { recursive: true });
  fs.mkdirSync(path.join(appDir, 'server'), { recursive: true });
  fs.writeFileSync(path.join(appDir, 'server', 'rooms.json'), JSON.stringify({ rooms: [] }), 'utf8');
  fs.mkdirSync(path.join(appDir, 'recordings'), { recursive: true });
  return { appDir, targetDist };
}

function spawnServer(t, app, extraEnv = {}) {
  const portPromise = freePort();
  const holder = { child: null, log: '', port: 0 };
  t.after(async () => {
    const child = holder.child;
    if (!child || child.exitCode !== null) return;
    try {
      child.kill();
      await Promise.race([once(child, 'exit'), delay(2000)]);
    } catch { /* ignore */ }
  });
  holder.ready = portPromise.then(async port => {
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
  return holder;
}

async function waitHealth(holder, timeoutMs = 10000) {
  await holder.ready;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (holder.child.exitCode !== null) throw new Error('server exited early:\n' + holder.log);
    try {
      if ((await request(holder.port, '/api/health')).status === 200) return holder;
    } catch { /* retry */ }
    await delay(200);
  }
  throw new Error('server did not start:\n' + holder.log);
}

async function waitExit(holder, timeoutMs = 8000) {
  await holder.ready;
  if (holder.child.exitCode !== null) return holder.child.exitCode;
  const result = await Promise.race([
    once(holder.child, 'exit').then(([code]) => code),
    delay(timeoutMs).then(() => null),
  ]);
  await delay(100);
  return result;
}

test('instance lock: second process in the same install dir is rejected, dead lock can be taken over', { timeout: 40000 }, async t => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'instance-lock-app-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const app = prepareApp(base, 'app');

  const first = spawnServer(t, app);
  await waitHealth(first);

  const second = spawnServer(t, app);
  const code = await waitExit(second);
  assert.equal(code, 1, 'second instance must exit with code 1');
  assert.match(second.log, /配置实例锁|同一安装目录/);

  // 模拟死进程留下的锁：PID 不存在，应被接管
  const lockDir = path.join(app.appDir, 'server', '.instance.lock');
  fs.rmSync(lockDir, { recursive: true, force: true });
  fs.mkdirSync(lockDir, { recursive: true });
  fs.writeFileSync(path.join(lockDir, 'owner.json'), JSON.stringify({
    pid: 2147483646,
    token: 'stale-token',
    hostname: os.hostname(),
    started_at: new Date().toISOString(),
    role: 'config',
  }), 'utf8');

  first.child.kill();
  await waitExit(first);

  const third = spawnServer(t, app);
  await waitHealth(third);
  const owner = JSON.parse(fs.readFileSync(path.join(lockDir, 'owner.json'), 'utf8'));
  assert.equal(owner.pid, third.child.pid);
  assert.equal(owner.role, 'config');

  third.child.kill();
  await waitExit(third);
});

test('instance lock: different install dirs sharing one recordings root cannot run together', { timeout: 40000 }, async t => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'instance-lock-root-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const appA = prepareApp(base, 'a');
  const appB = prepareApp(base, 'b');
  const sharedRoot = path.join(base, 'shared-recordings');

  const first = spawnServer(t, appA, { RECORDINGS_ROOT: sharedRoot });
  await waitHealth(first);

  const second = spawnServer(t, appB, { RECORDINGS_ROOT: sharedRoot });
  const code = await waitExit(second);
  assert.equal(code, 1, 'second instance must exit with code 1');
  assert.match(second.log, /录制目录实例锁|同一录制目录/);

  first.child.kill();
  await waitExit(first);

  const third = spawnServer(t, appB, { RECORDINGS_ROOT: sharedRoot });
  await waitHealth(third);
  third.child.kill();
  await waitExit(third);
});
