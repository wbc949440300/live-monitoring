import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

// 单文件可执行（Node SEA）时，资源目录 = 可执行文件所在目录；
// 源码/编译版运行 dist/main.js 时：dist -> server-node -> 项目根
let _seaChecked: boolean | null = null;
function runningAsSea(): boolean {
  if (_seaChecked === null) {
    try {
      _seaChecked = createRequire(process.execPath)('node:sea').isSea() === true;
    } catch { _seaChecked = false; }
  }
  return _seaChecked;
}

function resolveAppDir(): string {
  if (runningAsSea()) return path.dirname(process.execPath);
  try {
    const entry = process.argv[1];
    if (entry) return path.resolve(path.dirname(fs.realpathSync(entry)), '..', '..');
  } catch { /* fallthrough */ }
  return process.cwd();
}

export const APP_DIR = resolveAppDir();

// 旧核心仅在显式设置 LIVE_MONITOR_CORE 时使用；分发版不再写死开发机路径
export const OLD_CORE = process.env.LIVE_MONITOR_CORE || '';

export const ROOMS_FILE = path.join(APP_DIR, 'server', 'rooms.json');
export const WEB_DIST = path.join(APP_DIR, 'web', 'dist');

const ENV_ROOT = (process.env.RECORDINGS_ROOT || '').trim();

export type RoomCfg = {
  rid: string;
  platform?: string;
  alias?: string;
  enabled?: boolean;
  record?: boolean;
};

function normalizeConfig(parsed: unknown): Record<string, unknown> | null {
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const cfg = parsed as Record<string, unknown>;
  if (!Array.isArray(cfg.rooms)) cfg.rooms = [];
  return cfg;
}

export function loadConfig(): Record<string, unknown> {
  let writeAllowed = true;
  if (fs.existsSync(ROOMS_FILE)) {
    try {
      const cfg = normalizeConfig(JSON.parse(fs.readFileSync(ROOMS_FILE, 'utf8')));
      if (cfg) return cfg;
      throw new Error('配置必须是 JSON 对象');
    } catch (e) {
      // 解析失败先备份，避免用示例配置直接覆盖用户房间列表
      const backup = ROOMS_FILE + '.bad-' + Date.now();
      try {
        fs.renameSync(ROOMS_FILE, backup);
        console.error('* rooms.json 无法解析，已备份到 ' + backup + '：' + (e instanceof Error ? e.message : String(e)));
      } catch (renameErr) {
        writeAllowed = false;
        console.error('* rooms.json 无法解析且备份失败，保留原文件：' + (renameErr instanceof Error ? renameErr.message : String(renameErr)));
      }
    }
  }
  const example = path.join(APP_DIR, 'server', 'rooms.example.json');
  let cfg: Record<string, unknown> = { rooms: [] };
  try {
    if (fs.existsSync(example)) {
      const parsed = normalizeConfig(JSON.parse(fs.readFileSync(example, 'utf8')));
      if (parsed) cfg = parsed;
    }
  } catch { /* ignore */ }
  if (writeAllowed) {
    try {
      fs.mkdirSync(path.dirname(ROOMS_FILE), { recursive: true });
      fs.writeFileSync(ROOMS_FILE, JSON.stringify(cfg, null, 2), 'utf8');
    } catch { /* ignore */ }
  }
  return cfg;
}

export const CONFIG = loadConfig() as {
  rooms?: RoomCfg[];
  recordings_root?: string | null;
  poll_interval_s?: number;
  segment_seconds?: number;
  record_default?: boolean;
  /** 整合粒度（分钟），缺省 60 = 每小时一个完整视频 */
  merge_minutes?: number;
  /** 录制保留天数，0/缺省 = 不清理 */
  retention_days?: number;
  /** 最低剩余磁盘空间（GB），0/缺省 = 不限制 */
  min_free_gb?: number;
};

export function resetRoot(): string {
  if (ENV_ROOT) return ENV_ROOT;
  // 旧核心目录在目标机器不存在时（分发部署）退回包内 recordings
  if (OLD_CORE && fs.existsSync(OLD_CORE)) return path.join(OLD_CORE, 'data', 'recordings');
  return path.join(APP_DIR, 'recordings');
}

export function envRoot(): string { return ENV_ROOT; }

export function defaultRoot(): string {
  if (ENV_ROOT) return ENV_ROOT;
  if (CONFIG.recordings_root) return String(CONFIG.recordings_root);
  return resetRoot();
}

let recordingsRoot = defaultRoot();

export function getRoot(): string { return recordingsRoot; }
export function setRoot(p: string): void { recordingsRoot = p; }

export function rootSource(): 'env' | 'config' | 'default' {
  if (ENV_ROOT) return 'env';
  if (CONFIG.recordings_root) return 'config';
  return 'default';
}

export function saveConfig(): void {
  fs.mkdirSync(path.dirname(ROOMS_FILE), { recursive: true });
  const tmp = ROOMS_FILE + '.tmp-' + process.pid;
  fs.writeFileSync(tmp, JSON.stringify(CONFIG, null, 2) + '\n', 'utf8');
  try {
    fs.renameSync(tmp, ROOMS_FILE);
  } catch (renameErr) {
    // Windows 上目标文件被短暂占用时 rename 可能失败，退化为覆盖写
    try {
      fs.copyFileSync(tmp, ROOMS_FILE);
    } catch (copyErr) {
      try { fs.unlinkSync(tmp); } catch { /* ignore */ }
      throw copyErr;
    }
    try { fs.unlinkSync(tmp); } catch { /* ignore */ }
  }
}

export function rooms(): RoomCfg[] { return CONFIG.rooms || []; }

/**
 * 房间的内部状态键：平台 + 房间号。
 * 平台不同但房间号相同的两个直播间必须各自独立探测/录制，
 * 只按 rid 做键会让它们互相覆盖（探测缓存串数据、录制器只跑其中一个）。
 */
export function roomKey(platform: unknown, rid: unknown): string {
  return String(platform || 'douyin').toLowerCase() + '/' + String(rid || '');
}

/** 从配置房间对象取内部状态键 */
export function roomKeyOf(room: { platform?: unknown; rid?: unknown }): string {
  return roomKey(room.platform, room.rid);
}
