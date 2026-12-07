"""整时合并器：把每个「已完成小时」的快速分段合并成 1小时/个 的 mp4。

录制管线内部仍是 10s 快速分段（供低延迟跟随播放）；每当一个自然小时结束，
把该小时的全部分段用 ffmpeg concat（-c copy 零转码）合并为
hourly/YYYYMMDD-HH0000.mp4，并用 ffprobe 记录真实时长（.meta.json），
合并成功后删除源分段 —— 最终磁盘上保留的就是一小时一个录制视频。
"""

from __future__ import annotations

import asyncio
import json
import re
import time
from datetime import datetime
from pathlib import Path

try:
    from live_monitor.media.ffmpeg import find_ffmpeg
except Exception:
    find_ffmpeg = None

_SEG = re.compile(r"^(\d{8})-(\d{6})\.mp4$")
STABLE_AGE_S = 30      # 分段 mtime 早于该秒数才视为已写完
CONCAT_TIMEOUT_S = 1800


def _hour_bucket(name: str):
    m = _SEG.match(name)
    if not m:
        return None
    return m.group(1) + "-" + m.group(2)[:2]


async def _exec(argv, timeout_s):
    proc = await asyncio.create_subprocess_exec(
        *argv, stdout=asyncio.subprocess.DEVNULL, stderr=asyncio.subprocess.PIPE)
    try:
        _, err = await asyncio.wait_for(proc.communicate(), timeout_s)
        return proc.returncode or 0, (err or b"")[-400:]
    except asyncio.TimeoutError:
        proc.kill()
        return -9, b"timeout"


async def consolidate_room(rid_dir: Path) -> str:
    """合并一个房间所有已完成小时的分段；返回动作说明（无动作=空串）。"""
    if not rid_dir.is_dir():
        return ""
    now = time.time()
    cur_bucket = datetime.now().strftime("%Y%m%d-%H")
    buckets = {}
    for f in rid_dir.glob("*.mp4"):
        b = _hour_bucket(f.name)
        if not b or b >= cur_bucket:      # 字符串比较即时间序：只处理已完成小时
            continue
        try:
            if now - f.stat().st_mtime < STABLE_AGE_S:   # 可能还在写
                continue
        except OSError:
            continue
        buckets.setdefault(b, []).append(f)

    out_dir = rid_dir / "hourly"
    out_dir.mkdir(parents=True, exist_ok=True)
    ffmpeg = "ffmpeg"
    try:
        if find_ffmpeg:
            ffmpeg = find_ffmpeg() or ffmpeg
    except Exception:
        pass

    done = []
    for b in sorted(buckets):
        out = out_dir / (b + "0000.mp4")   # 20261019-100000.mp4
        if out.exists():
            continue
        segs = sorted(buckets[b])
        lst = out_dir / (".concat-" + b + ".txt")
        lst.write_text(
            "".join("file '%s'\n" % str(s.resolve()).replace("'", "'\\''") for s in segs),
            encoding="utf-8")
        tmp = out_dir / (out.name + ".part")
        rc, err = await _exec(
            [ffmpeg, "-y", "-f", "concat", "-safe", "0", "-i", str(lst),
             "-c", "copy", "-movflags", "+faststart", "-f", "mp4", str(tmp)],
            CONCAT_TIMEOUT_S)
        if rc != 0 or not tmp.is_file() or tmp.stat().st_size == 0:
            tmp.unlink(missing_ok=True)
            lst.unlink(missing_ok=True)
            print(f"* [{rid_dir.name}] {b} 整时合并失败 rc={rc} err={err!r}")
            continue
        tmp.replace(out)
        first_start_ms = None
        try:  # 首段真实起始时间，供时间流按内容位置摆放
            from datetime import datetime as _dt
            first_start_ms = int(_dt.strptime(segs[0].name[:15], "%Y%m%d-%H%M%S")
                                 .timestamp() * 1000)
        except Exception:
            first_start_ms = None
        duration = None
        try:
            ff_path = Path(ffmpeg)
            probe = ff_path.with_name(ff_path.stem.replace("ffmpeg", "ffprobe") + (ff_path.suffix or ".exe"))
            code, dur_out = await _exec(
                [str(probe), "-v", "error", "-show_entries", "format=duration",
                 "-of", "csv=p=0", str(out)], 60)
            if code == 0 and dur_out.strip():
                duration = float(dur_out.decode().strip().splitlines()[0])
        except Exception:
            duration = None
        if duration:
            (out_dir / (b + "0000.meta.json")).write_text(
                json.dumps({"duration_s": round(duration, 1),
                            "start_ms": first_start_ms}), encoding="utf-8")
        for s in segs:
            s.unlink(missing_ok=True)   # 最终保留 = 一小时一个视频
        lst.unlink(missing_ok=True)
        done.append(b + "：" + str(len(segs)) + "段 → " + out.name)
    return "; ".join(done)


# ---------- 小时碎块拼合：同一录制时段的不足一小时文件 → 合并为一个 ----------

_SESSION_GAP_S = 180      # 相邻文件间隔小于该值视为同一录制时段
_SUB_HOUR_S = 55 * 60     # 不足 55 分钟视为「小时碎块」
_STITCH_MAX_S = 75 * 60   # 拼接结果超过该时长不再拼（保持约一小时一个视频）


async def _meta_of(out_dir: Path, name: str, ffmpeg: str):
    """读取 (start_ms, duration_s)；meta 缺失时用文件名/ffprobe 兜底。"""
    start_ms, dur = None, None
    try:
        meta = json.loads((out_dir / (name[:-4] + ".meta.json")).read_text(encoding="utf-8"))
        start_ms = meta.get("start_ms")
        dur = meta.get("duration_s")
    except Exception:
        pass
    if start_ms is None:
        m = _SEG.match(name)
        if m:
            try:
                start_ms = int(datetime.strptime(m.group(1) + m.group(2), "%Y%m%d%H%M%S").timestamp() * 1000)
            except Exception:
                pass
    if dur is None:
        try:
            ff_path = Path(ffmpeg)
            probe = ff_path.with_name(ff_path.stem.replace("ffmpeg", "ffprobe") + (ff_path.suffix or ".exe"))
            code, out = await _exec([str(probe), "-v", "error", "-show_entries", "format=duration",
                                     "-of", "csv=p=0", str(out_dir / name)], 60)
            if code == 0 and out.strip():
                dur = float(out.decode().strip().splitlines()[0])
        except Exception:
            dur = None
    return start_ms, dur


async def stitch_partials(rid_dir: Path) -> str:
    """hourly/ 里相邻且同属一个录制时段的小时碎块（都 <55min）拼接为一个文件。

    完整的一小时视频永远不动 —— 文件夹里最终每个时段只有一个文件。
    """
    out_dir = rid_dir / "hourly"
    if not out_dir.is_dir():
        return ""
    ffmpeg = "ffmpeg"
    try:
        if find_ffmpeg:
            ffmpeg = find_ffmpeg() or ffmpeg
    except Exception:
        pass
    infos = []
    for f in sorted(out_dir.glob("*.mp4")):
        start_ms, dur = await _meta_of(out_dir, f.name, ffmpeg)
        if start_ms is None or not dur:
            continue   # 信息不全的文件跳过（不参与拼合，也不阻断其他）
        infos.append([f.name, start_ms, dur])
    changed = []
    i = 0
    while i + 1 < len(infos):
        a, b = infos[i], infos[i + 1]
        a_end_s = (a[1] + a[2] * 1000) / 1000
        gap = b[1] / 1000 - a_end_s
        if (gap <= _SESSION_GAP_S and a[2] < _SUB_HOUR_S and b[2] < _SUB_HOUR_S
                and a[2] + b[2] <= _STITCH_MAX_S):
            lst = out_dir / ".stitch.txt"
            lst.write_text("file '%s'\nfile '%s'\n" % (
                str((out_dir / a[0]).resolve()).replace("'", "'\\''"),
                str((out_dir / b[0]).resolve()).replace("'", "'\\''")), encoding="utf-8")
            tmp = out_dir / (a[0] + ".part")
            rc, err = await _exec(
                [ffmpeg, "-y", "-f", "concat", "-safe", "0", "-i", str(lst),
                 "-c", "copy", "-movflags", "+faststart", "-f", "mp4", str(tmp)],
                CONCAT_TIMEOUT_S)
            lst.unlink(missing_ok=True)
            if rc != 0 or not tmp.is_file() or tmp.stat().st_size == 0:
                tmp.unlink(missing_ok=True)
                print(f"* [stitch] {rid_dir.name} {a[0]}+{b[0]} 失败 rc={rc} err={err!r}")
                i += 1
                continue
            tmp.replace(out_dir / a[0])
            (out_dir / (a[0][:-4] + ".meta.json")).write_text(
                json.dumps({"duration_s": round(a[2] + b[2], 1), "start_ms": a[1]}),
                encoding="utf-8")
            (out_dir / b[0]).unlink(missing_ok=True)
            (out_dir / (b[0][:-4] + ".meta.json")).unlink(missing_ok=True)
            changed.append(a[0] + " ← " + b[0])
            a[2] += b[2]
            infos.pop(i + 1)   # 新 a 可能还能与下一个继续拼
        else:
            i += 1
    return "; ".join(changed)
