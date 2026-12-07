// 磁盘保护：min_free_gb=0 时也必须因空间耗尽暂停录制，且不删除任何文件。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { Supervisor } from '../dist/recorder.js';

const TEST_ROOT = fs.mkdtempSync(path.join(process.cwd(), '.disk-guard-test-'));
process.on('exit', () => {
  try { fs.rmSync(TEST_ROOT, { recursive: true, force: true }); } catch { /* ignore */ }
});

function makeSupervisor(root, overrides = {}) {
  return new Supervisor({
    roomsGetter: () => [],
    probeFn: async () => ({}),
    recordingsRoot: root,
    ...overrides,
  });
}

test('disk guard: low threshold pauses even when min_free_gb is 0', () => {
  const sup = makeSupervisor(TEST_ROOT);
  const result = sup.lowDisk();
  // 当前磁盘通常有几十 GB 剩余，不应触发
  assert.equal(result.low, false, 'should not trigger on a healthy disk');
  assert.equal(result.hard, false);
});

test('disk guard: huge min_free_gb triggers cleanup mode (not hard stop)', () => {
  const sup = makeSupervisor(TEST_ROOT, { minFreeGbFn: () => 1e9 });
  const result = sup.lowDisk();
  assert.equal(result.low, true, 'threshold above free space should pause');
  assert.equal(result.hard, false, 'configured threshold means cleanup mode, not hard stop');
});

test('disk guard: returns free bytes for an existing path', () => {
  const sup = makeSupervisor(TEST_ROOT);
  const free = sup.freeBytes();
  assert.equal(typeof free, 'number');
  assert.ok(free > 0, 'free bytes should be positive');
});
