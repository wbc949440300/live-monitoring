// 时间流合并：相邻分段间隔过大时切分时段；验证分段顺序、大小与断流标记。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildTimeline } from '../dist/timeline.js';
import { getRoot, setRoot } from '../dist/config.js';

test('buildTimeline splits sessions on a gap', () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'timeline-test-'));
  const previousRoot = getRoot();
  try {
    const roomDir = path.join(temp, 'douyin', '12345');
    fs.mkdirSync(roomDir, { recursive: true });
    const names = [
      '20261020-100000.mp4',
      '20261020-100010.mp4',
      '20261020-100020.mp4',
      '20261020-101000.mp4',
    ];
    for (const name of names) {
      fs.writeFileSync(path.join(roomDir, name), 'x'.repeat(10));
    }
    setRoot(temp);
    const timeline = buildTimeline('12345', '20261020');
    assert.deepEqual(timeline.available_dates, ['20261020']);
    assert.equal(timeline.date, '20261020');
    assert.equal(timeline.segments.length, 4);
    assert.equal(timeline.segments[0].file, '20261020-100000.mp4');
    assert.equal(timeline.segments[0].size, 10);
    assert.equal(timeline.segments[0].duration_s, 10);
    assert.equal(timeline.sessions.length, 2);
    assert.ok(timeline.markers.some(marker => marker.type === 'gap'));
    assert.ok(timeline.markers.some(marker => marker.type === 'live_start'));
  } finally {
    setRoot(previousRoot);
    fs.rmSync(temp, { recursive: true, force: true });
  }
});

test('buildTimeline honors the requested date and lists available dates', () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'timeline-date-test-'));
  const previousRoot = getRoot();
  try {
    const roomDir = path.join(temp, 'douyin', '12345');
    fs.mkdirSync(roomDir, { recursive: true });
    fs.writeFileSync(path.join(roomDir, '20261018-100000.mp4'), 'x');
    fs.writeFileSync(path.join(roomDir, '20261019-100000.mp4'), 'x');
    fs.writeFileSync(path.join(roomDir, '20261019-100010.mp4'), 'x');
    setRoot(temp);

    const latest = buildTimeline('12345', null);
    assert.deepEqual(latest.available_dates, ['20261019', '20261018']);
    assert.equal(latest.date, '20261019');
    assert.equal(latest.segments.length, 2);

    const older = buildTimeline('12345', '20261018');
    assert.equal(older.date, '20261018');
    assert.equal(older.segments.length, 1);
    assert.equal(older.segments[0].file, '20261018-100000.mp4');
  } finally {
    setRoot(previousRoot);
    fs.rmSync(temp, { recursive: true, force: true });
  }
});
