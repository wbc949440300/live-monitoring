// ffmpeg 解析白名单：显式配置优先、跳过不可信 PATH 目录、只有不可信候选时明确报错。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const EXE = process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg';

// 不用 os.tmpdir()：Windows 上临时目录本身就在解析器的“不可信位置”黑名单里，
// 测试需要一个中立的普通目录来代表“可信安装位置”。
const TEST_ROOT = fs.mkdtempSync(path.join(process.cwd(), '.ffmpeg-test-'));
function mkTempDir(prefix) {
  return fs.mkdtempSync(path.join(TEST_ROOT, prefix));
}
process.on('exit', () => {
  try { fs.rmSync(TEST_ROOT, { recursive: true, force: true }); } catch { /* ignore */ }
});

function touchExe(dir) {
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, EXE);
  fs.writeFileSync(file, '');
  if (process.platform !== 'win32') fs.chmodSync(file, 0o755);
  return file;
}

// 每个用例都重新 import，避开模块级缓存（PATH/环境变量会被改写）
async function loadFresh(env) {
  const saved = { PATH: process.env.PATH, FFMPEG: process.env.LIVE_MONITOR_FFMPEG };
  Object.assign(process.env, env);
  const mod = await import('../dist/ffmpeg.js?' + Math.random());
  mod.resetFfmpegCache();
  return {
    mod,
    restore() {
      process.env.PATH = saved.PATH;
      if (saved.FFMPEG === undefined) delete process.env.LIVE_MONITOR_FFMPEG;
      else process.env.LIVE_MONITOR_FFMPEG = saved.FFMPEG;
      mod.resetFfmpegCache();
    },
  };
}

test('ffmpeg: explicit LIVE_MONITOR_FFMPEG wins over PATH', async () => {
  const trusted = mkTempDir('ff-trusted-');
  const other = mkTempDir('ff-other-');
  const explicit = touchExe(trusted);
  touchExe(other);
  const ctx = await loadFresh({
    LIVE_MONITOR_FFMPEG: explicit,
    PATH: other,
  });
  try {
    assert.equal(ctx.mod.findFfmpeg(), path.resolve(explicit));
  } finally {
    ctx.restore();
    fs.rmSync(trusted, { recursive: true, force: true });
    fs.rmSync(other, { recursive: true, force: true });
  }
});

test('ffmpeg: missing explicit path falls back to PATH scan', async () => {
  const dir = mkTempDir('ff-fallback-');
  const exe = touchExe(dir);
  const ctx = await loadFresh({
    LIVE_MONITOR_FFMPEG: path.join(dir, 'does-not-exist' + EXE),
    PATH: dir,
  });
  try {
    assert.equal(ctx.mod.findFfmpeg(), exe);
  } finally {
    ctx.restore();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('ffmpeg: world-writable PATH dir is skipped on POSIX', { skip: process.platform === 'win32' }, async () => {
  const shared = mkTempDir('ff-shared-');
  const safe = mkTempDir('ff-safe-');
  touchExe(shared);
  const safeExe = touchExe(safe);
  fs.chmodSync(shared, 0o777); // 模拟 /tmp 这类任何用户可写目录
  const ctx = await loadFresh({
    LIVE_MONITOR_FFMPEG: '',
    PATH: shared + path.delimiter + safe,
  });
  try {
    assert.equal(ctx.mod.findFfmpeg(), safeExe, 'should skip the world-writable dir');
  } finally {
    ctx.restore();
    fs.rmSync(shared, { recursive: true, force: true });
    fs.rmSync(safe, { recursive: true, force: true });
  }
});

test('ffmpeg: only untrusted candidates throws instead of executing them', { skip: process.platform === 'win32' }, async () => {
  const shared = mkTempDir('ff-only-shared-');
  touchExe(shared);
  fs.chmodSync(shared, 0o777);
  const ctx = await loadFresh({
    LIVE_MONITOR_FFMPEG: '',
    PATH: shared,
  });
  try {
    assert.throws(() => ctx.mod.findFfmpeg(), /不可信目录/);
  } finally {
    ctx.restore();
    fs.rmSync(shared, { recursive: true, force: true });
  }
});

test('ffmpeg: no candidate at all keeps legacy bare-name fallback', async () => {
  const empty = mkTempDir('ff-empty-');
  const ctx = await loadFresh({
    LIVE_MONITOR_FFMPEG: '',
    PATH: empty,
  });
  try {
    assert.equal(ctx.mod.findFfmpeg(), 'ffmpeg');
  } finally {
    ctx.restore();
    fs.rmSync(empty, { recursive: true, force: true });
  }
});

test('ffprobe: resolved next to the chosen ffmpeg, never from an untrusted dir', async () => {
  const dir = mkTempDir('ff-probe-');
  const ff = touchExe(dir);
  const probeName = process.platform === 'win32' ? 'ffprobe.exe' : 'ffprobe';
  fs.writeFileSync(path.join(dir, probeName), '');
  const ctx = await loadFresh({ LIVE_MONITOR_FFMPEG: ff, PATH: '' });
  try {
    assert.equal(ctx.mod.findFfprobe(), path.join(path.dirname(ff), probeName));
  } finally {
    ctx.restore();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('ffprobe: explicit LIVE_MONITOR_FFPROBE wins', async () => {
  const dir = mkTempDir('ff-probe-env-');
  const ff = touchExe(dir);
  const probeName = process.platform === 'win32' ? 'ffprobe.exe' : 'ffprobe';
  const probe = path.join(dir, probeName);
  fs.writeFileSync(probe, '');
  const savedProbe = process.env.LIVE_MONITOR_FFPROBE;
  process.env.LIVE_MONITOR_FFPROBE = probe;
  const ctx = await loadFresh({ LIVE_MONITOR_FFMPEG: ff, PATH: '' });
  try {
    assert.equal(ctx.mod.findFfprobe(), path.resolve(probe));
  } finally {
    ctx.restore();
    if (savedProbe === undefined) delete process.env.LIVE_MONITOR_FFPROBE;
    else process.env.LIVE_MONITOR_FFPROBE = savedProbe;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
