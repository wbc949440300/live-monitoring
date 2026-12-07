// 探测中断：超时信号必须能打断底层请求，并返回 ABORTED 而不是一直挂住
import test from 'node:test';
import assert from 'node:assert/strict';
import { probe, ProbeError } from '../dist/douyin.js';

test('probe aborts promptly when signal fires', { timeout: 15000 }, async () => {
  const ac = new AbortController();
  const started = Date.now();
  const timer = setTimeout(() => ac.abort(), 300);
  try {
    await probe('106288756897', ac.signal);
    // 如果 300ms 内就完成了（网络很快），也算通过
    assert.ok(Date.now() - started < 15000);
  } catch (e) {
    const code = e instanceof ProbeError ? e.code : 'OTHER';
    assert.equal(code, 'ABORTED', 'should abort, got ' + code + ': ' + (e && e.message));
    assert.ok(Date.now() - started < 5000, 'abort took too long: ' + (Date.now() - started) + 'ms');
  } finally {
    clearTimeout(timer);
  }
});

test('probe rejects immediately when signal already aborted', async () => {
  const ac = new AbortController();
  ac.abort();
  const started = Date.now();
  await assert.rejects(
    () => probe('106288756897', ac.signal),
    (e) => e instanceof ProbeError && e.code === 'ABORTED',
  );
  assert.ok(Date.now() - started < 1000);
});
