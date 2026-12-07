"""内置低延迟录制监督器。

旧流程（外部跑旧核心）端到端延迟普遍 1~3 分钟：
  30s 轮询发现开播（失败退避至 300s）→ 60s 分段落盘 → 手动找最新段播放

本模块把「发现 → 拉流 → 落盘 → 可播」压到 ~15-25s：
  1. 每 poll_interval_s（默认 12s，整轮限时）轮询房间，直播即拉起 ffmpeg
     （FLV 直链直录，-c copy 零转码，复用旧核心 build_record_command）
  2. segment_seconds（默认 10s）快速分段：ffmpeg 收到下一片首帧才 finalize
     上一片，片越短"最新可播分段"离直播越近
  3. 探测结果写回主服务的共享缓存，/api/rooms 零额外请求即拿到新鲜状态；
     前端 5s 轮询时间流 + 自动跟随最新分段完成最后一段延迟

与旧核心/其他录制进程共存：写 .record.lock（内容=本进程 PID，录制期间每轮
touch 维持新鲜）；发现他人的新锁（mtime < 75s 且 PID 非本进程）则让路，防双录。
"""

from __future__ import annotations

import asyncio
import os
import sys
import time
from datetime import datetime
from pathlib import Path

_OLD_CORE = Path(os.environ.get("LIVE_MONITOR_CORE", r"F:\project\modality-live-monitor-core"))
if str(_OLD_CORE / "src") not in sys.path:
    sys.path.insert(0, str(_OLD_CORE / "src"))

try:
    from live_monitor.media.ffmpeg import build_record_command, segment_template

    _FFMPEG_MOD = True
except Exception:
    _FFMPEG_MOD = False

try:
    from hourly import consolidate_room, stitch_partials
except Exception:
    consolidate_room = None
    stitch_partials = None
FOREIGN_LOCK_FRESH_S = 75   # 别人的锁比这新 → 让路；更旧 → 视为陈旧锁接管
QUICK_FAIL_RUNTIME_S = 30   # ffmpeg 启动后活不过该秒数记一次"快速失败"


def _new_run() -> dict:
    return {
        "proc": None, "log_fh": None, "seg_dir": None,
        "started_at": 0.0, "since": None,
        "quick_fails": 0, "last_fail_at": 0.0, "note": "",
    }


class Supervisor:
    """按房间轮询 → 直播即录制 → 断流/下播收尾；无外部依赖，可随服务启停。"""

    def __init__(
        self,
        *,
        rooms_getter,
        probe_fn,
        recordings_root,
        poll_interval_s: float = 12.0,
        segment_seconds: int = 10,
        stagger_s: float = 0.4,
        probe_timeout_s: float = 15.0,
        record_default: bool = True,
    ) -> None:
        self.rooms_getter = rooms_getter
        self.probe_fn = probe_fn
        self.root = Path(recordings_root)
        self.poll_interval_s = max(3.0, float(poll_interval_s))
        self.segment_seconds = max(2, int(segment_seconds))
        self.stagger_s = float(stagger_s)
        self.probe_timeout_s = float(probe_timeout_s)
        self.record_default = bool(record_default)
        self.runs: dict[str, dict] = {}
        self._task: asyncio.Task | None = None
        self._stopping = False
        self._hourly_last = 0.0

    # ---------- 状态查询（供 /api/rooms、/api/health 合并） ----------
    def is_recording(self, rid) -> bool:
        r = self.runs.get(str(rid))
        return bool(r and r["proc"] is not None and r["proc"].returncode is None)

    def note(self, rid) -> str:
        return (self.runs.get(str(rid)) or {}).get("note", "")

    async def stop_room(self, rid) -> None:
        """手动停掉某房间的录制（从监控列表移除时调用）。"""
        await self._teardown(str(rid), remove_lock=True)

    def status_map(self) -> dict:
        out = {}
        for rid, r in self.runs.items():
            out[rid] = {
                "recording": self.is_recording(rid),
                "note": r["note"],
                "since": r["since"],
                "quick_fails": r["quick_fails"],
            }
        return out

    # ---------- 生命周期 ----------
    def start(self) -> None:
        if self._task is None:
            self._task = asyncio.create_task(self._run())

    async def stop(self) -> None:
        self._stopping = True
        if self._task is not None:
            self._task.cancel()
            try:
                await self._task
            except BaseException:  # CancelledError 属 BaseException，必须一并吞掉
                pass
            self._task = None
        for rid in list(self.runs):
            await self._teardown(rid, remove_lock=True)

    async def _run(self) -> None:
        await asyncio.sleep(1.0)  # 等 uvicorn 完成绑定
        while not self._stopping:
            t0 = time.monotonic()
            try:
                rooms = [
                    r for r in (self.rooms_getter() or [])
                    if r.get("enabled", True) and r.get("record", self.record_default)
                ]
                for room in rooms:
                    if self._stopping:
                        break
                    try:
                        await self._tick(room)
                    except Exception as exc:
                        self._note(str(room.get("rid", "?")), f"tick异常 {exc.__class__.__name__}: {exc}")
                    await asyncio.sleep(self.stagger_s)
            except asyncio.CancelledError:
                raise
            except Exception as exc:
                print(f"* 录制监督循环异常: {exc.__class__.__name__}: {exc}")
            try:
                await self._hourly_pass(rooms)
            except Exception as exc:
                print(f"* 整时合并异常: {exc.__class__.__name__}: {exc}")
            elapsed = time.monotonic() - t0
            await asyncio.sleep(max(0.5, self.poll_interval_s - elapsed))

    # ---------- 单房间状态机 ----------
    async def _tick(self, room: dict) -> None:
        rid = str(room.get("rid", ""))
        platform = room.get("platform", "douyin")
        seg_dir = self.root / platform / rid
        run = self.runs.setdefault(rid, _new_run())
        run["seg_dir"] = seg_dir
        lock = seg_dir / ".record.lock"

        # 1) 自己正在录 → 维持锁的新鲜度；分片停更（拉流卡死）立即重拉
        if run["proc"] is not None and run["proc"].returncode is None:
            self._touch_lock(lock)
            if self._seg_stale(seg_dir):
                run["note"] = "分片超 30s 未更新（拉流卡死），立即重启 ffmpeg"
                print(f"* [{rid}] {run['note']}")
                await self._teardown(rid, remove_lock=True)
                run["quick_fails"] = 0   # 卡死不算启动失败，马上重拉
            else:
                return

        # 2) ffmpeg 已退出（下播/断流/直链过期）→ 收尾并统计快速失败
        if run["proc"] is not None:
            await self._teardown(rid, remove_lock=True)
            runtime = time.time() - run["started_at"]
            if runtime < QUICK_FAIL_RUNTIME_S:
                run["quick_fails"] = min(run["quick_fails"] + 1, 6)
            else:
                run["quick_fails"] = 0
            run["last_fail_at"] = time.time()
            run["note"] = f"上一轮录制结束（持续 {runtime:.0f}s）"

        # 3) 他人的新锁 → 让路，防双录
        if self._foreign_lock(lock):
            run["note"] = "其他录制进程持锁，本进程让路"
            return

        # 4) 探测（probe_fn 会把结果写回主服务共享缓存）
        try:
            info = await asyncio.wait_for(self.probe_fn(room), self.probe_timeout_s)
        except Exception as exc:
            run["note"] = f"探测失败 {exc.__class__.__name__}: {exc}"
            return
        status = str(info.get("status", "")).upper()
        flv, hls = info.get("_best_flv") or "", info.get("_best_hls") or ""
        # 连续启动失败 3 次以上 → 切备用线路（FLV↔HLS）
        url = (hls or flv) if run["quick_fails"] >= 3 else (flv or hls)
        if status not in ("LIVE", "RECORDING") or not url:
            run["note"] = "" if status == "OFFLINE" else f"未开播（{status or 'UNKNOWN'}）"
            return

        # 5) 连续快速失败 → 指数退避
        if run["quick_fails"] > 0:
            backoff = min(5 * (3 ** (run["quick_fails"] - 1)), 300)
            if time.time() - run["last_fail_at"] < backoff:
                run["note"] = f"连续启动失败 {run['quick_fails']} 次，退避 {backoff}s"
                return

        # 6) 直播中 → 拉起录制
        await self._start(room, seg_dir, url, lock)

    # ---------- 拉起 / 收尾 ----------
    async def _start(self, room: dict, seg_dir: Path, url: str, lock: Path) -> None:
        rid = str(room.get("rid", ""))
        if not _FFMPEG_MOD:
            self._note(rid, "旧核心 ffmpeg 命令模块不可用，无法录制")
            return
        try:
            seg_dir.mkdir(parents=True, exist_ok=True)
            # 分片模板：文件名 = 片段真实开始时间（%Y%m%d-%H%M%S），时间即可排序键
            target = segment_template(seg_dir / "seg.mp4")
            argv = build_record_command(
                url, target,
                duration_s=None,                    # 不限时，录到下播/断流为止
                container="mp4",
                segment_seconds=self.segment_seconds,
                reconnect=True,
                connect_timeout_s=15,
            )
            log_fh = open(seg_dir / ".record.log", "ab", buffering=0)
            log_fh.write(
                f"==== {datetime.now().isoformat(timespec='seconds')} start {self.segment_seconds}s-seg ====".encode("utf-8") + b"\n"
            )
            proc = await asyncio.create_subprocess_exec(
                *argv,
                stdout=asyncio.subprocess.DEVNULL,
                stderr=log_fh,                      # ffmpeg 诊断落到 .record.log
                stdin=asyncio.subprocess.PIPE,      # 停止时发 q 优雅收尾（写完最后一片 moov）
            )
        except Exception as exc:
            self._note(rid, f"ffmpeg 启动失败 {exc.__class__.__name__}: {exc}")
            return

        run = self.runs[rid]
        run.update(
            proc=proc, log_fh=log_fh, started_at=time.time(),
            since=datetime.now().isoformat(timespec="seconds"),
            note=f"录制中（{self.segment_seconds}s 分段）",
        )
        self._write_lock(lock)
        print(f"* [{rid}] 开始录制 → {seg_dir}（{self.segment_seconds}s 分段）")

    async def _teardown(self, rid: str, remove_lock: bool = True) -> None:
        run = self.runs.get(rid) or {}
        proc = run.get("proc")
        if proc is not None:
            if proc.returncode is None:
                try:
                    if proc.stdin is not None:
                        proc.stdin.write(b"q")
                        await proc.stdin.drain()
                    await asyncio.wait_for(proc.wait(), 6.0)
                except Exception:
                    try:
                        proc.kill()
                    except ProcessLookupError:
                        pass
                    try:
                        await proc.wait()
                    except Exception:
                        pass
            run["proc"] = None
        fh = run.get("log_fh")
        if fh is not None:
            try:
                fh.close()
            except Exception:
                pass
            run["log_fh"] = None
        if remove_lock:
            seg_dir = run.get("seg_dir")
            if seg_dir is not None:
                try:
                    lock = seg_dir / ".record.lock"
                    if lock.is_file():
                        lock.unlink()
                except OSError:
                    pass

    # ---------- 整时合并 ----------
    async def _hourly_pass(self, rooms: list[dict]) -> None:
        """把已完成小时的 10s 分段合并成 1小时/个 的 mp4（hourly/），供最终存档。"""
        if consolidate_room is None or time.monotonic() - self._hourly_last < 45:  # stitch_partials 随合并一起跑
            return
        self._hourly_last = time.monotonic()
        seen: set[str] = set()
        for room in rooms:
            rid = str(room.get("rid", ""))
            if not rid or rid in seen:
                continue
            seen.add(rid)
            rid_dir = self.root / room.get("platform", "douyin") / rid
            try:
                msg = await consolidate_room(rid_dir)
                if msg:
                    print(f"* [{rid}] 整时合并: {msg}")
                try:  # 小时碎块拼合：同一时段 <55min 的文件拼成一个
                    msg2 = await stitch_partials(rid_dir)
                    if msg2:
                        print(f"* [{rid}] 碎块拼合: {msg2}")
                except Exception as exc:
                    print(f"* [{rid}] 碎块拼合异常 {exc.__class__.__name__}: {exc}")
            except Exception as exc:
                print(f"* [{rid}] 整时合并异常 {exc.__class__.__name__}: {exc}")

    # ---------- 锁工具 ----------
    def _foreign_lock(self, lock: Path) -> bool:
        """他人的新锁=True（让路）；无锁/陈旧锁/自己的锁=False。"""
        try:
            if not lock.is_file():
                return False
            if time.time() - lock.stat().st_mtime > FOREIGN_LOCK_FRESH_S:
                return False  # 陈旧锁（上次进程没清理），接管
            content = lock.read_text(encoding="utf-8", errors="ignore").strip()
            pid = content.splitlines()[0].strip() if content else ""
            if not pid or pid == str(os.getpid()):
                return False
            return self._pid_alive(pid)   # 活锁让路；残留锁立即接管
        except OSError:
            return False

    @staticmethod
    def _pid_alive(pid_s: str) -> bool:
        """检查持锁 PID 是否存活（Windows 用 OpenProcess；os.kill(pid,0) 在 Win 会抛 SystemError）。"""
        try:
            pid = int(pid_s)
        except ValueError:
            return False
        if os.name == "nt":
            try:
                import ctypes
                k32 = ctypes.windll.kernel32
                h = k32.OpenProcess(0x1000, False, pid)  # PROCESS_QUERY_LIMITED_INFORMATION
                if not h:
                    return False
                try:
                    code = ctypes.c_ulong()
                    k32.GetExitCodeProcess(h, ctypes.byref(code))
                    return code.value == 259   # STILL_ACTIVE；已终止进程对象仍可 OpenProcess
                finally:
                    k32.CloseHandle(h)
            except Exception:
                return True   # 无法检查时保守处理：按活锁让路
        try:
            os.kill(pid, 0)
            return True
        except ProcessLookupError:
            return False
        except OSError:
            return True

    def _write_lock(self, lock: Path) -> None:
        try:
            lock.parent.mkdir(parents=True, exist_ok=True)
            lock.write_text(f"{os.getpid()}\n{datetime.now().isoformat(timespec='seconds')}\n", encoding="utf-8")
        except OSError:
            pass

    def _touch_lock(self, lock: Path) -> None:
        try:
            if lock.is_file():
                os.utime(lock, None)
            else:
                self._write_lock(lock)
        except OSError:
            pass

    # ---------- 小工具 ----------
    def _seg_stale(self, seg_dir: Path) -> bool:
        """进程活着但最新分片超过 30s 未更新 → 拉流已卡死。"""
        newest = 0.0
        try:
            for f in seg_dir.glob("*.mp4"):
                m = f.stat().st_mtime
                if m > newest:
                    newest = m
        except OSError:
            return False
        return newest < time.time() - 30.0

    def _note(self, rid: str, text: str) -> None:
        run = self.runs.setdefault(rid, _new_run())
        run["note"] = text
        print(f"* [{rid}] {text}")
