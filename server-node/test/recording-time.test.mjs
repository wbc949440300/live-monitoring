// 最后活跃时间：顶层分段用 mtime；hourly 文件优先用 meta 的内容结束时间。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { latestRecordingTime } from '../dist/recording-time.js';

test('latestRecordingTime uses hourly meta and latest segment mtime', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'last-live-test-'));
  const hourly = path.join(dir, 'hourly');
  fs.mkdirSync(hourly, { recursive: true });
  const now = Date.now();
  try {
    assert.equal(latestRecordingTime(dir), null);

    const hourlyFile = path.join(hourly, '20200101-000000.mp4');
    fs.writeFileSync(hourlyFile, 'x');
    fs.writeFileSync(path.join(hourly, '20200101-000000.meta.json'), JSON.stringify({
      start_ms: now - 3600000,
      duration_s: 600,
    }));
    const metaEnd = now - 3000000;
    assert.ok(Math.abs(latestRecordingTime(dir) - metaEnd) < 1000);

    const top = path.join(dir, '20990101-000000.mp4');
    fs.writeFileSync(top, 'x');
    const topTime = new Date(now - 60000);
    fs.utimesSync(top, topTime, topTime);
    assert.ok(Math.abs(latestRecordingTime(dir) - topTime.getTime()) < 1000);

    fs.unlinkSync(top);
    assert.ok(Math.abs(latestRecordingTime(dir) - metaEnd) < 1000);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
