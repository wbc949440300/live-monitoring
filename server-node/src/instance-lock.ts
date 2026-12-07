// 跨平台实例锁：用原子 mkdir 抢锁，锁目录内记录 PID/主机/随机令牌，并定期刷新心跳。
// 只允许同一安装目录（配置）和同一录制根目录各一个服务进程，避免竞争配置与整时合并。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';

export type LockOwner = {
  pid?: number;
  token?: string;
  hostname?: string;
  started_at?: string;
  role?: string;
};

export type LockHandle = {
  path: string;
  release(): void;
};

export type LockResult =
  | { ok: true; handle: LockHandle }
  | { ok: false; reason: 'busy' | 'error'; owner?: LockOwner; message?: string };

const OWNER_FILE = 'owner.json';
const HEARTBEAT_MS = 30_000;
const STALE_MS = 5 * 60_000;
const INIT_STALE_MS = 60_000;

function pidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    // 无权限检查说明进程仍存在（Windows/不同用户）
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}

type LockState = { owner: LockOwner | null; mtimeMs: number; isDir: boolean };

function readState(lockPath: string): LockState | null {
  try {
    const stat = fs.statSync(lockPath);
    let owner: LockOwner | null = null;
    let mtimeMs = stat.mtimeMs;
    if (stat.isDirectory()) {
      try {
        const ownerPath = path.join(lockPath, OWNER_FILE);
        const ownerStat = fs.statSync(ownerPath);
        mtimeMs = ownerStat.mtimeMs;
        owner = JSON.parse(fs.readFileSync(ownerPath, 'utf8')) as LockOwner;
      } catch { /* 目录刚创建、owner 尚未写入 */ }
    }
    return { owner, mtimeMs, isDir: stat.isDirectory() };
  } catch {
    return null;
  }
}

function isStale(state: LockState, now: number): boolean {
  const age = now - state.mtimeMs;
  if (!state.isDir) return age > STALE_MS;
  if (!state.owner) return age > INIT_STALE_MS;
  const owner = state.owner;
  if (!Number.isInteger(owner.pid) || !owner.pid) return age > INIT_STALE_MS;
  if (owner.hostname && owner.hostname !== os.hostname()) return age > STALE_MS;
  if (!pidAlive(owner.pid)) return true;
  return age > STALE_MS;
}

function buildHandle(lockDir: string, owner: LockOwner): LockHandle {
  const token = String(owner.token || '');
  const ownerPath = path.join(lockDir, OWNER_FILE);
  let released = false;
  const timer = setInterval(() => {
    try {
      const current = JSON.parse(fs.readFileSync(ownerPath, 'utf8')) as LockOwner;
      if (current.token !== token) return;
      const now = new Date();
      fs.utimesSync(ownerPath, now, now);
    } catch { /* 被接管或文件暂不可读 */ }
  }, HEARTBEAT_MS);
  timer.unref();
  return {
    path: lockDir,
    release() {
      if (released) return;
      released = true;
      clearInterval(timer);
      try {
        const current = JSON.parse(fs.readFileSync(ownerPath, 'utf8')) as LockOwner;
        if (current.token === token) fs.rmSync(lockDir, { recursive: true, force: true });
      } catch { /* 已被清理或接管 */ }
    },
  };
}

export function acquireInstanceLock(lockPath: string, role: string): LockResult {
  const absolute = path.resolve(lockPath);
  try {
    fs.mkdirSync(path.dirname(absolute), { recursive: true });
  } catch (e) {
    return {
      ok: false,
      reason: 'error',
      message: '无法创建锁目录：' + (e instanceof Error ? e.message : String(e)),
    };
  }

  for (let attempt = 0; attempt < 3; attempt += 1) {
    const owner: LockOwner = {
      pid: process.pid,
      token: randomBytes(16).toString('hex'),
      hostname: os.hostname(),
      started_at: new Date().toISOString(),
      role,
    };
    try {
      fs.mkdirSync(absolute);
      try {
        fs.writeFileSync(path.join(absolute, OWNER_FILE), JSON.stringify(owner) + '\n', {
          encoding: 'utf8',
          mode: 0o600,
        });
      } catch (e) {
        try { fs.rmSync(absolute, { recursive: true, force: true }); } catch { /* ignore */ }
        return {
          ok: false,
          reason: 'error',
          message: '无法写入实例锁：' + (e instanceof Error ? e.message : String(e)),
        };
      }
      return { ok: true, handle: buildHandle(absolute, owner) };
    } catch (e) {
      const err = e as NodeJS.ErrnoException;
      if (err.code !== 'EEXIST') {
        return { ok: false, reason: 'error', message: err.message || String(e) };
      }
      const state = readState(absolute);
      if (!state) continue;
      if (!isStale(state, Date.now())) {
        return { ok: false, reason: 'busy', owner: state.owner || undefined };
      }
      try { fs.rmSync(absolute, { recursive: true, force: true }); } catch { /* retry */ }
    }
  }
  return { ok: false, reason: 'error', message: '实例锁冲突，重试后仍无法获取' };
}

export function describeLockOwner(owner?: LockOwner): string {
  if (!owner) return '另一个正在启动的实例';
  const parts: string[] = [];
  if (owner.pid) parts.push('PID ' + owner.pid);
  if (owner.hostname) parts.push('主机 ' + owner.hostname);
  if (owner.started_at) parts.push('启动于 ' + owner.started_at);
  return parts.join('，') || '未知进程';
}
