// HLS：真实分段时长、单调序号、fMP4 初始化段提取。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  buildHlsSegments,
  hlsSequenceFor,
  ensureHlsInit,
  HLS_INIT_NAME,
} from '../dist/hls.js';

function box(type, payload) {
  const data = Buffer.from(payload);
  const buf = Buffer.alloc(8 + data.length);
  buf.writeUInt32BE(buf.length, 0);
  buf.write(type, 4, 4, 'ascii');
  data.copy(buf, 8);
  return buf;
}

test('HLS segments use real boundaries and a monotonic sequence', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hls-test-'));
  try {
    const base = new Date(2026, 9, 20, 10, 0, 0).getTime();
    const names = ['20261020-100000.mp4', '20261020-100012.mp4', '20261020-100024.mp4', '20261020-100036.mp4'];
    for (const name of names) {
      const file = path.join(dir, name);
      fs.writeFileSync(file, 'x');
      const end = new Date(base + (names.indexOf(name) + 1) * 12000);
      fs.utimesSync(file, end, end);
    }
    const first = buildHlsSegments(dir, names.slice(0, 3), 10);
    assert.deepEqual(first.map(segment => segment.durationS), [12, 12, 12]);

    const rid = 'hls-seq-' + Date.now();
    const seq1 = hlsSequenceFor(rid, first, 10);
    const second = buildHlsSegments(dir, names.slice(1), 10);
    const seq2 = hlsSequenceFor(rid, second, 10);
    assert.equal(seq2, seq1 + 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('ensureHlsInit extracts ftyp and moov boxes', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hls-init-test-'));
  try {
    const name = '20261020-100000.mp4';
    const source = path.join(dir, name);
    fs.writeFileSync(source, Buffer.concat([
      box('ftyp', 'isom'),
      box('moov', 'initialization'),
      box('moof', 'media'),
    ]));
    assert.ok(ensureHlsInit(dir, name));
    const init = fs.readFileSync(path.join(dir, HLS_INIT_NAME));
    assert.equal(init.toString('ascii', 4, 8), 'ftyp');
    assert.ok(init.includes(Buffer.from('initialization')));
    assert.ok(!init.includes(Buffer.from('media')));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
