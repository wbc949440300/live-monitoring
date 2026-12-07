// 保留清理：只删除过期且已知的文件；中止后不再继续删除。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { cleanupRecordings, cleanupOldestRecordings } from '../dist/retention.js';

function oldDate() { return new Date(Date.now() - 10 * 86400000); }

test('cleanupRecordings removes expired known files and honors abort', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'retention-test-'));
  const room = path.join(root, 'douyin', '12345');
  fs.mkdirSync(path.join(room, 'hourly'), { recursive: true });
  fs.mkdirSync(path.join(room, 'parts', 'old'), { recursive: true });
  fs.mkdirSync(path.join(room, 'parts', 'new'), { recursive: true });
  const write = (rel) => {
    const full = path.join(room, rel);
    fs.writeFileSync(full, 'x'.repeat(10));
    fs.utimesSync(full, oldDate(), oldDate());
    return full;
  };
  const oldHourly = write('hourly/20200101-000000.mp4');
  const oldMeta = write('hourly/20200101-000000.meta.json');
  const oldPart = write('parts/old/20200101-000010.mp4');
  const oldTop = write('20200101-000030.mp4');
  const unknown = write('keep.bin');
  const lock = write('.record.lock');
  const freshHourly = path.join(room, 'hourly', '20990101-000000.mp4');
  fs.writeFileSync(freshHourly, 'x');
  // 旧录像复制进来后 mtime 是新的，仍应按文件名中的录像时间清理
  const copiedOld = path.join(room, 'hourly', '20200103-000000.mp4');
  fs.writeFileSync(copiedOld, 'x');
  // 文件名很新但 mtime 很旧：按录像时间保留
  const futureNamedOldMtime = path.join(room, 'hourly', '20990103-000000.mp4');
  fs.writeFileSync(futureNamedOldMtime, 'x');
  fs.utimesSync(futureNamedOldMtime, oldDate(), oldDate());

  try {
    const result = await cleanupRecordings(root, 7);
    assert.ok(result.removed >= 5);
    assert.equal(fs.existsSync(oldHourly), false);
    assert.equal(fs.existsSync(oldMeta), false);
    assert.equal(fs.existsSync(oldPart), false);
    assert.equal(fs.existsSync(oldTop), false);
    assert.equal(fs.existsSync(copiedOld), false);
    assert.equal(fs.existsSync(unknown), true);
    assert.equal(fs.existsSync(lock), true);
    assert.equal(fs.existsSync(freshHourly), true);
    assert.equal(fs.existsSync(futureNamedOldMtime), true);

    const abortedFile = write('20200101-000040.mp4');
    const controller = new AbortController();
    controller.abort();
    const abortedResult = await cleanupRecordings(root, 7, Date.now(), controller.signal);
    assert.equal(abortedResult.removed, 0);
    assert.equal(fs.existsSync(abortedFile), true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('cleanupOldestRecordings deletes oldest hourly/parts until the byte target, never top-level active segments', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'retention-disk-test-'));
  const room = path.join(root, 'douyin', '12345');
  const hourly = path.join(room, 'hourly');
  const parts = path.join(room, 'parts');
  fs.mkdirSync(hourly, { recursive: true });
  fs.mkdirSync(parts, { recursive: true });

  const day = (y, m, d) => new Date(y, m - 1, d).getTime();
  const writeHourly = (stamp, startMs, bytes) => {
    const file = path.join(hourly, stamp + '.mp4');
    fs.writeFileSync(file, 'x'.repeat(bytes));
    fs.writeFileSync(path.join(hourly, stamp + '.meta.json'), JSON.stringify({ start_ms: startMs }));
    return file;
  };
  const writePart = (stamp, partName, bytes) => {
    const dir = path.join(parts, stamp);
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, partName);
    fs.writeFileSync(file, 'x'.repeat(bytes));
    return file;
  };

  const oldest = writeHourly('20200101-000000', day(2020, 1, 1), 100);
  const middle = writeHourly('20200102-000000', day(2020, 1, 2), 100);
  const newest = writeHourly('20200103-000000', day(2020, 1, 3), 100);
  const partsOld = writePart('20200104-000000', '20200104-000010.mp4', 100);
  const partsNew = writePart('20200105-000000', '20200105-000010.mp4', 100);
  // 顶层：最近的分段视为当前录制，不参与低水位删除；很旧的顶层分段仅作为最后手段
  const now = new Date();
  const pad = n => String(n).padStart(2, '0');
  const currentStamp = String(now.getFullYear()) + pad(now.getMonth() + 1) + pad(now.getDate())
    + '-' + pad(now.getHours()) + pad(now.getMinutes()) + pad(now.getSeconds());
  const activeTop = path.join(room, currentStamp + '.mp4');
  fs.writeFileSync(activeTop, 'x'.repeat(100));
  const oldTop = path.join(room, '20200101-000020.mp4');
  fs.writeFileSync(oldTop, 'x'.repeat(100));
  fs.utimesSync(oldTop, day(2020, 1, 1) / 1000, day(2020, 1, 1) / 1000);

  try {
    const first = await cleanupOldestRecordings(root, 1);
    assert.ok(first.removed >= 1);
    assert.equal(fs.existsSync(oldest), false);
    assert.equal(fs.existsSync(oldest.replace(/\.mp4$/, '.meta.json')), false);
    assert.equal(fs.existsSync(middle), true);
    assert.equal(fs.existsSync(newest), true);
    assert.equal(fs.existsSync(partsOld), true);
    assert.equal(fs.existsSync(partsNew), true);
    assert.equal(fs.existsSync(activeTop), true);
    assert.equal(fs.existsSync(oldTop), true);

    const second = await cleanupOldestRecordings(root, 1000);
    assert.ok(second.removed >= 4);
    assert.equal(fs.existsSync(middle), false);
    assert.equal(fs.existsSync(newest), false);
    assert.equal(fs.existsSync(partsOld), false);
    assert.equal(fs.existsSync(partsNew), false);
    assert.equal(fs.existsSync(oldTop), false);
    assert.equal(fs.existsSync(activeTop), true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
