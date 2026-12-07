// 同房间号跨平台隔离：platform/rid 复合键下，两个平台各自的目录、时间流、文件清单、
// 快照缓存互不串数据。用假平台 VIDEOS 避免依赖真实网络探测。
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
    const req = http.request({ host: '127.0.0.1', port, path: rawPath, method: 'GET' }, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => resolve({
        status: res.statusCode || 0,
        body: Buffer.concat(chunks).toString('utf8'),
      }));
    });
    req.setTimeout(8000, () => req.destroy(new Error('timeout: ' + rawPath)));
    req.once('error', reject);
    req.end();
  });
}

function json(res) {
  return JSON.parse(res.body);
}

test('same rid on two platforms stays isolated', { timeout: 40000 }, async t => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'multi-platform-test-'));
  const appDir = path.join(temp, 'app');
  const targetDist = path.join(appDir, 'server-node', 'dist');
  fs.mkdirSync(path.dirname(targetDist), { recursive: true });
  fs.cpSync(distDir, targetDist, { recursive: true });
  fs.mkdirSync(path.join(appDir, 'server'), { recursive: true });

  const RID = '123456789';
  fs.writeFileSync(path.join(appDir, 'server', 'rooms.json'), JSON.stringify({
    rooms: [
      { rid: RID, platform: 'douyin', alias: '抖音同号', record: false },
      // 用一个不存在的平台，避免真实抖音探测依赖外网；平台名满足白名单
      { rid: RID, platform: 'videos', alias: '另一平台同号', record: false },
    ],
    record_default: false,
  }, null, 2), 'utf8');

  const recordings = path.join(appDir, 'recordings');
  // 两个平台各放一个日期不同的分段，验证按 platform 定位目录
  const douyinDir = path.join(recordings, 'douyin', RID);
  const videosDir = path.join(recordings, 'videos', RID);
  fs.mkdirSync(douyinDir, { recursive: true });
  fs.mkdirSync(videosDir, { recursive: true });
  fs.writeFileSync(path.join(douyinDir, '20260101-100000.mp4'), 'douyin', 'utf8');
  fs.writeFileSync(path.join(videosDir, '20260202-200000.mp4'), 'videos', 'utf8');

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
      LIVE_MONITOR_DOUYIN_COOKIE: '',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = '';
  child.stdout.on('data', c => { log += c.toString(); });
  child.stderr.on('data', c => { log += c.toString(); });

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

  // 时间流按 platform 定位到各自目录，不会读到另一个平台的录像
  const douyinTimeline = json(await request(port, `/api/rooms/${RID}/timeline`));
  assert.equal(douyinTimeline.code, 200);
  assert.equal(douyinTimeline.data.platform, 'douyin');
  assert.deepEqual(douyinTimeline.data.available_dates, ['20260101']);

  const videosTimeline = json(await request(port, `/api/rooms/${RID}/timeline?platform=videos`));
  assert.equal(videosTimeline.code, 200);
  assert.equal(videosTimeline.data.platform, 'videos');
  assert.deepEqual(videosTimeline.data.available_dates, ['20260202']);

  // 文件清单同样隔离
  const douyinFiles = json(await request(port, `/api/rooms/${RID}/files`));
  assert.equal(douyinFiles.data.total, 1);
  assert.equal(douyinFiles.data.rows[0].file, '20260101-100000.mp4');

  const videosFiles = json(await request(port, `/api/rooms/${RID}/files?platform=videos`));
  assert.equal(videosFiles.data.total, 1);
  assert.equal(videosFiles.data.rows[0].file, '20260202-200000.mp4');

  // latest 也按 platform 解析
  const videosLatest = json(await request(port, `/api/rooms/${RID}/latest?platform=videos`));
  assert.equal(videosLatest.data.file, '20260202-200000.mp4');

  // 房间列表里同号两个平台各自一条，不互相覆盖
  const roomList = json(await request(port, '/api/rooms'));
  assert.equal(roomList.data.filter(r => String(r.rid) === RID).length, 2,
    'both platforms should be listed: ' + JSON.stringify(roomList.data.map(r => r.platform)));
});
