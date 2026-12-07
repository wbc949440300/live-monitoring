// HLS 辅助：按分段文件真实边界计算时长、生成单调序号、提取 fMP4 初始化段。
import fs from 'node:fs';
import path from 'node:path';

const SEG_RE = /^(\d{8})-(\d{6})\.mp4$/;
export const HLS_INIT_NAME = '.hls-init';

export type HlsSegment = {
  name: string;
  startMs: number;
  durationS: number;
  mtimeMs: number;
};

function startMsOf(name: string): number | null {
  const m = SEG_RE.exec(name);
  if (!m) return null;
  const dt = new Date(
    Number(m[1].slice(0, 4)), Number(m[1].slice(4, 6)) - 1, Number(m[1].slice(6, 8)),
    Number(m[2].slice(0, 2)), Number(m[2].slice(2, 4)), Number(m[2].slice(4, 6)));
  const ms = dt.getTime();
  return Number.isNaN(ms) ? null : ms;
}

// 相邻分段用下一个分段的起点作为真实边界；最后一段用写入 mtime 估算。
export function buildHlsSegments(segDir: string, names: string[], nominalSeconds: number): HlsSegment[] {
  const nominal = Math.max(1, Math.round(Number(nominalSeconds) || 10));
  const cap = Math.max(120, nominal * 10);
  const entries: Array<{ name: string; startMs: number; mtimeMs: number }> = [];
  for (const name of names) {
    const startMs = startMsOf(name);
    if (startMs === null) continue;
    try {
      const st = fs.statSync(path.join(segDir, name));
      entries.push({ name, startMs, mtimeMs: st.mtimeMs });
    } catch { /* ignore */ }
  }
  entries.sort((a, b) => a.startMs - b.startMs);

  return entries.map((entry, i) => {
    let duration = 0;
    if (i + 1 < entries.length) {
      const gap = (entries[i + 1].startMs - entry.startMs) / 1000;
      if (gap >= 0.2 && gap <= Math.max(30, nominal * 3)) duration = gap;
    }
    if (!duration) {
      const byMtime = (entry.mtimeMs - entry.startMs) / 1000;
      if (byMtime >= 0.2 && byMtime <= cap) duration = byMtime;
    }
    if (!duration) duration = nominal;
    return {
      name: entry.name,
      startMs: entry.startMs,
      mtimeMs: entry.mtimeMs,
      durationS: Math.max(0.2, Math.round(duration * 1000) / 1000),
    };
  });
}

// 每个房间维护一个分段序号状态；滑动窗口前进时序号按新增分段递增，跨零点不回绕。
const sequenceState = new Map<string, { next: number; byName: Map<string, number> }>();

export function hlsSequenceFor(roomKey: string, segments: HlsSegment[], nominalSeconds: number): number {
  if (!segments.length) return 0;
  const nominal = Math.max(1, Math.round(Number(nominalSeconds) || 10));
  let state = sequenceState.get(roomKey);
  if (!state) {
    state = { next: Math.floor(segments[0].startMs / 1000 / nominal), byName: new Map() };
    sequenceState.set(roomKey, state);
  }
  for (const segment of segments) {
    if (!state.byName.has(segment.name)) {
      state.byName.set(segment.name, state.next);
      state.next += 1;
    }
  }
  const current = new Set(segments.map(segment => segment.name));
  for (const name of [...state.byName.keys()]) {
    if (!current.has(name)) state.byName.delete(name);
  }
  return state.byName.get(segments[0].name) ?? 0;
}

// 每个 fMP4 分段都包含 ftyp+moov；提取出来作为 HLS EXT-X-MAP 初始化段。
export function ensureHlsInit(segDir: string, sourceName: string): string | null {
  const source = path.join(segDir, sourceName);
  const out = path.join(segDir, HLS_INIT_NAME);
  let fd: number | null = null;
  try {
    const srcStat = fs.statSync(source);
    try {
      const outStat = fs.statSync(out);
      if (outStat.isFile() && outStat.size > 0 && outStat.mtimeMs >= srcStat.mtimeMs) return out;
    } catch { /* regenerate */ }

    fd = fs.openSync(source, 'r');
    const header = Buffer.alloc(16);
    const chunks: Buffer[] = [];
    let offset = 0;
    let hasFtyp = false;
    let hasMoov = false;
    while (offset + 8 <= srcStat.size) {
      const read = fs.readSync(fd, header, 0, 16, offset);
      if (read < 8) break;
      let boxSize = header.readUInt32BE(0);
      const type = header.toString('ascii', 4, 8);
      let headerSize = 8;
      if (boxSize === 1) {
        if (read < 16) break;
        boxSize = Number(header.readBigUInt64BE(8));
        headerSize = 16;
      } else if (boxSize === 0) {
        boxSize = srcStat.size - offset;
      }
      if (boxSize < headerSize || offset + boxSize > srcStat.size) break;
      if (type === 'ftyp' || type === 'moov') {
        const box = Buffer.alloc(boxSize);
        fs.readSync(fd, box, 0, boxSize, offset);
        chunks.push(box);
        if (type === 'ftyp') hasFtyp = true;
        if (type === 'moov') hasMoov = true;
      }
      offset += boxSize;
      if (hasFtyp && hasMoov) break;
    }
    fs.closeSync(fd);
    fd = null;
    if (!hasFtyp || !hasMoov || !chunks.length) return null;

    const tmp = out + '.tmp-' + process.pid;
    fs.writeFileSync(tmp, Buffer.concat(chunks));
    try {
      fs.renameSync(tmp, out);
    } catch {
      try { fs.unlinkSync(tmp); } catch { /* ignore */ }
      return null;
    }
    return out;
  } catch {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch { /* ignore */ }
    }
    return null;
  }
}
