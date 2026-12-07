// 录制监督器的房间隔离：同号不同平台必须各有独立状态，不能互相覆盖。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { Supervisor } from '../dist/recorder.js';

const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const TEST_ROOT = fs.mkdtempSync(path.join(process.cwd(), '.recorder-key-test-'));
process.on('exit', () => {
  try { fs.rmSync(TEST_ROOT, { recursive: true, force: true }); } catch { /* ignore */ }
});

test('supervisor keeps same rid on different platforms separate', async () => {
  const root = fs.mkdtempSync(path.join(TEST_ROOT, 'run-'));
  const RID = '555000111';
  const super1 = new Supervisor({
    roomsGetter: () => [
      { rid: RID, platform: 'alpha', alias: 'A' },
      { rid: RID, platform: 'beta', alias: 'B' },
    ],
    // alpha 视为未开播，beta 视为开播但给的直链不可用 → 两条记录必须互不影响
    probeFn: async room => (room.platform === 'alpha'
      ? { status: 'OFFLINE' }
      : { status: 'LIVE', _best_flv: 'http://127.0.0.1:1/never.flv' }),
    recordingsRoot: root,
    pollIntervalS: 3,
    segmentSeconds: 10,
    recordDefault: true,
    probeTimeoutS: 2,
  });

  super1.start();
  await delay(1500);
  const status = super1.statusMap();
  await super1.stop();

  const keys = Object.keys(status).sort();
  assert.deepEqual(keys, ['alpha/' + RID, 'beta/' + RID],
    'each platform must have its own run entry, got ' + JSON.stringify(keys));

  // beta 探测到 LIVE 并尝试拉流，note 会记录启动失败/录制中；alpha 是未开播
  assert.notEqual(status['alpha/' + RID].note, status['beta/' + RID].note,
    'platforms must not share the same note: ' + JSON.stringify(status));

  // 精确查询接口互不串
  assert.equal(super1.isRecordingOf('alpha', RID), false);
  assert.equal(super1.isRecordingOf('beta', RID), false);
  super1.noteOf('alpha', RID);
});
