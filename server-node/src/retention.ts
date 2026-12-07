// 录制保留策略：优先按录像起始时间（文件名/ meta.start_ms）清理，缺失时回退 mtime；
// 低磁盘时删除最旧的已整合/归档文件（hourly、parts），不碰当前录制分段。
// 只删除本程序生成的文件类型，遇到符号链接或未知文件时跳过对应目录。
import fs from 'node:fs';
import path from 'node:path';

const fsp = fs.promises;

export type RetentionResult = { removed: number; freed_bytes: number };

const SEG_NAME_RE = /^(\d{8})-(\d{6})/;

function nameTimeMs(name: string): number | null {
  const m = SEG_NAME_RE.exec(name);
  if (!m) return null;
  const ms = new Date(
    Number(m[1].slice(0, 4)), Number(m[1].slice(4, 6)) - 1, Number(m[1].slice(6, 8)),
    Number(m[2].slice(0, 2)), Number(m[2].slice(2, 4)), Number(m[2].slice(4, 6)),
  ).getTime();
  return Number.isNaN(ms) ? null : ms;
}

async function metaStartMs(metaFile: string): Promise<number | null> {
  try {
    const parsed = JSON.parse(await fsp.readFile(metaFile, 'utf8'));
    const ms = Number(parsed && parsed.start_ms);
    return Number.isFinite(ms) ? ms : null;
  } catch {
    return null;
  }
}

type RecordingKind = 'hourly' | 'parts' | 'top';

async function recordingTimeMs(full: string, name: string, kind: RecordingKind): Promise<number | null> {
  if (kind === 'parts' || kind === 'top') {
    return /\.mp4$/i.test(name) ? nameTimeMs(name) : null;
  }
  if (/\.mp4$/i.test(name)) {
    return (await metaStartMs(full.slice(0, -4) + '.meta.json')) ?? nameTimeMs(name);
  }
  if (name.endsWith('.meta.json')) {
    return (await metaStartMs(full)) ?? nameTimeMs(name);
  }
  return null;
}

async function staleSize(full: string, cutoff: number, kind: RecordingKind, signal?: AbortSignal): Promise<number> {
  if (signal?.aborted) return -1;
  try {
    const st = await fsp.lstat(full);
    if (!st.isFile()) return -1;
    const recorded = await recordingTimeMs(full, path.basename(full), kind);
    if (signal?.aborted) return -1;
    return (recorded ?? st.mtimeMs) < cutoff ? st.size : -1;
  } catch {
    return -1;
  }
}

async function removeStaleFile(
  full: string,
  cutoff: number,
  kind: RecordingKind,
  acc: RetentionResult,
  signal?: AbortSignal,
): Promise<void> {
  if (signal?.aborted) return;
  const size = await staleSize(full, cutoff, kind, signal);
  if (size < 0 || signal?.aborted) return;
  try {
    await fsp.unlink(full);
    acc.removed += 1;
    acc.freed_bytes += size;
  } catch { /* 文件可能正被读取或已删除 */ }
}

// parts 下每个目录代表一个已整合区段；整个目录都过期才删，避免误删当前片段
async function removeStaleTree(dir: string, cutoff: number, acc: RetentionResult, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return;
  let entries: fs.Dirent[];
  try {
    entries = await fsp.readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }
  const files: Array<{ full: string; size: number }> = [];
  let newest = 0;
  let safe = true;
  for (const entry of entries) {
    if (signal?.aborted) return;
    if (!entry.isFile()) { safe = false; continue; }
    const full = path.join(dir, entry.name);
    try {
      const st = await fsp.lstat(full);
      if (!st.isFile()) { safe = false; continue; }
      const recorded = await recordingTimeMs(full, entry.name, 'parts');
      const timeMs = recorded ?? st.mtimeMs;
      files.push({ full, size: st.size });
      if (timeMs > newest) newest = timeMs;
    } catch {
      safe = false;
    }
  }
  if (safe && files.length && newest < cutoff) {
    for (const file of files) {
      if (signal?.aborted) return;
      try {
        await fsp.unlink(file.full);
        acc.removed += 1;
        acc.freed_bytes += file.size;
      } catch { /* ignore */ }
    }
    try { await fsp.rmdir(dir); } catch { /* ignore */ }
    return;
  }
  if (safe && entries.length === 0) {
    try {
      const st = await fsp.stat(dir);
      if (st.mtimeMs < cutoff) await fsp.rmdir(dir);
    } catch { /* ignore */ }
  }
}

async function cleanupRoomDir(roomDir: string, cutoff: number, acc: RetentionResult, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return;
  let entries: fs.Dirent[];
  try {
    entries = await fsp.readdir(roomDir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (signal?.aborted) return;
    const full = path.join(roomDir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === 'hourly') {
        let hourly: fs.Dirent[] = [];
        try { hourly = await fsp.readdir(full, { withFileTypes: true }); } catch { continue; }
        for (const f of hourly) {
          if (signal?.aborted) return;
          if (!f.isFile()) continue;
          const name = f.name;
          if (name.endsWith('.mp4') || name.endsWith('.meta.json') || name.endsWith('.part')
            || (name.startsWith('.concat-') && name.endsWith('.txt'))) {
            await removeStaleFile(path.join(full, name), cutoff, 'hourly', acc, signal);
          }
        }
      } else if (entry.name === 'parts') {
        let parts: fs.Dirent[] = [];
        try { parts = await fsp.readdir(full, { withFileTypes: true }); } catch { continue; }
        for (const p of parts) {
          if (signal?.aborted) return;
          if (p.isDirectory()) await removeStaleTree(path.join(full, p.name), cutoff, acc, signal);
        }
      }
      continue;
    }
    if (!entry.isFile()) continue;
    const name = entry.name;
    if (name.endsWith('.mp4') || name === '.snap.jpg' || name === '.snap.tmp.jpg' || name === '.record.log.1') {
      await removeStaleFile(full, cutoff, 'top', acc, signal);
    }
  }
}

export async function cleanupRecordings(root: string, retentionDays: number, nowMs = Date.now(), signal?: AbortSignal): Promise<RetentionResult> {
  const days = Math.min(3650, Math.max(0, Math.floor(Number(retentionDays) || 0)));
  const acc: RetentionResult = { removed: 0, freed_bytes: 0 };
  if (!days || signal?.aborted) return acc;
  const cutoff = nowMs - days * 24 * 60 * 60 * 1000;
  const rootDir = path.resolve(root);
  let platforms: fs.Dirent[] = [];
  try { platforms = await fsp.readdir(rootDir, { withFileTypes: true }); } catch { return acc; }
  for (const platform of platforms) {
    if (signal?.aborted) return acc;
    if (!platform.isDirectory()) continue;
    const platformDir = path.join(rootDir, platform.name);
    let rooms: fs.Dirent[] = [];
    try { rooms = await fsp.readdir(platformDir, { withFileTypes: true }); } catch { continue; }
    for (const room of rooms) {
      if (signal?.aborted) return acc;
      if (room.isDirectory()) await cleanupRoomDir(path.join(platformDir, room.name), cutoff, acc, signal);
    }
  }
  return acc;
}

// ---------- 低磁盘水位：删除最旧的已整合/归档录像 ----------
type DiskFileCandidate = {
  kind: 'file';
  file: string;
  metaFile: string | null;
  size: number;
  metaSize: number;
  timeMs: number;
  topLevel?: boolean;
};
type DiskTreeCandidate = {
  kind: 'tree';
  dir: string;
  files: Array<{ full: string; size: number }>;
  size: number;
  timeMs: number;
};
type DiskCandidate = DiskFileCandidate | DiskTreeCandidate;

async function collectDiskCandidates(rootDir: string, signal: AbortSignal | undefined, nowMs: number): Promise<DiskCandidate[]> {
  const out: DiskCandidate[] = [];
  let platforms: fs.Dirent[] = [];
  try { platforms = await fsp.readdir(rootDir, { withFileTypes: true }); } catch { return out; }
  for (const platform of platforms) {
    if (signal?.aborted) return out;
    if (!platform.isDirectory() || platform.name.startsWith('.')) continue;
    const platformDir = path.join(rootDir, platform.name);
    let rooms: fs.Dirent[] = [];
    try { rooms = await fsp.readdir(platformDir, { withFileTypes: true }); } catch { continue; }
    for (const room of rooms) {
      if (signal?.aborted) return out;
      if (!room.isDirectory() || room.name.startsWith('.')) continue;
      const roomDir = path.join(platformDir, room.name);

      const hourlyDir = path.join(roomDir, 'hourly');
      let hourly: fs.Dirent[] = [];
      try { hourly = await fsp.readdir(hourlyDir, { withFileTypes: true }); } catch { /* no hourly */ }
      for (const entry of hourly) {
        if (signal?.aborted) return out;
        if (!entry.isFile() || !/\.mp4$/i.test(entry.name)) continue;
        const full = path.join(hourlyDir, entry.name);
        try {
          const st = await fsp.lstat(full);
          if (!st.isFile()) continue;
          const timeMs = await recordingTimeMs(full, entry.name, 'hourly');
          if (timeMs === null) continue;
          let size = st.size;
          let metaSize = 0;
          let metaFile: string | null = null;
          const meta = full.slice(0, -4) + '.meta.json';
          try {
            const mt = await fsp.lstat(meta);
            if (mt.isFile()) { metaFile = meta; metaSize = mt.size; size += mt.size; }
          } catch { /* no meta */ }
          out.push({ kind: 'file', file: full, metaFile, size, metaSize, timeMs });
        } catch { /* skip unreadable */ }
      }

      const partsDir = path.join(roomDir, 'parts');
      let parts: fs.Dirent[] = [];
      try { parts = await fsp.readdir(partsDir, { withFileTypes: true }); } catch { /* no parts */ }
      for (const part of parts) {
        if (signal?.aborted) return out;
        if (!part.isDirectory()) continue;
        const dir = path.join(partsDir, part.name);
        let entries: fs.Dirent[] = [];
        try { entries = await fsp.readdir(dir, { withFileTypes: true }); } catch { continue; }
        const files: Array<{ full: string; size: number }> = [];
        let newest = 0;
        let safe = true;
        for (const entry of entries) {
          if (signal?.aborted) return out;
          if (!entry.isFile()) { safe = false; continue; }
          const full = path.join(dir, entry.name);
          try {
            const st = await fsp.lstat(full);
            if (!st.isFile()) { safe = false; continue; }
            const recorded = await recordingTimeMs(full, entry.name, 'parts');
            files.push({ full, size: st.size });
            newest = Math.max(newest, recorded ?? st.mtimeMs);
          } catch {
            safe = false;
          }
        }
        if (safe && files.length) {
          out.push({
            kind: 'tree',
            dir,
            files,
            size: files.reduce((sum, f) => sum + f.size, 0),
            timeMs: newest,
          });
        }
      }

      // 顶层 10s 分段是尚未合并的录制；只有 hourly/parts 不够时才作为最后手段删除，
      // 且只选 10 分钟前、已写完的分段，避免碰到当前录制/HLS 窗口。
      const topCutoff = nowMs - 10 * 60_000;
      let tops: fs.Dirent[] = [];
      try { tops = await fsp.readdir(roomDir, { withFileTypes: true }); } catch { /* ignore */ }
      for (const entry of tops) {
        if (signal?.aborted) return out;
        if (!entry.isFile() || !/\.mp4$/i.test(entry.name)) continue;
        const full = path.join(roomDir, entry.name);
        const timeMs = nameTimeMs(entry.name);
        if (timeMs === null || timeMs > topCutoff) continue;
        try {
          const st = await fsp.lstat(full);
          if (!st.isFile() || nowMs - st.mtimeMs < 60_000) continue;
          out.push({
            kind: 'file',
            file: full,
            metaFile: null,
            size: st.size,
            metaSize: 0,
            timeMs,
            topLevel: true,
          });
        } catch { /* skip */ }
      }
    }
  }
  return out;
}

export async function cleanupOldestRecordings(
  root: string,
  needBytes: number,
  signal?: AbortSignal,
  nowMs = Date.now(),
): Promise<RetentionResult> {
  const acc: RetentionResult = { removed: 0, freed_bytes: 0 };
  if (!(needBytes > 0) || signal?.aborted) return acc;
  const candidates = await collectDiskCandidates(path.resolve(root), signal, nowMs);
  if (signal?.aborted) return acc;
  const primaryBytes = candidates
    .filter(candidate => candidate.kind === 'tree' || !candidate.topLevel)
    .reduce((sum, candidate) => sum + candidate.size, 0);
  // hourly/parts 足够时不碰顶层分段；不够才把 10 分钟前的旧顶层分段纳入
  const pool = primaryBytes >= needBytes
    ? candidates.filter(candidate => candidate.kind === 'tree' || !candidate.topLevel)
    : candidates;
  pool.sort((a, b) => a.timeMs - b.timeMs || b.size - a.size);

  for (const candidate of pool) {
    if (signal?.aborted || acc.freed_bytes >= needBytes) break;
    if (candidate.kind === 'tree') {
      // 一个 parts 目录代表一段已整合归档；一旦选中就整段删完，避免留下半段
      for (const file of candidate.files) {
        if (signal?.aborted) break;
        try {
          await fsp.unlink(file.full);
          acc.removed += 1;
          acc.freed_bytes += file.size;
        } catch { /* 正被读取或已删除 */ }
      }
      try { await fsp.rmdir(candidate.dir); } catch { /* 还有文件未删掉 */ }
    } else {
      try {
        await fsp.unlink(candidate.file);
        acc.removed += 1;
        acc.freed_bytes += candidate.size - candidate.metaSize;
        if (candidate.metaFile) {
          try {
            await fsp.unlink(candidate.metaFile);
            acc.removed += 1;
            acc.freed_bytes += candidate.metaSize;
          } catch { /* meta 可稍后按年龄清理 */ }
        }
      } catch { /* 文件正被播放或已删除 */ }
    }
  }
  return acc;
}

// 取录制目录所在文件系统的剩余空间；目录不存在时向上找已存在的父目录
export function freeBytesForPath(target: string): number | null {
  let current = path.resolve(target);
  for (let i = 0; i < 6; i++) {
    try {
      const st = fs.statfsSync(current);
      return Number(st.bavail) * Number(st.bsize);
    } catch {
      const parent = path.dirname(current);
      if (parent === current) break;
      current = parent;
    }
  }
  return null;
}
