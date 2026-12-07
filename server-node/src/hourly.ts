// 录制整合器 + 碎块拼合（移植 server/hourly.py）
// 采集始终是 10s 小分段；本模块按可配置粒度（默认 1 小时，settings.merge_minutes）
// 把已结束的区段无损拼成 hourly/YYYYMMDD-HHMMSS.mp4（文件名 = 区段起点），
// 不足一个粒度的碎块在间隔允许时拼成一个，保证"一个整合区段 = 一个文件"。
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { findFfmpeg, findFfprobe } from './ffmpeg.js';

const SEG_RE = /^(\d{8})-(\d{6})\.mp4$/;
const STABLE_AGE_S = 30;      // 分段 mtime 早于该秒数才视为已写完
const MAX_SOURCE_SEGMENT_BYTES = 1024 ** 3; // 10s 分段正常只有几 MB；超过 1GB 视为卡死异常文件
const CONCAT_TIMEOUT_S = 1800;
const SESSION_GAP_S = 180;    // 相邻文件间隔小于该值视为同一录制时段

// 分段文件名（YYYYMMDD-HHMMSS）→ 起始时刻 epoch ms
function nameStartMs(name: string): number | null {
  const m = SEG_RE.exec(name);
  if (!m) return null;
  const dt = new Date(
    Number(m[1].slice(0, 4)), Number(m[1].slice(4, 6)) - 1, Number(m[1].slice(6, 8)),
    Number(m[2].slice(0, 2)), Number(m[2].slice(2, 4)), Number(m[2].slice(4, 6)));
  return Number.isNaN(dt.getTime()) ? null : dt.getTime();
}

// 区段起点 ms → 输出文件名时间戳 YYYYMMDD-HHMMSS
function stampOf(ms: number): string {
  const d = new Date(ms);
  return '' + d.getFullYear() + pad2(d.getMonth() + 1) + pad2(d.getDate()) + '-' +
    pad2(d.getHours()) + pad2(d.getMinutes()) + pad2(d.getSeconds());
}

function sleep(ms: number): Promise<void> { return new Promise(r => setTimeout(r, ms)); }

function exec(argv: string[], timeoutS: number, signal?: AbortSignal): Promise<{ rc: number; err: string; out: string }> {
  if (signal?.aborted) return Promise.resolve({ rc: -2, err: 'aborted', out: '' });
  return new Promise(resolve => {
    let p: ReturnType<typeof spawn>;
    try {
      p = spawn(argv[0], argv.slice(1), { stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (e) {
      resolve({ rc: -1, err: e instanceof Error ? e.message : String(e), out: '' });
      return;
    }
    let err = '';
    let out = '';
    p.stderr?.on('data', (d: Buffer) => { if (err.length < 4000) err += d.toString('utf8'); });
    p.stdout?.on('data', (d: Buffer) => { if (out.length < 4000) out += d.toString('utf8'); });
    let done = false;
    let timer: NodeJS.Timeout | null = null;
    let abortTimer: NodeJS.Timeout | null = null;
    const onAbort = () => {
      try { p.kill('SIGKILL'); } catch { /* ignore */ }
      // 等子进程 close 释放文件句柄后再返回；最多再等 2 秒
      abortTimer = setTimeout(() => finish(-2), 2000);
      if (abortTimer.unref) abortTimer.unref();
    };
    const finish = (rc: number) => {
      if (done) return;
      done = true;
      if (timer) clearTimeout(timer);
      if (abortTimer) clearTimeout(abortTimer);
      signal?.removeEventListener('abort', onAbort);
      resolve({ rc, err: err.slice(-400), out });
    };
    timer = setTimeout(() => {
      try { p.kill('SIGKILL'); } catch { /* ignore */ }
      finish(-9);
    }, timeoutS * 1000);
    p.on('error', () => { finish(-1); });
    p.on('close', rc => { finish(rc === null ? -1 : rc); });
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function pad2(n: number): string { return n < 10 ? '0' + n : String(n); }

function ffmpegPath(): string {
  // 解析失败时上抛，由 consolidateRoom/stitchPartials 的调用方记录；不要回退裸名
  return findFfmpeg();
}
function ffprobePath(): string {
  return findFfprobe();
}

async function probeDuration(file: string, signal?: AbortSignal): Promise<number | null> {
  const probe = ffprobePath();
  const { rc, out } = await exec([probe, '-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', file], 60, signal);
  if (rc !== 0) return null;
  const v = parseFloat(out.trim().split('\n')[0] || '');
  return Number.isFinite(v) && v > 0 ? v : null;
}

async function probeDurationByFile(file: string, signal?: AbortSignal): Promise<number | null> {
  return probeDuration(file, signal);
}

// 读取 meta（start_ms / duration_s），缺失时用文件名/ffprobe 兜底
async function metaOf(outDir: string, name: string, signal?: AbortSignal): Promise<{ startMs: number | null; dur: number | null }> {
  let startMs: number | null = null;
  let dur: number | null = null;
  try {
    const meta = JSON.parse(await fs.promises.readFile(path.join(outDir, name.slice(0, -4) + '.meta.json'), 'utf8'));
    if (meta && typeof meta.start_ms === 'number') startMs = meta.start_ms;
    if (meta && typeof meta.duration_s === 'number') dur = meta.duration_s;
  } catch { /* ignore */ }
  if (startMs === null) {
    const m = SEG_RE.exec(name);
    if (m) {
      const dt = new Date(
        Number(m[1].slice(0, 4)), Number(m[1].slice(4, 6)) - 1, Number(m[1].slice(6, 8)),
        Number(m[2].slice(0, 2)), Number(m[2].slice(2, 4)), Number(m[2].slice(4, 6)));
      if (!Number.isNaN(dt.getTime())) startMs = dt.getTime();
    }
  }
  if (dur === null) dur = await probeDurationByFile(path.join(outDir, name), signal);
  return { startMs, dur };
}

export async function consolidateRoom(ridDir: string, bucketSeconds = 3600, signal?: AbortSignal): Promise<string> {
  if (signal?.aborted) return '';
  try {
    if (!fs.existsSync(ridDir) || !fs.statSync(ridDir).isDirectory()) return '';
  } catch { return ''; }
  const now = Date.now() / 1000;
  const bucketMs = Math.max(60, Math.round(bucketSeconds)) * 1000;
  const nowMs = Date.now();
  const buckets = new Map<number, string[]>();   // 区段起点 ms → 分段列表
  let names: string[] = [];
  try { names = fs.readdirSync(ridDir); } catch { return ''; }
  for (const name of names) {
    if (!name.endsWith('.mp4')) continue;
    const st = nameStartMs(name);
    if (st === null) continue;
    const bs = Math.floor(st / bucketMs) * bucketMs;
    if (bs + bucketMs > nowMs) continue;         // 该整合区段还没结束
    const full = path.join(ridDir, name);
    try {
      const st = fs.statSync(full);
      if (st.size > MAX_SOURCE_SEGMENT_BYTES) {
        console.log('* [' + path.basename(ridDir) + '] 跳异常大分段 ' + name + ' (' + Math.round(st.size / 1048576) + ' MB)');
        continue;
      }
      if (now - st.mtimeMs / 1000 < STABLE_AGE_S) continue; // 可能还在写
    } catch { continue; }
    const arr = buckets.get(bs) || [];
    arr.push(full);
    buckets.set(bs, arr);
  }
  if (!buckets.size) return '';

  const outDir = path.join(ridDir, 'hourly');
  try { fs.mkdirSync(outDir, { recursive: true }); } catch { /* ignore */ }
  const ff = ffmpegPath();
  const done: string[] = [];

  for (const bs of [...buckets.keys()].sort((x, y) => x - y)) {
    if (signal?.aborted) break;
    const stem = stampOf(bs);
    const out = path.join(outDir, stem + '.mp4');
    if (fs.existsSync(out)) continue;
    const segs = (buckets.get(bs) || []).sort();
    const lst = path.join(outDir, '.concat-' + stem + '.txt');
    const lines = segs.map(s => "file '" + s.replace(/'/g, "'\\''") + "'");
    try { fs.writeFileSync(lst, lines.join('\n') + '\n', 'utf8'); } catch { continue; }
    const tmp = path.join(outDir, path.basename(out) + '.part');
    const { rc, err } = await exec(
      [ff, '-y', '-f', 'concat', '-safe', '0', '-i', lst,
        '-c', 'copy', '-movflags', '+faststart', '-f', 'mp4', tmp],
      CONCAT_TIMEOUT_S, signal);
    if (signal?.aborted) {
      try { fs.unlinkSync(tmp); } catch { /* ignore */ }
      try { fs.unlinkSync(lst); } catch { /* ignore */ }
      return done.join('; ');
    }
    let okOut = false;
    try { okOut = rc === 0 && fs.existsSync(tmp) && fs.statSync(tmp).size > 0; } catch { okOut = false; }
    if (!okOut) {
      try { fs.unlinkSync(tmp); } catch { /* ignore */ }
      try { fs.unlinkSync(lst); } catch { /* ignore */ }
      console.log('* [' + path.basename(ridDir) + '] ' + stem + ' 整合失败 rc=' + rc + ' err=' + JSON.stringify(err));
      continue;
    }
    try { fs.renameSync(tmp, out); } catch { continue; }
    // 首段真实起始时间，供时间流按内容位置摆放
    let firstStartMs: number | null = null;
    const m = SEG_RE.exec(path.basename(segs[0]));
    if (m) {
      const dt = new Date(
        Number(m[1].slice(0, 4)), Number(m[1].slice(4, 6)) - 1, Number(m[1].slice(6, 8)),
        Number(m[2].slice(0, 2)), Number(m[2].slice(2, 4)), Number(m[2].slice(4, 6)));
      if (!Number.isNaN(dt.getTime())) firstStartMs = dt.getTime();
    }
    const duration = await probeDuration(out, signal);
    if (duration) {
      try {
        fs.writeFileSync(path.join(outDir, stem + '.meta.json'),
          JSON.stringify({ duration_s: Math.round(duration * 10) / 10, start_ms: firstStartMs }), 'utf8');
      } catch { /* ignore */ }
    }
    // 源 10s 分段归档保留到 parts/（防止后续需要），顶层目录保持干净
    const archDir = path.join(ridDir, 'parts', stem);
    try { fs.mkdirSync(archDir, { recursive: true }); } catch { /* ignore */ }
    for (const s of segs) {
      try { fs.renameSync(s, path.join(archDir, path.basename(s))); } catch { /* ignore */ }
    }
    try { fs.unlinkSync(lst); } catch { /* ignore */ }
    done.push(stem + '：' + segs.length + '段 → ' + path.basename(out));
  }
  return done.join('; ');
}

export async function stitchPartials(ridDir: string, bucketSeconds = 3600, signal?: AbortSignal): Promise<string> {
  if (signal?.aborted) return '';
  const subOk = Math.max(60, Math.round(bucketSeconds) - 300);  // 不足一个粒度视为碎块（秒）
  const maxOk = Math.round(bucketSeconds) + 900;               // 拼后超过 粒度+15min 不再拼（秒）
  const outDir = path.join(ridDir, 'hourly');
  try {
    if (!fs.existsSync(outDir)) return '';
  } catch { return ''; }
  const ff = ffmpegPath();
  const infos: Array<[string, number, number]> = [];
  let names: string[] = [];
  try { names = fs.readdirSync(outDir).filter(n => n.endsWith('.mp4')).sort(); } catch { return ''; }
  for (const name of names) {
    if (signal?.aborted) return '';
    const { startMs, dur } = await metaOf(outDir, name, signal);
    if (startMs === null || !dur) continue; // 信息不全的文件跳过（不参与拼合，也不阻断其他）
    infos.push([name, startMs, dur]);
  }
  const changed: string[] = [];
  let i = 0;
  while (i + 1 < infos.length) {
    if (signal?.aborted) break;
    const a = infos[i];
    const b = infos[i + 1];
    const aEndS = (a[1] + a[2] * 1000) / 1000;
    const gap = b[1] / 1000 - aEndS;
    if (gap <= SESSION_GAP_S && a[2] < subOk && b[2] < subOk && a[2] + b[2] <= maxOk) {
      const lst = path.join(outDir, '.stitch.txt');
      const aFull = path.join(outDir, a[0]).replace(/'/g, "'\\''");
      const bFull = path.join(outDir, b[0]).replace(/'/g, "'\\''");
      try { fs.writeFileSync(lst, "file '" + aFull + "'\nfile '" + bFull + "'\n", 'utf8'); } catch { break; }
      const tmp = path.join(outDir, a[0] + '.part');
      const { rc, err } = await exec(
        [ff, '-y', '-f', 'concat', '-safe', '0', '-i', lst,
          '-c', 'copy', '-movflags', '+faststart', '-f', 'mp4', tmp],
        CONCAT_TIMEOUT_S, signal);
      try { fs.unlinkSync(lst); } catch { /* ignore */ }
      if (signal?.aborted) {
        try { fs.unlinkSync(tmp); } catch { /* ignore */ }
        return changed.join('; ');
      }
      let okOut = false;
      try { okOut = rc === 0 && fs.existsSync(tmp) && fs.statSync(tmp).size > 0; } catch { okOut = false; }
      if (!okOut) {
        try { fs.unlinkSync(tmp); } catch { /* ignore */ }
        console.log('* [stitch] ' + path.basename(ridDir) + ' ' + a[0] + '+' + b[0] + ' 失败 rc=' + rc + ' err=' + JSON.stringify(err));
        i += 1;
        continue;
      }
      try { fs.renameSync(tmp, path.join(outDir, a[0])); } catch { i += 1; continue; }
      try {
        fs.writeFileSync(path.join(outDir, a[0].slice(0, -4) + '.meta.json'),
          JSON.stringify({ duration_s: Math.round((a[2] + b[2]) * 10) / 10, start_ms: a[1] }), 'utf8');
      } catch { /* ignore */ }
      try { fs.unlinkSync(path.join(outDir, b[0])); } catch { /* ignore */ }
      try { fs.unlinkSync(path.join(outDir, b[0].slice(0, -4) + '.meta.json')); } catch { /* ignore */ }
      changed.push(a[0] + ' ← ' + b[0]);
      a[2] += b[2];
      infos.splice(i + 1, 1);   // 新 a 可能还能与下一个继续拼
    } else {
      i += 1;
    }
  }
  return changed.join('; ');
}
