import fs from 'node:fs';
import path from 'node:path';
import { APP_DIR } from './config.js';

// ffmpeg 解析顺序（越靠前越可信）：
//   1. LIVE_MONITOR_FFMPEG 显式指定（云端 systemd 用的就是这条）
//   2. 随包分发的 <包目录>/ffmpeg/
//   3. PATH 中的系统级安装目录（/usr/bin、C:\Program Files\...、System32）
//   4. PATH 中的其他目录，前提是不属于“任意用户可写”的危险位置
// 危险位置一律跳过：否则投放一个同名 ffmpeg 就能在录制进程里执行任意代码。
// 若 PATH 里只存在危险位置的候选，直接抛错而不是回退裸名——裸名会再次按同一条
// PATH 解析到那个不可信文件，等于没修。

const EXE = (base: string) => (process.platform === 'win32' ? base + '.exe' : base);

const SYSTEM_PREFIXES_WIN = [
  process.env.ProgramFiles,
  process.env['ProgramFiles(x86)'],
  process.env.ProgramW6432,
  process.env.SystemRoot ? path.join(process.env.SystemRoot, 'System32') : '',
].filter((dir): dir is string => !!dir).map(dir => path.resolve(dir).toLowerCase());

const SYSTEM_DIRS_UNIX = ['/usr/bin', '/usr/local/bin', '/bin', '/usr/sbin', '/usr/local/sbin', '/snap/bin'];

function isSystemDir(dir: string): boolean {
  const resolved = path.resolve(dir);
  if (process.platform === 'win32') {
    const lower = resolved.toLowerCase();
    return SYSTEM_PREFIXES_WIN.some(prefix => lower === prefix || lower.startsWith(prefix + path.sep));
  }
  return SYSTEM_DIRS_UNIX.includes(resolved);
}

// Windows 读 ACL 代价高且不可靠，改用已知危险位置：临时目录（含其子目录）、
// 下载目录、当前工作目录本身。注意不封 cwd 的子目录，否则会误伤安装在
// 当前目录下的合法便携版；cwd 本身是经典的“当前目录攻击”入口，必须排除。
function isDangerousWinDir(dir: string): boolean {
  const lower = path.resolve(dir).toLowerCase();
  const tempDirs = [process.env.TEMP, process.env.TMP]
    .filter((d): d is string => !!d)
    .map(d => path.resolve(d).toLowerCase());
  const exactDirs = [
    process.cwd(),
    process.env.USERPROFILE ? path.join(process.env.USERPROFILE, 'Downloads') : '',
  ].filter((d): d is string => !!d).map(d => path.resolve(d).toLowerCase());
  return tempDirs.some(d => lower === d || lower.startsWith(d + path.sep))
    || exactDirs.includes(lower);
}

// POSIX 可以直接看权限位：o+w 表示任何用户都能往里放文件
function isWorldWritable(dir: string): boolean {
  try {
    const st = fs.statSync(dir);
    return st.isDirectory() && (st.mode & 0o002) !== 0;
  } catch {
    return false;
  }
}

function isTrustedPathDir(dir: string): boolean {
  if (!dir || !path.isAbsolute(dir)) return false;
  if (isSystemDir(dir)) return true;
  if (process.platform === 'win32') return !isDangerousWinDir(dir);
  return !isWorldWritable(dir);
}

function fileExists(file: string): boolean {
  try { return fs.statSync(file).isFile(); } catch { return false; }
}

function resolveEnvOverride(): string | null {
  const env = (process.env.LIVE_MONITOR_FFMPEG || '').trim();
  if (!env) return null;
  if (!fileExists(env)) {
    console.warn('* LIVE_MONITOR_FFMPEG 指向的文件不存在：' + env + '，改为自动查找 ffmpeg');
    return null;
  }
  return path.resolve(env);
}

type PathScan = { trusted: string | null; rejected: string[] };

function scanPath(base: string): PathScan {
  const exe = EXE(base);
  const rejected: string[] = [];
  const seen = new Set<string>();
  for (const raw of (process.env.PATH || '').split(path.delimiter)) {
    const dir = raw.trim().replace(/^"(.*)"$/, '$1');
    if (!dir || !path.isAbsolute(dir)) continue;
    const key = process.platform === 'win32' ? dir.toLowerCase() : dir;
    if (seen.has(key)) continue;
    seen.add(key);
    const candidate = path.join(dir, exe);
    if (!fileExists(candidate)) continue;
    if (isTrustedPathDir(dir)) return { trusted: candidate, rejected };
    rejected.push(candidate);
  }
  return { trusted: null, rejected };
}

let cachedFfmpeg: string | null = null;

/** 解析 ffmpeg 路径。PATH 中只存在不可信候选时抛错，避免静默执行被投放的二进制。 */
export function findFfmpeg(): string {
  if (cachedFfmpeg) return cachedFfmpeg;

  const env = resolveEnvOverride();
  if (env) { cachedFfmpeg = env; return env; }

  const bundled = path.join(APP_DIR, 'ffmpeg', EXE('ffmpeg'));
  if (fileExists(bundled)) { cachedFfmpeg = bundled; return bundled; }

  const scan = scanPath('ffmpeg');
  if (scan.trusted) {
    cachedFfmpeg = scan.trusted;
    return scan.trusted;
  }
  if (scan.rejected.length) {
    throw new Error('PATH 中的 ffmpeg 位于不可信目录（可能被任意用户写入）：'
      + scan.rejected.join(', ')
      + '。请设置 LIVE_MONITOR_FFMPEG 指向可信的 ffmpeg，或把 ffmpeg 放进 <包目录>/ffmpeg/');
  }
  // 完全没有找到：保留旧行为，交给 spawn 按名字解析并报 ENOENT
  return 'ffmpeg';
}

/** ffprobe 与 ffmpeg 成对发行，必须同目录，避免混用不同版本 */
export function findFfprobe(): string {
  const env = (process.env.LIVE_MONITOR_FFPROBE || '').trim();
  if (env && fileExists(env)) return path.resolve(env);
  let ff: string;
  try { ff = findFfmpeg(); } catch { return 'ffprobe'; }
  if (!path.isAbsolute(ff)) return 'ffprobe';
  const probe = path.join(path.dirname(ff), EXE('ffprobe'));
  return fileExists(probe) ? probe : 'ffprobe';
}

/** 仅供测试：清空解析缓存 */
export function resetFfmpegCache(): void {
  cachedFfmpeg = null;
}

export function isHttpSource(url: string): boolean {
  const lower = url.toLowerCase();
  return lower.startsWith('http://') || lower.startsWith('https://');
}

export type RecordOpts = {
  durationS?: number | null;
  container?: string;
  segmentSeconds?: number | null;
  reconnect?: boolean;
  connectTimeoutS?: number;
};

// 与旧核心 build_record_command 一致：-c copy 零转码 + HTTP 自动重连 + 分片 mp4 碎片化封装
export function buildRecordCommand(sourceUrl: string, output: string, opts: RecordOpts = {}): string[] {
  const container = (opts.container || 'mp4').toLowerCase().replace(/^\./, '');
  const seg = opts.segmentSeconds ?? null;
  const dur = opts.durationS ?? null;
  const reconnect = opts.reconnect !== false;
  const connectTimeoutS = opts.connectTimeoutS ?? 15;

  const cmd: string[] = [
    findFfmpeg(),
    // -nostats：关闭每 0.5s 的进度输出，避免长期录制把 stderr 日志刷大
    '-hide_banner', '-loglevel', 'warning', '-nostats',
    '-rw_timeout', String(connectTimeoutS * 1_000_000),
  ];
  if (reconnect && isHttpSource(sourceUrl)) {
    cmd.push('-reconnect', '1', '-reconnect_streamed', '1',
      '-reconnect_on_network_error', '1', '-reconnect_delay_max', '30');
  }
  cmd.push('-fflags', '+genpts', '-i', sourceUrl);
  if (dur !== null && dur > 0) {
    cmd.push('-t', String(dur), '-nostdin');
  }
  cmd.push('-c', 'copy');
  if (seg !== null && seg > 0) {
    cmd.push('-f', 'segment', '-segment_time', String(seg), '-break_non_keyframes', '1', '-segment_format', container);
    if (container === 'mp4') {
      // 碎片化封装必须传给 segment 内部的 mp4 muxer，否则强杀后整片 moov 缺失不可播
      cmd.push('-segment_format_options', 'movflags=+frag_keyframe+empty_moov+default_base_moof');
    }
    cmd.push('-reset_timestamps', '1', '-strftime', '1');
  } else if (container === 'mp4') {
    cmd.push('-movflags', '+frag_keyframe+empty_moov');
  }
  cmd.push(output);
  return cmd;
}

// 分片模板：文件名 = 片段真实开始时间（配合 -strftime 1），天然可排序
export function segmentTemplate(segDir: string, container = 'mp4'): string {
  const ext = container === 'mp4' ? '.mp4' : '.' + container;
  return path.join(segDir, '%Y%m%d-%H%M%S' + ext);
}
