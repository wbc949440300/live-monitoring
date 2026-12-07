// 看门狗判定：启动宽限期内不因“还没有 mp4”误判卡死；旧/新分段按 mtime 判定。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Supervisor, BoundedLogWriter } from '../dist/recorder.js';
import { buildRecordCommand } from '../dist/ffmpeg.js';

test('record command breaks non-keyframes so a bad stream cannot grow one endless segment', () => {
  const cmd = buildRecordCommand('http://example.com/live.flv', '/tmp/%Y%m%d-%H%M%S.mp4', {
    segmentSeconds: 10,
    container: 'mp4',
  });
  const i = cmd.indexOf('-break_non_keyframes');
  assert.ok(i >= 0, 'missing -break_non_keyframes');
  assert.equal(cmd[i + 1], '1');
});

test('record command suppresses periodic stats', () => {
  const cmd = buildRecordCommand('http://example.com/live.flv', '/tmp/%Y%m%d-%H%M%S.mp4', {
    segmentSeconds: 10,
    container: 'mp4',
  });
  assert.ok(cmd.includes('-nostats'));
});

test('bounded log writer caps growth and keeps draining', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bounded-log-test-'));
  try {
    const file = path.join(dir, '.record.log');
    const cap = 4096;
    const writer = new BoundedLogWriter(file, cap);
    const chunk = Buffer.alloc(1024, 'x');
    for (let i = 0; i < 20; i++) assert.equal(typeof writer.write(chunk), 'boolean');
    await writer.close();
    const size = fs.statSync(file).size;
    assert.ok(writer.capped, 'writer should report cap reached');
    assert.ok(size <= cap + 128, 'log size ' + size + ' exceeds cap + marker');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('segStale honors startup grace and file freshness', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'watchdog-test-'));
  try {
    const sup = new Supervisor({
      roomsGetter: () => [],
      probeFn: async () => ({}),
      recordingsRoot: dir,
      segmentSeconds: 10,
    });
    const now = Date.now() / 1000;
    assert.equal(sup.segStale(dir, now - 10), false);
    assert.equal(sup.segStale(dir, now - 100), true);

    const file = path.join(dir, '20261020-120000.mp4');
    fs.writeFileSync(file, 'x'.repeat(10));
    fs.utimesSync(file, new Date((now - 60) * 1000), new Date((now - 60) * 1000));
    assert.equal(sup.segStale(dir, now - 100), true);

    const fresh = new Date();
    fs.utimesSync(file, fresh, fresh);
    // 文件名仍停在很久以前：mtime 新但 ffmpeg 未换片，应判定卡死
    assert.equal(sup.segStale(dir, now - 100), true);
    fs.unlinkSync(file);

    const d = new Date();
    const p2 = n => String(n).padStart(2, '0');
    const stamp = '' + d.getFullYear() + p2(d.getMonth() + 1) + p2(d.getDate())
      + '-' + p2(d.getHours()) + p2(d.getMinutes()) + p2(d.getSeconds());
    const current = path.join(dir, stamp + '.mp4');
    fs.writeFileSync(current, 'x'.repeat(10));
    assert.equal(sup.segStale(dir, now - 100), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('disk cleanup is scheduled when min_free is set even without retention days', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'disk-cleanup-test-'));
  const hourly = path.join(dir, 'douyin', '12345', 'hourly');
  fs.mkdirSync(hourly, { recursive: true });
  const files = ['20200101-000000.mp4', '20200102-000000.mp4'].map(name => {
    const full = path.join(hourly, name);
    fs.writeFileSync(full, 'x'.repeat(10));
    return full;
  });
  try {
    const sup = new Supervisor({
      roomsGetter: () => [],
      probeFn: async () => ({}),
      recordingsRoot: dir,
      retentionDaysFn: () => 0,
      minFreeGbFn: () => 1e9,
    });
    sup.scheduleDiskCleanup();
    assert.ok(sup.diskCleanupPromise, 'disk cleanup task was not started');
    await sup.diskCleanupPromise;
    assert.equal(files.filter(file => fs.existsSync(file)).length, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('retention cleanup is scheduled without blocking the recorder loop', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'retention-bg-test-'));
  const hourly = path.join(dir, 'douyin', '12345', 'hourly');
  fs.mkdirSync(hourly, { recursive: true });
  const old = new Date(Date.now() - 10 * 86400000);
  for (let i = 0; i < 100; i++) {
    const file = path.join(hourly, '20200101-' + String(i).padStart(6, '0') + '.mp4');
    fs.writeFileSync(file, 'x'.repeat(10));
    fs.utimesSync(file, old, old);
  }
  try {
    const sup = new Supervisor({
      roomsGetter: () => [],
      probeFn: async () => ({}),
      recordingsRoot: dir,
      retentionDaysFn: () => 7,
    });
    const started = Date.now();
    sup.scheduleRetention();
    const scheduleMs = Date.now() - started;
    assert.ok(scheduleMs < 100, 'scheduleRetention blocked for ' + scheduleMs + 'ms');
    assert.ok(sup.retentionPromise, 'retention task was not started');
    await sup.retentionPromise;
    assert.equal(fs.readdirSync(hourly).filter(name => name.endsWith('.mp4')).length, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
