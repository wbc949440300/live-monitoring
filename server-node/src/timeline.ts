// 录制时间流构建（移植 server/main.py build_timeline）
import fs from 'node:fs';
import path from 'node:path';
import { getRoot, rooms } from './config.js';

const SEG_RE = /^(\d{8})-(\d{6})\.mp4$/;
const GAP_SPLIT_MS = 180 * 1000; // 分段间隔超过 3 分钟视为两段录制时段

export type Segment = {
  file: string;
  url: string;
  start: number;
  end: number;
  duration_s: number;
  size: number;
};

export type Timeline = {
  rid: string;
  platform: string;
  alias: string;
  title: string;
  anchor_name: string;
  status: string;
  available_dates: string[];
  date: string;
  session: { start: number; end: number; duration_s: number };
  sessions: Array<{ id: string; start: number; end: number; label: string; color: string }>;
  segments: Segment[];
  markers: Array<{ at: number; type: string; label: string }>;
  live_url: string | null;
  empty?: boolean;
  empty_reason?: string;
};

function pad2(n: number): string { return n < 10 ? '0' + n : String(n); }

function parseStart(name: string): { date: string; ms: number } | null {
  const m = SEG_RE.exec(name);
  if (!m) return null;
  const date = m[1];
  const hm = m[2];
  const dt = new Date(
    Number(date.slice(0, 4)), Number(date.slice(4, 6)) - 1, Number(date.slice(6, 8)),
    Number(hm.slice(0, 2)), Number(hm.slice(2, 4)), Number(hm.slice(4, 6)));
  const ms = dt.getTime();
  if (Number.isNaN(ms)) return null;
  return { date, ms };
}

export function buildTimeline(rid: string, dateParam: string | null, platformHint?: string | null): Timeline {
  const cfgRooms = rooms();
  const hint = platformHint ? String(platformHint).toLowerCase() : '';
  const hinted = hint
    ? cfgRooms.find(r => String(r.rid) === rid
      && String(r.platform || 'douyin').toLowerCase() === hint)
    : undefined;
  const rawPlatform = (hinted || cfgRooms.find(r => String(r.rid) === rid))?.platform;
  const platform = rawPlatform != null && /^[A-Za-z0-9_-]{1,32}$/.test(String(rawPlatform))
    ? String(rawPlatform)
    : (hint || 'douyin');
  const roomCfg = cfgRooms.find(r => String(r.rid) === rid) || {} as Record<string, unknown>;
  const alias = String((roomCfg as { alias?: string }).alias || rid);

  const emptyTimeline = (reason: string): Timeline => {
    const nowMs = Date.now();
    return {
      rid, platform, alias,
      title: '', anchor_name: '', status: 'UNKNOWN',
      available_dates: [], date: dateParam || '',
      session: { start: nowMs, end: nowMs, duration_s: 0 },
      sessions: [], segments: [], markers: [],
      live_url: null, empty: true, empty_reason: reason,
    };
  };
  // date 缺省在下方按可选日期取；这里先放占位再覆盖
  const empty = (reason: string): Timeline => {
    const t = emptyTimeline(reason);
    t.date = dateParam || nowDateStr();
    return t;
  };
  function nowDateStr(): string {
    const d = new Date();
    return '' + d.getFullYear() + pad2(d.getMonth() + 1) + pad2(d.getDate());
  }

  const segDir = path.join(getRoot(), platform, rid);
  try {
    if (!fs.existsSync(segDir) || !fs.statSync(segDir).isDirectory()) return empty('该房间还没有录制数据');
  } catch {
    return empty('该房间还没有录制数据');
  }

  // 解析全部分段 -> {date: [{start, rel, size, durMs?}]}
  const byDate = new Map<string, Array<{ start: number; rel: string; size: number }>>();
  const hourlyDur = new Map<string, number>();
  const add = (full: string, rel: string) => {
    try {
      const parsed = parseStart(path.basename(rel));
      if (!parsed) return;
      const arr = byDate.get(parsed.date) || [];
      arr.push({ start: parsed.ms, rel, size: fs.statSync(full).size });
      byDate.set(parsed.date, arr);
    } catch { /* ignore */ }
  };

  for (const name of fs.readdirSync(segDir).sort()) {
    if (!name.endsWith('.mp4')) continue;
    add(path.join(segDir, name), name);
  }
  // 整时合并文件 hourly/YYYYMMDD-HH0000.mp4（1小时1个视频）
  const hourlyDir = path.join(segDir, 'hourly');
  try {
    if (fs.existsSync(hourlyDir)) {
      for (const name of fs.readdirSync(hourlyDir).sort()) {
        if (!name.endsWith('.mp4')) continue;
        const parsed = parseStart(name);
        if (!parsed) continue;
        const full = path.join(hourlyDir, name);
        const rel = 'hourly/' + name;
        let startMs = parsed.ms;
        try {
          const meta = JSON.parse(fs.readFileSync(path.join(hourlyDir, name.slice(0, -4) + '.meta.json'), 'utf8'));
          if (meta && typeof meta.start_ms === 'number') startMs = meta.start_ms;  // meta 记录首段真实起始时间
          hourlyDur.set(rel, (typeof meta.duration_s === 'number' ? meta.duration_s : 3600) * 1000);
        } catch {
          hourlyDur.set(rel, 3600_000);
        }
        const arr = byDate.get(parsed.date) || [];
        arr.push({ start: startMs, rel, size: fs.statSync(full).size });
        byDate.set(parsed.date, arr);
      }
    }
  } catch { /* ignore */ }

  // 已被整合文件覆盖的零散分段不再列出（按覆盖区间判断，兼容任意整合粒度）
  for (const [d, entries] of [...byDate.entries()]) {
    const covered = entries.filter(e => e.rel.startsWith('hourly/')).map(e => ({
      s: e.start,
      e: e.start + (hourlyDur.get(e.rel) ?? 3600_000),
    }));
    if (covered.length) {
      byDate.set(d, entries.filter(e => e.rel.startsWith('hourly/')
        || !covered.some(c => e.start >= c.s - 1000 && e.start < c.e + 1000)));
    }
  }
  if (!byDate.size) return empty('录制目录里没有可识别的分段');

  const dates = [...byDate.keys()].sort().reverse();
  const chosen = dateParam && byDate.has(dateParam) ? dateParam : dates[0];
  const segs = (byDate.get(chosen) || []).slice().sort((a, b) => a.start - b.start);

  const segments: Segment[] = [];
  const sessions: Timeline['sessions'] = [];
  const markers: Timeline['markers'] = [];
  let sessStart: number | null = null;
  let sessIdx = 0;
  let prevEnd: number | null = null;
  const colors = ['#7b5cf5', '#5bc4a0', '#f09a3e', '#7d90f0', '#ff9eb5'];

  // 分段真实时长未知（文件名只有起点），用「中位相邻间隔」估算，封顶 15 分钟
  const starts = segs.map(s => s.start);
  const deltas = starts.slice(1).map((b, i) => b - starts[i]).sort((a, b) => a - b);
  const estDur = Math.min(deltas.length ? deltas[Math.floor(deltas.length / 2)] : 60_000, 15 * 60_000);

  const closeSession = (endMs: number) => {
    if (sessStart === null) return;
    sessIdx += 1;
    sessions.push({
      id: 's' + sessIdx,
      start: sessStart, end: endMs,
      label: '录制时段 ' + sessIdx,
      color: colors[Math.min(sessIdx - 1, 4)],
    });
    sessStart = null;
  };

  segs.forEach((seg, i) => {
    const baseDur = hourlyDur.get(seg.rel) ?? estDur;
    const endMs = i + 1 < segs.length ? Math.min(seg.start + baseDur, segs[i + 1].start) : seg.start + baseDur;

    // 与上一分段的间隔过大：视为断流重连，切开录制时段
    if (prevEnd !== null && seg.start - prevEnd > GAP_SPLIT_MS) {
      closeSession(prevEnd);
      markers.push({ at: seg.start, type: 'gap', label: '断流重连' });
    }
    if (sessStart === null) {
      sessStart = seg.start;
      markers.push({ at: seg.start, type: 'live_start', label: '开始录制' });
    }
    prevEnd = endMs;
    segments.push({
      file: seg.rel,
      url: '/api/recordings/' + rid + '/' + seg.rel,
      start: seg.start, end: endMs,
      duration_s: Math.max(0, Math.round((endMs - seg.start) / 1000)),
      size: seg.size,
    });
  });
  closeSession(prevEnd ?? (segments.length ? segments[segments.length - 1].end : 0));

  const startAll = segments[0].start;
  const endAll = segments[segments.length - 1].end;
  let isLiveNow = false;
  try {
    const tops = fs.readdirSync(segDir).filter(n => n.endsWith('.mp4')).sort();
    if (tops.length) {
      const mtime = fs.statSync(path.join(segDir, tops[tops.length - 1])).mtimeMs;
      isLiveNow = Date.now() - mtime < 120_000; // 最新分段 2 分钟内有写入 → 正在直播/录制
    }
  } catch { /* ignore */ }

  return {
    rid, platform, alias,
    title: '', anchor_name: '', status: 'RECORDING',
    available_dates: dates,
    date: chosen,
    session: { start: startAll, end: endAll, duration_s: Math.round((endAll - startAll) / 1000) },
    sessions, segments, markers,
    live_url: isLiveNow ? '/api/rooms/' + rid + '/live.m3u8' : null,
  };
}
