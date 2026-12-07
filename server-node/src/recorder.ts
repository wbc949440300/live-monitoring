// 内置低延迟录制监督器（移植 server/recorder.py）
// 12s 轮询发现开播 → 秒拉 ffmpeg（FLV 直链直录，-c copy，10s 快速分段）
// 锁共存：.record.lock（PID+时间），他人新锁让路 75s，陈旧/死进程锁立即接管
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { buildRecordCommand, segmentTemplate } from './ffmpeg.js';
import { consolidateRoom, stitchPartials } from './hourly.js';
import { cleanupRecordings, cleanupOldestRecordings, freeBytesForPath } from './retention.js';
import { roomKey } from './config.js';

const FOREIGN_LOCK_FRESH_S = 75; // 别人的锁比这新 → 让路；更旧 → 视为陈旧锁接管
const QUICK_FAIL_RUNTIME_S = 30; // ffmpeg 启动后活不过该秒数记一次"快速失败"
const LOG_ROTATE_BYTES = 20 * 1024 * 1024;
const RETENTION_INTERVAL_MS = 60 * 60 * 1000;
const DISK_CHECK_INTERVAL_MS = 30 * 1000;
const DISK_CLEANUP_INTERVAL_MS = 60 * 1000;
const DISK_CLEANUP_HEADROOM = 1.1; // 低于阈值时清到阈值上方 10%，避免刚清完又立刻暂停
// 未设置 min_free_gb 时的硬保护线：剩余低于此值暂停录制（不删文件，等人工清理）
const DISK_HARD_STOP_GB = 0.2;

type RunRec = {
  proc: ChildProcess | null;
  log: BoundedLogWriter | null;
  segDir: string | null;
  startedAt: number;
  since: string | null;
  quickFails: number;
  lastFailAt: number;
  note: string;
};

function newRun(): RunRec {
  return { proc: null, log: null, segDir: null, startedAt: 0, since: null, quickFails: 0, lastFailAt: 0, note: '' };
}

// ffmpeg 的 stderr 转由本进程落盘：超过上限后停止写入但继续排空管道，
// 避免异常流把 .record.log 写成数百 MB，也避免管道堵塞拖住录制。
export class BoundedLogWriter {
  private stream: fs.WriteStream | null;
  bytes = 0;
  capped = false;
  constructor(file: string, private cap: number) {
    try { this.bytes = fs.statSync(file).size; } catch { this.bytes = 0; }
    this.stream = fs.createWriteStream(file, { flags: 'a' });
    this.stream.on('error', () => { this.capped = true; });
  }
  /** 返回 false 表示下游有背压，调用方应暂停读取并在 drain 后恢复 */
  write(chunk: Buffer): boolean {
    if (!this.stream || this.capped) return true;
    if (this.bytes >= this.cap) { this.reachCap(); return true; }
    const room = this.cap - this.bytes;
    if (chunk.length >= room) {
      if (room > 0) this.stream.write(chunk.subarray(0, room));
      this.bytes = this.cap;
      this.reachCap();
      return true;
    }
    this.bytes += chunk.length;
    return this.stream.write(chunk);
  }
  private reachCap(): void {
    if (this.capped) return;
    this.capped = true;
    try {
      this.stream?.write('\n==== 日志达到 ' + Math.round(this.cap / 1048576)
        + 'MB 上限，后续 ffmpeg 输出已丢弃 ====\n');
    } catch { /* ignore */ }
  }
  onceDrain(cb: () => void): void {
    const stream = this.stream;
    if (!stream) { cb(); return; }
    const done = () => {
      stream.removeListener('error', done);
      cb();
    };
    stream.once('drain', done);
    stream.once('error', done);
  }
  close(): Promise<void> {
    const stream = this.stream;
    this.stream = null;
    if (!stream || stream.destroyed || stream.closed) return Promise.resolve();
    return new Promise(resolve => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        resolve();
      };
      stream.once('close', finish);
      stream.once('error', finish);
      try { stream.end(); } catch { finish(); }
    });
  }
}

function sleep(ms: number): Promise<void> { return new Promise(r => setTimeout(r, ms)); }

// 日志前缀：同一房间号可能同时存在于多个平台，只打 rid 无法区分
function tag(platform: string, rid: string): string {
  return '[' + (platform || 'douyin') + '/' + rid + ']';
}

function nowS(): number { return Date.now() / 1000; }

function localIso(): string {
  const d = new Date();
  const p2 = (n: number) => (n < 10 ? '0' + n : String(n));
  return d.getFullYear() + '-' + p2(d.getMonth() + 1) + '-' + p2(d.getDate())
    + 'T' + p2(d.getHours()) + ':' + p2(d.getMinutes()) + ':' + p2(d.getSeconds());
}

function pidAlive(pidS: string): boolean {
  const pid = parseInt(pidS, 10);
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === 'EPERM') return true;   // 存在但无权限 → 活
    return false;                        // ESRCH 等 → 已死
  }
}

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('timeout')), ms);
    p.then(v => { clearTimeout(t); resolve(v); }, e => { clearTimeout(t); reject(e); });
  });
}

export type SupervisorOpts = {
  roomsGetter: () => Array<Record<string, unknown>>;
  probeFn: (room: Record<string, unknown>) => Promise<Record<string, unknown>>;
  recordingsRoot: string;
  pollIntervalS?: number;
  segmentSeconds?: number;
  staggerS?: number;
  probeTimeoutS?: number;
  recordDefault?: boolean;
  /** 整合粒度（秒），动态读取；缺省 1 小时 */
  mergeSecondsFn?: () => number;
  /** 录制保留天数，0 = 不清理 */
  retentionDaysFn?: () => number;
  /** 最低剩余磁盘空间（GB），0 = 不限制 */
  minFreeGbFn?: () => number;
};

export class Supervisor {
  roomsGetter: SupervisorOpts['roomsGetter'];
  probeFn: SupervisorOpts['probeFn'];
  root: string;
  pollIntervalS: number;
  segmentSeconds: number;
  staggerS: number;
  probeTimeoutS: number;
  recordDefault: boolean;
  mergeSecondsFn: () => number;
  retentionDaysFn: () => number;
  minFreeGbFn: () => number;
  runs = new Map<string, RunRec>();
  private loopPromise: Promise<void> | null = null;
  private stopping = false;
  private hourlyLast = 0;
  private retentionLast = 0;
  private retentionPromise: Promise<void> | null = null;
  private retentionAbort = new AbortController();
  private diskCleanupLast = 0;
  private diskCleanupPromise: Promise<void> | null = null;
  private diskCache: { t: number; free: number | null } = { t: 0, free: null };
  private diskLow = false;
  private abortController = new AbortController();
  private wakers: Array<() => void> = [];

  constructor(o: SupervisorOpts) {
    this.roomsGetter = o.roomsGetter;
    this.probeFn = o.probeFn;
    this.root = o.recordingsRoot;
    this.pollIntervalS = Math.max(3, Number(o.pollIntervalS ?? 12));
    this.segmentSeconds = Math.max(2, Math.round(Number(o.segmentSeconds ?? 10)));
    this.staggerS = Number(o.staggerS ?? 0.4);
    this.probeTimeoutS = Number(o.probeTimeoutS ?? 15);
    this.recordDefault = o.recordDefault !== false;
    this.mergeSecondsFn = o.mergeSecondsFn ?? (() => 3600);
    this.retentionDaysFn = o.retentionDaysFn ?? (() => 0);
    this.minFreeGbFn = o.minFreeGbFn ?? (() => 0);
  }

  // ---------- 可中断 sleep：stop() 时立刻唤醒循环 ----------
  private nap(ms: number): Promise<void> {
    return new Promise(resolve => {
      const t = setTimeout(() => { this.dropWaker(w); resolve(); }, ms);
      const w = () => { clearTimeout(t); resolve(); };
      this.wakers.push(w);
    });
  }
  private dropWaker(w: () => void): void {
    const i = this.wakers.indexOf(w);
    if (i >= 0) this.wakers.splice(i, 1);
  }
  private wakeAll(): void {
    for (const w of this.wakers.splice(0)) w();
  }

  // ---------- 状态查询 ----------
  private isRunAlive(r: RunRec | undefined): boolean {
    return !!r && !!r.proc && r.proc.exitCode === null && r.proc.signalCode === null;
  }

  /** 精确查询某个平台上的房间是否在录（同号跨平台互不影响） */
  isRecordingOf(platform: unknown, rid: unknown): boolean {
    return this.isRunAlive(this.runs.get(roomKey(platform, rid)));
  }

  noteOf(platform: unknown, rid: unknown): string {
    return (this.runs.get(roomKey(platform, rid)) || { note: '' }).note;
  }

  /** 房间号可能对应多个平台，任一在录即视为录制中 */
  isRecording(rid: string): boolean {
    const wanted = String(rid);
    for (const [key, run] of this.runs) {
      if (key.slice(key.indexOf('/') + 1) === wanted && this.isRunAlive(run)) return true;
    }
    return false;
  }

  note(rid: string): string {
    const wanted = String(rid);
    let found = '';
    for (const [key, run] of this.runs) {
      if (key.slice(key.indexOf('/') + 1) === wanted && run.note) found = run.note;
    }
    return found;
  }

  /** 停止指定平台上的房间录制（同号的其他平台不受影响） */
  async stopRoomOf(platform: unknown, rid: unknown): Promise<void> {
    const key = roomKey(platform, rid);
    if (this.runs.has(key)) await this.teardown(key, true);
  }

  /** 停止该房间号在所有平台上的录制 */
  async stopRoom(rid: string): Promise<void> {
    const wanted = String(rid);
    for (const key of [...this.runs.keys()]) {
      if (key.slice(key.indexOf('/') + 1) === wanted) await this.teardown(key, true);
    }
  }

  /** 键为 platform/rid，同号不同平台不会互相覆盖 */
  statusMap(): Record<string, { recording: boolean; note: string; since: string | null; quick_fails: number }> {
    const out: Record<string, { recording: boolean; note: string; since: string | null; quick_fails: number }> = {};
    for (const [key, r] of this.runs) {
      out[key] = { recording: this.isRunAlive(r), note: r.note, since: r.since, quick_fails: r.quickFails };
    }
    return out;
  }

  // ---------- 生命周期 ----------
  start(): void {
    if (!this.loopPromise) this.loopPromise = this.loop();
  }

  async stop(): Promise<void> {
    this.stopping = true;
    this.abortController.abort();
    this.retentionAbort.abort();
    this.wakeAll();
    if (this.loopPromise) {
      try { await this.loopPromise; } catch { /* ignore */ }
      this.loopPromise = null;
    }
    if (this.retentionPromise) {
      try { await this.retentionPromise; } catch { /* ignore */ }
    }
    if (this.diskCleanupPromise) {
      try { await this.diskCleanupPromise; } catch { /* ignore */ }
    }
    for (const key of [...this.runs.keys()]) {
      await this.teardown(key, true);
    }
  }

  private async loop(): Promise<void> {
    await sleep(1000); // 等 http 服务完成绑定
    while (!this.stopping) {
      const t0 = Date.now();
      let rooms: Array<Record<string, unknown>> = [];
      try {
        rooms = (this.roomsGetter() || []).filter((r: Record<string, unknown>) =>
          r.enabled !== false &&
          (r.record === undefined ? this.recordDefault : !!r.record));
      } catch { rooms = []; }
      for (const room of rooms) {
        if (this.stopping) break;
        const rid = String(room.rid || '?');
        try {
          await this.tick(room);
        } catch (e) {
          this.note_(roomKey(room.platform, rid), rid,
            'tick异常 ' + (e instanceof Error ? e.name + ': ' + e.message : String(e)));
        }
        await this.nap(this.staggerS * 1000);
      }
      try {
        await this.hourlyPass(rooms);
      } catch (e) {
        console.log('* 整时合并异常: ' + (e instanceof Error ? e.message : String(e)));
      }
      if (this.stopping) break;
      try {
        this.scheduleRetention();
      } catch (e) {
        console.log('* 保留策略异常: ' + (e instanceof Error ? e.message : String(e)));
      }
      try {
        this.scheduleDiskCleanup();
      } catch (e) {
        console.log('* 磁盘水位清理异常: ' + (e instanceof Error ? e.message : String(e)));
      }
      const elapsed = Date.now() - t0;
      await this.nap(Math.max(500, this.pollIntervalS * 1000 - elapsed));
    }
  }

  // ---------- 单房间状态机 ----------
  private async tick(room: Record<string, unknown>): Promise<void> {
    const rid = String(room.rid || '');
    const platform = String(room.platform || 'douyin');
    const key = roomKey(platform, rid);
    const segDir = path.join(this.root, platform, rid);
    let run = this.runs.get(key);
    if (!run) { run = newRun(); this.runs.set(key, run); }
    run.segDir = segDir;
    const lock = path.join(segDir, '.record.lock');

    // 0) 磁盘不足：停止当前录制并暂停新录制，空间恢复后自动继续
    const disk = this.lowDisk();
    if (disk.low) {
      if (!this.diskLow) {
        if (disk.hard) {
          // 硬停止：剩余空间即将耗尽，暂停录制但不删任何文件
          console.log('* 磁盘剩余 ' + disk.freeGb.toFixed(2) + 'GB，即将写满：暂停录制（不会自动删除录像）');
        } else {
          console.log('* 磁盘剩余 ' + disk.freeGb.toFixed(1) + 'GB < ' + disk.minGb + 'GB，暂停录制并清理最旧录像');
        }
      }
      this.diskLow = true;
      if (!disk.hard) this.scheduleDiskCleanup();
      if (run.proc) {
        await this.teardown(key, true);
        run.quickFails = 0;
      }
      run.note = disk.hard
        ? '磁盘剩余 ' + disk.freeGb.toFixed(2) + 'GB 即将写满，已暂停录制；清理出空间后会自动继续'
        : '磁盘剩余 ' + disk.freeGb.toFixed(1) + 'GB < ' + disk.minGb + 'GB，暂停录制';
      return;
    }
    if (this.diskLow) {
      this.diskLow = false;
      console.log('* 磁盘空间已恢复，继续录制');
    }

    // 1) 自己正在录 → 维持锁的新鲜度；分片停更（拉流卡死）立即重拉
    if (run.proc && run.proc.exitCode === null && run.proc.signalCode === null) {
      this.touchLock(lock);
      if (this.segStale(segDir, run.startedAt)) {
        run.note = '分片超 30s 未更新（拉流卡死），立即重启 ffmpeg';
        console.log('* ' + tag(platform, rid) + ' ' + run.note);
        await this.teardown(key, true);
        run.quickFails = 0;  // 卡死不算启动失败，马上重拉
      } else {
        return;
      }
    }

    // 2) ffmpeg 已退出（下播/断流/直链过期/磁盘写满）→ 收尾并统计快速失败
    if (run.proc) {
      await this.teardown(key, true);
      const runtime = nowS() - run.startedAt;
      run.quickFails = runtime < QUICK_FAIL_RUNTIME_S ? Math.min(run.quickFails + 1, 6) : 0;
      run.lastFailAt = nowS();
      // 磁盘写满是"录制瞬间退出"最常见的原因，单独给出明确提示
      const free = this.freeBytes();
      if (free !== null && free / (1024 ** 3) < DISK_HARD_STOP_GB) {
        run.note = '磁盘空间不足，ffmpeg 无法写入（剩余 '
          + (free / (1024 ** 3)).toFixed(2) + 'GB）；清理出空间后会自动继续录制';
        console.log('* ' + tag(platform, rid) + ' ' + run.note);
      } else {
        run.note = '上一轮录制结束（持续 ' + Math.round(runtime) + 's）';
      }
    }

    // 3) 他人的新锁 → 让路，防双录
    if (this.foreignLock(lock)) {
      run.note = '其他录制进程持锁，本进程让路';
      return;
    }

    // 4) 探测（probe_fn 会把结果写回主服务共享缓存）
    let info: Record<string, unknown>;
    try {
      info = await withTimeout(this.probeFn(room), this.probeTimeoutS * 1000);
    } catch (e) {
      run.note = '探测失败 ' + (e instanceof Error ? e.name + ': ' + e.message : String(e));
      return;
    }
    const status = String(info.status || '').toUpperCase();
    const flv = String(info._best_flv || '');
    const hls = String(info._best_hls || '');
    // 连续启动失败 3 次以上 → 切备用线路（FLV↔HLS）
    const url = run.quickFails >= 3 ? (hls || flv) : (flv || hls);
    if ((status !== 'LIVE' && status !== 'RECORDING') || !url) {
      run.note = status === 'OFFLINE' ? '' : '未开播（' + (status || 'UNKNOWN') + '）';
      return;
    }

    // 5) 连续快速失败 → 指数退避
    if (run.quickFails > 0) {
      const backoff = Math.min(5 * Math.pow(3, run.quickFails - 1), 300);
      if (nowS() - run.lastFailAt < backoff) {
        run.note = '连续启动失败 ' + run.quickFails + ' 次，退避 ' + Math.round(backoff) + 's';
        return;
      }
    }

    // 6) 直播中 → 拉起录制
    await this.startRec(room, segDir, url, lock);
  }

  // ---------- 拉起 / 收尾 ----------
  private async startRec(room: Record<string, unknown>, segDir: string, url: string, lock: string): Promise<void> {
    const rid = String(room.rid || '');
    const key = roomKey(room.platform, rid);
    try {
      fs.mkdirSync(segDir, { recursive: true });
      const target = segmentTemplate(segDir, 'mp4');
      const argv = buildRecordCommand(url, target, {
        durationS: null,            // 不限时，录到下播/断流为止
        container: 'mp4',
        segmentSeconds: this.segmentSeconds,
        reconnect: true,
        connectTimeoutS: 15,
      });
      const logPath = path.join(segDir, '.record.log');
      try {
        const st = fs.statSync(logPath);
        if (st.size > LOG_ROTATE_BYTES) {
          const old = logPath + '.1';
          try { fs.rmSync(old, { force: true }); } catch { /* ignore */ }
          try { fs.renameSync(logPath, old); } catch { /* ignore */ }
        }
      } catch { /* 日志尚不存在 */ }
      const log = new BoundedLogWriter(logPath, LOG_ROTATE_BYTES);
      try {
        log.write(Buffer.from('==== ' + localIso() + ' start ' + this.segmentSeconds + 's-seg ====\n'));
      } catch { /* ignore */ }
      let proc: ChildProcess;
      try {
        proc = spawn(argv[0], argv.slice(1), { stdio: ['pipe', 'ignore', 'pipe'], windowsHide: true });
      } catch (e) {
        void log.close();
        this.note_(key, rid, 'ffmpeg 启动失败 ' + (e instanceof Error ? e.name + ': ' + e.message : String(e)));
        return;
      }
      proc.on('error', () => { /* exitCode 会在 close 里体现，避免未处理异常 */ });
      const run = this.runs.get(key) || (this.runs.set(key, newRun()), this.runs.get(key)!);
      proc.stderr?.on('data', (chunk: Buffer) => {
        if (!log.write(chunk)) {
          proc.stderr?.pause();
          log.onceDrain(() => proc.stderr?.resume());
        }
      });
      run.proc = proc;
      run.log = log;
      run.startedAt = nowS();
      run.since = localIso();
      run.note = '录制中（' + this.segmentSeconds + 's 分段）';
      this.writeLock(lock);
      console.log('* ' + tag(String(room.platform || 'douyin'), rid)
        + ' 开始录制 → ' + segDir + '（' + this.segmentSeconds + 's 分段）');
    } catch (e) {
      this.note_(key, rid, 'ffmpeg 启动失败 ' + (e instanceof Error ? e.name + ': ' + e.message : String(e)));
    }
  }

  private async teardown(key: string, removeLock: boolean): Promise<void> {
    const run = this.runs.get(key);
    if (!run) return;
    const proc = run.proc;
    if (proc && proc.exitCode === null && proc.signalCode === null) {
      try {
        if (proc.stdin) {
          proc.stdin.write('q');   // 优雅收尾：写完最后一片 moov
          proc.stdin.end();
        }
        await withTimeout(
          new Promise<void>(resolve => proc.once('close', () => resolve())), 6000);
      } catch {
        try { proc.kill('SIGKILL'); } catch { /* ignore */ }
        try { await new Promise<void>(resolve => proc.once('close', () => resolve())); } catch { /* ignore */ }
      }
    }
    run.proc = null;
    if (run.log !== null) {
      const log = run.log;
      run.log = null;
      await log.close();
    }
    if (removeLock && run.segDir) {
      try {
        const lock = path.join(run.segDir, '.record.lock');
        if (fs.existsSync(lock)) fs.unlinkSync(lock);
      } catch { /* ignore */ }
    }
  }

  // ---------- 整时合并 ----------
  private async hourlyPass(rooms: Array<Record<string, unknown>>): Promise<void> {
    if (this.abortController.signal.aborted) return;
    const mono = Date.now();
    if (mono - this.hourlyLast < 45_000) return;
    this.hourlyLast = mono;
    const seen = new Set<string>();
    for (const room of rooms) {
      if (this.abortController.signal.aborted) return;
      const rid = String(room.rid || '');
      const platform = String(room.platform || 'douyin');
      const key = roomKey(platform, rid);
      // 去重键必须含平台：同号跨平台是两条独立的录制，不能互相吞掉
      if (!rid || seen.has(key)) continue;
      seen.add(key);
      const ridDir = path.join(this.root, platform, rid);
      const roomTag = tag(platform, rid);
      try {
        const bucketS = Math.max(60, Math.round(this.mergeSecondsFn()));
        const msg = await consolidateRoom(ridDir, bucketS, this.abortController.signal);
        if (msg) console.log('* ' + roomTag + ' 整时合并: ' + msg);
        try {
          const msg2 = await stitchPartials(ridDir, bucketS, this.abortController.signal);
          if (msg2) console.log('* ' + roomTag + ' 碎块拼合: ' + msg2);
        } catch (e) {
          console.log('* ' + roomTag + ' 碎块拼合异常 ' + (e instanceof Error ? e.message : String(e)));
        }
      } catch (e) {
        console.log('* ' + roomTag + ' 整时合并异常 ' + (e instanceof Error ? e.message : String(e)));
      }
    }
  }

  // ---------- 保留策略 / 磁盘水位 ----------
  private scheduleRetention(): void {
    const days = Math.min(3650, Math.max(0, Math.floor(Number(this.retentionDaysFn()) || 0)));
    if (!days) { this.retentionLast = 0; return; }
    if (this.retentionPromise || this.diskCleanupPromise) return;
    const now = Date.now();
    if (now - this.retentionLast < RETENTION_INTERVAL_MS) return;
    this.retentionLast = now;
    const signal = this.retentionAbort.signal;
    // 后台执行，不阻塞录制轮询；stop() 会中止它
    this.retentionPromise = cleanupRecordings(this.root, days, now, signal)
      .then(r => {
        if (r.removed) {
          console.log('* 保留策略：清理 ' + r.removed + ' 个文件，释放 '
            + (r.freed_bytes / 1048576).toFixed(1) + ' MB（保留 ' + days + ' 天）');
          this.diskCache = { t: 0, free: null };
        }
      })
      .catch(e => {
        if (!signal.aborted) console.log('* 保留策略异常: ' + (e instanceof Error ? e.message : String(e)));
      })
      .finally(() => { this.retentionPromise = null; });
  }

  private minFreeGbValue(): number {
    try {
      const value = Number(this.minFreeGbFn());
      if (Number.isFinite(value) && value > 0) return value;
    } catch { /* ignore */ }
    return 0;
  }

  // 磁盘低于阈值时，后台删除最旧的 hourly/parts（不碰当前录制分段），清到阈值上方 10%
  private scheduleDiskCleanup(): void {
    if (this.diskCleanupPromise || this.retentionPromise) return;
    const minGb = this.minFreeGbValue();
    if (!minGb) return;
    const free = this.freeBytes();
    if (free === null) return;
    const target = Math.round(minGb * (1024 ** 3) * DISK_CLEANUP_HEADROOM);
    const need = target - free;
    if (need <= 0) return;
    const now = Date.now();
    if (now - this.diskCleanupLast < DISK_CLEANUP_INTERVAL_MS) return;
    this.diskCleanupLast = now;
    const signal = this.retentionAbort.signal;
    this.diskCleanupPromise = cleanupOldestRecordings(this.root, need, signal)
      .then(r => {
        if (r.removed) {
          console.log('* 磁盘水位：删除 ' + r.removed + ' 个最旧录像文件，释放 '
            + (r.freed_bytes / 1048576).toFixed(1) + ' MB');
          this.diskCache = { t: 0, free: null };
        }
      })
      .catch(e => {
        if (!signal.aborted) console.log('* 磁盘水位清理异常: ' + (e instanceof Error ? e.message : String(e)));
      })
      .finally(() => { this.diskCleanupPromise = null; });
  }

  private freeBytes(): number | null {
    const now = Date.now();
    if (now - this.diskCache.t < DISK_CHECK_INTERVAL_MS) return this.diskCache.free;
    const free = freeBytesForPath(this.root);
    this.diskCache = { t: now, free };
    return free;
  }

  private lowDisk(): { low: boolean; freeGb: number; minGb: number; hard: boolean } {
    const free = this.freeBytes();
    if (free === null) return { low: false, freeGb: 0, minGb: 0, hard: false };
    const freeGb = free / (1024 ** 3);
    // 用户设定的水位（min_free_gb）：低于它时暂停并清理最旧录像
    const minGb = this.minFreeGbValue();
    if (minGb && freeGb < minGb) return { low: true, freeGb, minGb, hard: false };
    // 硬保护：没设水位时也不能写满磁盘。剩余不足 200MB 同样暂停录制，
    // 但不删任何东西（用户可能希望自己处理），空间恢复后自动继续。
    if (freeGb < DISK_HARD_STOP_GB) return { low: true, freeGb, minGb, hard: true };
    return { low: false, freeGb, minGb, hard: false };
  }

  // ---------- 锁工具 ----------
  private foreignLock(lock: string): boolean {
    try {
      if (!fs.existsSync(lock)) return false;
      if (nowS() - fs.statSync(lock).mtimeMs / 1000 > FOREIGN_LOCK_FRESH_S) return false; // 陈旧锁接管
      const content = fs.readFileSync(lock, 'utf8').trim();
      const pid = content ? content.split('\n')[0].trim() : '';
      if (!pid || pid === String(process.pid)) return false;
      return pidAlive(pid);   // 活锁让路；残留锁立即接管
    } catch {
      return false;
    }
  }

  private writeLock(lock: string): void {
    try {
      fs.mkdirSync(path.dirname(lock), { recursive: true });
      fs.writeFileSync(lock, String(process.pid) + '\n' + localIso() + '\n', 'utf8');
    } catch { /* ignore */ }
  }

  private touchLock(lock: string): void {
    try {
      if (fs.existsSync(lock)) {
        const now = new Date();
        fs.utimesSync(lock, now, now);
      } else {
        this.writeLock(lock);
      }
    } catch { /* ignore */ }
  }

  // ---------- 小工具 ----------
  private segStale(segDir: string, startedAt: number): boolean {
    // 刚拉起 ffmpeg 时首片可能还没落盘（慢连接/慢首帧），留出启动宽限期
    const graceS = Math.max(45, this.segmentSeconds * 4);
    if (startedAt > 0 && nowS() - startedAt < graceS) return false;
    let newestMtime = 0;
    let newestStart = 0;
    try {
      for (const f of fs.readdirSync(segDir)) {
        if (!f.endsWith('.mp4')) continue;
        const full = path.join(segDir, f);
        const mtime = fs.statSync(full).mtimeMs;
        if (mtime > newestMtime) newestMtime = mtime;
        const m = /^(\d{8})-(\d{6})\.mp4$/.exec(f);
        if (!m) continue;
        const start = new Date(
          Number(m[1].slice(0, 4)), Number(m[1].slice(4, 6)) - 1, Number(m[1].slice(6, 8)),
          Number(m[2].slice(0, 2)), Number(m[2].slice(2, 4)), Number(m[2].slice(4, 6))).getTime();
        if (!Number.isNaN(start) && start > newestStart) newestStart = start;
      }
    } catch {
      return false;
    }
    if (!newestMtime) return true;
    if (newestMtime / 1000 < nowS() - 30) return true;
    // ffmpeg 可能因源时间戳异常/无关键帧一直往同一文件写，mtime 持续更新但文件名不前进
    const maxSegmentAgeMs = Math.max(90, this.segmentSeconds * 6) * 1000;
    return newestStart > 0 && Date.now() - newestStart > maxSegmentAgeMs;
  }

  private note_(key: string, rid: string, text: string): void {
    let run = this.runs.get(key);
    if (!run) { run = newRun(); this.runs.set(key, run); }
    run.note = text;
    console.log('* ' + tag(key.slice(0, key.indexOf('/')), rid) + ' ' + text);
  }
}
