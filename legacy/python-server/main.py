"""轻量桥接服务：给 web 前端提供房间与录制时间流数据。

复用旧项目 F:\project\modality-live-monitor-core 的两块能力：
1. 平台探测：platforms.douyin.adapter.DouyinAdapter（爬取直播间状态/标题/主播/人气）
2. 录制产物：data/recordings/{platform}/{rid}/YYYYMMDD-HHMMSS.mp4（时间流分段）

接口（响应包裹沿用旧项目契约 {code,message,data,timestamp}）：
  GET /api/health                      健康检查
  GET /api/rooms                       房间列表（探测结果带 30s 缓存）
  GET /api/rooms/{rid}/timeline        录制时间流（?date=YYYY-MM-DD，缺省取最近有录制的日期）
  GET /api/recordings/{rid}/{file}     回放 mp4 文件
  /                                    托管 web/dist（已构建时），前端与接口同源免 CORS

启动（推荐用旧项目 venv，里面已装好 fastapi/uvicorn/httpx）：
  F:\project\modality-live-monitor-core\.venv\Scripts\python.exe server\main.py
"""

from __future__ import annotations

import asyncio
import json
import os
import re
import sys
import time
from datetime import datetime
from pathlib import Path

from fastapi import FastAPI, HTTPException, Request, Response
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, JSONResponse
from fastapi.staticfiles import StaticFiles

# PyInstaller 打包（frozen）：配置/数据放 exe 旁边，只读资源（web/dist、ffmpeg）在 _MEIPASS
FROZEN = getattr(sys, "frozen", False)
APP_DIR = Path(sys.executable).resolve().parent if FROZEN else Path(__file__).resolve().parent.parent
RES_DIR = Path(getattr(sys, "_MEIPASS", APP_DIR))
BASE_DIR = APP_DIR
OLD_CORE = (RES_DIR / "live-monitor-core") if FROZEN else Path(
    os.environ.get("LIVE_MONITOR_CORE", r"F:\project\modality-live-monitor-core"))
# 注意 Path("") 的真值是 True（等价 "."），必须先判空字符串
_env_root = os.environ.get("RECORDINGS_ROOT", "").strip()
RECORDINGS_ROOT = Path(_env_root) if _env_root else (
    APP_DIR / "recordings" if FROZEN else (OLD_CORE / "data" / "recordings"))
ROOMS_FILE = APP_DIR / ("rooms.json" if FROZEN else Path("server") / "rooms.json")
WEB_DIST = RES_DIR / "web" / "dist"
if FROZEN:  # 打包内置的 ffmpeg/ffprobe 就在资源目录，加入 PATH 供 find_ffmpeg 发现
    os.environ["PATH"] = str(RES_DIR) + os.pathsep + os.environ.get("PATH", "")

PROBE_CACHE_TTL_S = 30
PROBE_TIMEOUT_S = 15
SEGMENT_GAP_SPLIT_S = 180   # 分段间隔超过 3 分钟视为两段录制时段

# ---------- 复用旧项目的抖音适配器（可选：导入失败则只展示配置的房间） ----------
ADAPTER = None
ADAPTER_NOTE = ""
if not FROZEN:
    sys.path.insert(0, str(OLD_CORE / "src"))
try:
    from live_monitor.platforms.douyin.adapter import DouyinAdapter  # type: ignore

    ADAPTER = DouyinAdapter()
except Exception as exc:  # 旧项目缺失/依赖未装时降级
    ADAPTER_NOTE = f"爬取模块不可用（{exc.__class__.__name__}），房间状态显示为未知"

try:
    from live_monitor.media.ffmpeg import find_ffmpeg  # type: ignore
except Exception:
    find_ffmpeg = None


# ---------- 内置低延迟录制器 ----------
RECORDER = None
try:
    from recorder import Supervisor  # server/recorder.py（脚本目录已在 sys.path）
except Exception as _rec_exc:
    print(f"* 录制器模块不可用：{_rec_exc.__class__.__name__}: {_rec_exc}")


# ---------- 配置 ----------
def load_config() -> dict:
    if ROOMS_FILE.is_file():
        return json.loads(ROOMS_FILE.read_text(encoding="utf-8"))
    example = ROOMS_FILE.with_name("rooms.example.json")
    cfg = json.loads(example.read_text(encoding="utf-8")) if example.is_file() else {"rooms": []}
    ROOMS_FILE.write_text(json.dumps(cfg, ensure_ascii=False, indent=2), encoding="utf-8")
    return cfg


CONFIG = load_config()

# 录制根目录优先级：环境变量 > rooms.json 的 recordings_root > 旧项目默认目录
if not _env_root and CONFIG.get("recordings_root"):
    RECORDINGS_ROOT = Path(CONFIG["recordings_root"])
    print(f"* 录制目录（来自 rooms.json）: {RECORDINGS_ROOT}")


# ---------- 探测缓存 ----------
_probe_cache: dict[str, tuple[float, dict]] = {}
_probe_lock = asyncio.Lock()


async def _probe_fresh(room: dict) -> dict:
    """不带缓存探测一个房间（录制监督器与 API 共用，经 _probe_lock 串行化）。

    返回 dict 含下划线开头的内部字段（直链地址），API 返回前用 _public 剔除。
    """
    rid, platform = str(room.get("rid", "")), room.get("platform", "douyin")
    async with _probe_lock:
        base = {
            "rid": rid, "platform": platform,
            "alias": room.get("alias", ""),
            "title": "", "anchor_name": "",
            "status": "UNKNOWN", "viewer_count": 0, "like_count": 0,
            "last_live_at": None, "recording": False, "note": "",
        }
        if ADAPTER is None:
            base["note"] = ADAPTER_NOTE
            return base
        try:
            snap = await asyncio.wait_for(ADAPTER.probe(rid), PROBE_TIMEOUT_S)
            base.update(
                title=snap.title, anchor_name=snap.anchor_name,
                status=snap.status.value if hasattr(snap.status, "value") else str(snap.status),
                viewer_count=int(snap.viewer_count or 0),
                like_count=int(snap.like_count or 0),
            )
            best = snap.best_variant()
            base["_best_flv"] = (best.flv_url or "") if best else ""
            base["_best_hls"] = (best.hls_url or "") if best else ""
        except Exception as exc:
            base["note"] = f"{exc.__class__.__name__}: {exc}"
        return base


def _public(info: dict) -> dict:
    """剔除下划线开头的内部字段。"""
    return {k: v for k, v in info.items() if not k.startswith("_")}


async def _probe_fresh_shared(room: dict) -> dict:
    """监督器探测入口：结果写回共享缓存，/api/rooms 直接复用、零额外请求。"""
    info = await _probe_fresh(room)
    _probe_cache[str(room.get("rid", ""))] = (time.monotonic(), info)
    return info


async def probe_room(room: dict) -> dict:
    """探测单个房间：适配器（带缓存）+ 录制器状态 + .record.lock 推断录制态。"""
    rid = str(room.get("rid", ""))
    cached = _probe_cache.get(rid)
    if cached and time.monotonic() - cached[0] < PROBE_CACHE_TTL_S:
        base = cached[1]
    else:
        base = await _probe_fresh(room)
        _probe_cache[rid] = (time.monotonic(), base)

    platform = room.get("platform", "douyin")
    out = _public(dict(base))
    lock = RECORDINGS_ROOT / platform / rid / ".record.lock"
    seg_dir = RECORDINGS_ROOT / platform / rid
    sup_recording = bool(RECORDER is not None and RECORDER.is_recording(rid))
    out["recording"] = sup_recording or lock.is_file() or _recent_segment(seg_dir)
    if out["recording"] and out["status"] == "LIVE":
        out["status"] = "RECORDING"
    if RECORDER is not None:
        note = RECORDER.note(rid)
        if note:
            out["note"] = note
    return out


def _recent_segment(seg_dir: Path, within_s: int = 180) -> bool:
    """最近是否有新分段写入（比 .record.lock 更可靠的录制中信号）。"""
    try:
        now = time.time()
        return any(
            f.is_file() and f.suffix == ".mp4" and now - f.stat().st_mtime < within_s
            for f in seg_dir.glob("*.mp4")
        )
    except OSError:
        return False


# ---------- 时间流 ----------
_SEG_RE = re.compile(r"^(\d{8})-(\d{6})\.mp4$")


def _parse_start(name: str) -> tuple[str, int] | None:
    m = _SEG_RE.match(name)
    if not m:
        return None
    date, hm = m.groups()
    try:
        stamp = time.mktime(time.strptime(date + hm, "%Y%m%d%H%M%S"))
    except ValueError:
        return None
    return date, int(stamp * 1000)


def build_timeline(rid: str, date: str | None) -> dict:
    platform = next(
        (r.get("platform", "douyin") for r in CONFIG.get("rooms", []) if str(r.get("rid")) == rid),
        "douyin",
    )
    room_cfg = next((r for r in CONFIG.get("rooms", []) if str(r.get("rid")) == rid), {})
    def empty_timeline(reason=""):
        now_ms = int(time.time() * 1000)
        return {
            "rid": rid, "platform": platform, "alias": room_cfg.get("alias", rid),
            "title": "", "anchor_name": "", "status": "UNKNOWN",
            "available_dates": [], "date": date or time.strftime("%Y%m%d"),
            "session": {"start": now_ms, "end": now_ms, "duration_s": 0},
            "sessions": [], "segments": [], "markers": [],
            "live_url": None, "empty": True, "empty_reason": reason,
        }

    seg_dir = RECORDINGS_ROOT / platform / rid
    if not seg_dir.is_dir():
        return empty_timeline("该房间还没有录制数据")

    # 解析全部分段 -> {date: [(start_ms, relfile, size)]}
    by_date: dict[str, list] = {}

    def _add(f: Path, relname: str) -> None:
        try:
            parsed = _parse_start(f.name)
            if parsed:
                by_date.setdefault(parsed[0], []).append(
                    (parsed[1], relname, f.stat().st_size))
        except OSError:
            pass

    for f in sorted(seg_dir.iterdir()):
        _add(f, f.name)
    # 整时合并文件 hourly/YYYYMMDD-HH0000.mp4（1小时1个视频）
    hourly_dir = seg_dir / "hourly"
    hourly_dur: dict[str, float] = {}
    if hourly_dir.is_dir():
        for f in sorted(hourly_dir.glob("*.mp4")):
            try:
                parsed = _parse_start(f.name)
                if not parsed:
                    continue
                rel = "hourly/" + f.name
                start_ms = parsed[1]
                try:  # meta 记录了首段真实起始时间
                    m = json.loads((hourly_dir / (f.name[:-4] + ".meta.json"))
                                   .read_text(encoding="utf-8"))
                    if m.get("start_ms"):
                        start_ms = int(m["start_ms"])
                except (OSError, ValueError):
                    pass
                by_date.setdefault(parsed[0], []).append((start_ms, rel, f.stat().st_size))
                meta = hourly_dir / (f.name[:-4] + ".meta.json")
                if meta.is_file():
                    hourly_dur[rel] = float(json.loads(
                        meta.read_text(encoding="utf-8")).get("duration_s", 3600)) * 1000
                else:
                    hourly_dur[rel] = 3600_000
            except (OSError, ValueError):
                pass
    # 同一小时已有整时文件 → 该小时的零散分段不再列出（防重复覆盖）
    for d, entries in list(by_date.items()):
        have = {e[1].split("-")[1][:2] for e in entries if e[1].startswith("hourly/")}
        if have:
            by_date[d] = [e for e in entries
                          if e[1].startswith("hourly/") or e[1].split("-")[1][:2] not in have]
    if not by_date:
        return empty_timeline("录制目录里没有可识别的分段")

    chosen = date if date in by_date else max(by_date)
    segs = sorted(by_date[chosen])

    segments, sessions, markers = [], [], []
    sess_start = None
    sess_idx = 0
    prev_end = None

    # 分段真实时长未知（文件名只有起点），用「中位相邻间隔」估算，封顶 15 分钟
    starts = [s[0] for s in segs]
    deltas = sorted(b - a for a, b in zip(starts, starts[1:])) or [60_000]
    est_dur = min(deltas[len(deltas) // 2], 15 * 60_000)

    def close_session(end_ms):
        nonlocal sess_start, sess_idx
        if sess_start is None:
            return
        sess_idx += 1
        sessions.append({
            "id": f"s{sess_idx}",
            "start": sess_start, "end": end_ms,
            "label": f"录制时段 {sess_idx}",
            "color": ["#7b5cf5", "#5bc4a0", "#f09a3e", "#7d90f0", "#ff9eb5"][min(sess_idx - 1, 4)],
        })
        sess_start = None

    for i, (start_ms, fname, size) in enumerate(segs):
        base_dur = hourly_dur.get(fname, est_dur)
        if i + 1 < len(segs):
            end_ms = min(start_ms + base_dur, segs[i + 1][0])
        else:
            end_ms = start_ms + base_dur

        # 与上一分段的间隔过大：视为断流重连，切开录制时段
        if prev_end is not None and start_ms - prev_end > SEGMENT_GAP_SPLIT_S * 1000:
            close_session(prev_end)
            markers.append({"at": start_ms, "type": "gap", "label": "断流重连"})

        if sess_start is None:
            sess_start = start_ms
            markers.append({"at": start_ms, "type": "live_start", "label": "开始录制"})
        prev_end = end_ms
        segments.append({
            "file": fname,
            "url": f"/api/recordings/{rid}/{fname}",
            "start": start_ms, "end": end_ms,
            "duration_s": max(0, round((end_ms - start_ms) / 1000)),
            "size": size,
        })
    close_session(prev_end or (segments[-1]["end"] if segments else 0))

    start_all, end_all = segments[0]["start"], segments[-1]["end"]
    is_live_now = False
    top_segs = sorted(seg_dir.glob("*.mp4"), key=lambda f: f.name)
    if top_segs:  # 最新分段 2 分钟内有写入 → 房间正在直播/录制，给前端直播流地址
        try:
            is_live_now = time.time() - top_segs[-1].stat().st_mtime < 120
        except OSError:
            pass
    return {
        "rid": rid, "platform": platform,
        "alias": room_cfg.get("alias", rid),
        "title": "", "anchor_name": "", "status": "RECORDING",
        "available_dates": sorted(by_date, reverse=True),
        "date": chosen,
        "session": {"start": start_all, "end": end_all,
                    "duration_s": round((end_all - start_all) / 1000)},
        "sessions": sessions,
        "segments": segments,
        "markers": markers,
        "live_url": ("/api/rooms/" + rid + "/live.m3u8") if is_live_now else None,
    }


# ---------- FastAPI ----------
app = FastAPI(title="直播间爬取与录制 - 桥接服务", docs_url=None, redoc_url=None)
app.add_middleware(CORSMiddleware, allow_origins=["*"], allow_methods=["*"], allow_headers=["*"])


def ok(data) -> JSONResponse:
    return JSONResponse({"code": 200, "message": "ok", "data": data, "timestamp": int(time.time() * 1000)})


@app.get("/api/health")
async def health():
    return ok({
        "status": "ok",
        "probe_available": ADAPTER is not None,
        "recordings_root": str(RECORDINGS_ROOT),
        "recorder": {
            "enabled": RECORDER is not None,
            "poll_interval_s": RECORDER.poll_interval_s if RECORDER else None,
            "segment_seconds": RECORDER.segment_seconds if RECORDER else None,
            "rooms": RECORDER.status_map() if RECORDER else {},
        },
    })


@app.on_event("startup")
async def _startup_recorder():
    """随服务拉起内置录制监督器（rooms.json 可配 poll_interval_s / segment_seconds）。"""
    global RECORDER
    if RECORDER is not None or "Supervisor" not in globals():
        return
    RECORDER = Supervisor(
        rooms_getter=lambda: CONFIG.get("rooms", []),
        probe_fn=_probe_fresh_shared,
        recordings_root=RECORDINGS_ROOT,
        poll_interval_s=float(CONFIG.get("poll_interval_s", 12)),
        segment_seconds=int(CONFIG.get("segment_seconds", 10)),
        record_default=bool(CONFIG.get("record_default", True)),
    )
    RECORDER.start()
    print(f"* 内置录制器已启动（轮询 {RECORDER.poll_interval_s:.0f}s / 分段 {RECORDER.segment_seconds}s）")


@app.on_event("shutdown")
async def _shutdown_recorder():
    if RECORDER is not None:
        await RECORDER.stop()
        print("* 内置录制器已停止")


@app.get("/api/rooms")
async def rooms():
    items = await asyncio.gather(*(probe_room(r) for r in CONFIG.get("rooms", [])))
    return ok(list(items))


def _save_config() -> None:
    ROOMS_FILE.write_text(json.dumps(CONFIG, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")


def _bad(msg: str, code: int = 400) -> JSONResponse:
    """业务错误：沿用统一包裹（HTTP 200 + code!=200），前端直接展示 message。"""
    return JSONResponse({"code": code, "message": msg, "data": None,
                         "timestamp": int(time.time() * 1000)})


@app.post("/api/rooms")
async def add_room(request: Request):
    """添加监控房间：先实时校验是真实可访问的抖音直播间，再写入 rooms.json 持久化。"""
    try:
        body = await request.json()
    except Exception:
        body = {}
    body = body or {}
    raw = str(body.get("rid", "")).strip()
    m = re.search(r"(\d{5,})", raw)  # 兼容粘贴 https://live.douyin.com/<rid>
    rid = m.group(1) if m else ""
    if not rid:
        return _bad("请输入抖音直播间房间号，或直接粘贴直播页链接")
    if any(str(r.get("rid")) == rid for r in CONFIG.get("rooms", [])):
        return _bad("房间 " + rid + " 已经在监控列表里了")
    room = {"rid": rid, "platform": "douyin",
            "alias": str(body.get("alias", "")).strip()}
    snap = await probe_room(room)  # 真实探测：只能添加真实存在的直播间
    if snap.get("status") == "UNKNOWN":
        return _bad("无法访问该直播间（" + (snap.get("note") or "房间号无效或未开播") +
                    "），只能添加真实存在的抖音直播间")
    if not room["alias"]:
        room["alias"] = snap.get("anchor_name") or snap.get("title") or rid
    CONFIG.setdefault("rooms", []).append(room)
    _save_config()
    return ok(snap)


@app.delete("/api/rooms/{rid}")
async def remove_room(rid: str):
    """移出监控列表并停止其录制。"""
    before = len(CONFIG.get("rooms", []))
    CONFIG["rooms"] = [r for r in CONFIG.get("rooms", []) if str(r.get("rid")) != rid]
    if len(CONFIG["rooms"]) == before:
        return _bad("该房间不在监控列表中", 404)
    _save_config()
    if RECORDER is not None:
        try:
            await RECORDER.stop_room(rid)
        except Exception:
            pass
    return ok({"rid": rid})


@app.get("/api/discover")
async def discover():
    """爬取到的直播间：录制目录中发现的所有房间 + 配置房间（带实时探测状态）。"""
    found: dict[str, dict] = {}
    for r in CONFIG.get("rooms", []):
        rid = str(r.get("rid"))
        found[rid] = {"rid": rid, "platform": r.get("platform", "douyin"),
                      "alias": r.get("alias", ""), "has_recordings": False,
                      "last_segment_ts": None}
    if RECORDINGS_ROOT.is_dir():
        for plat_dir in RECORDINGS_ROOT.iterdir():
            if not plat_dir.is_dir():
                continue
            for rid_dir in plat_dir.iterdir():
                rid = str(rid_dir.name)
                if not rid_dir.is_dir() or rid.startswith("."):
                    continue
                segs = sorted(rid_dir.glob("*.mp4"))
                if not segs:
                    continue
                item = found.setdefault(rid, {"rid": rid, "platform": plat_dir.name,
                                              "alias": "", "has_recordings": False,
                                              "last_segment_ts": None})
                item["has_recordings"] = True
                item["last_segment_ts"] = int(segs[-1].stat().st_mtime * 1000)

    async def one(info):
        try:
            snap = await probe_room({"rid": info["rid"], "platform": info["platform"]})
            snap = {k: v for k, v in snap.items() if not str(k).startswith("_")}
        except Exception:
            snap = {}
        return {**snap, **{k: v for k, v in info.items() if v not in (None, "")}}

    items = list(await asyncio.gather(*(one(v) for v in found.values())))
    items.sort(key=lambda x: (x.get("status") not in ("RECORDING", "LIVE"),
                              -(x.get("last_segment_ts") or 0)))
    return ok(items)


_SNAP_CACHE: dict[str, tuple[float, Path]] = {}
_SNAP_GEN: dict[str, "asyncio.Task"] = {}
_SNAP_TTL_S = 8


async def _gen_snapshot(seg_dir: Path, seg: Path) -> bool:
    """抽帧到临时文件再原子替换，绝不出现半截 JPEG。"""
    out = seg_dir / ".snap.jpg"
    tmp = seg_dir / ".snap.tmp.jpg"
    ff = "ffmpeg"
    try:
        if find_ffmpeg:
            ff = find_ffmpeg() or ff
    except Exception:
        pass
    try:
        proc = await asyncio.create_subprocess_exec(
            ff, "-y", "-ss", "1", "-i", str(seg), "-frames:v", "1", "-q:v", "5",
            str(tmp), stdout=asyncio.subprocess.DEVNULL, stderr=asyncio.subprocess.DEVNULL)
        try:
            await asyncio.wait_for(proc.wait(), 10)
        except asyncio.TimeoutError:
            proc.kill()
            return False
        if tmp.is_file() and tmp.stat().st_size > 0:
            os.replace(tmp, out)
            return True
        return False
    except Exception:
        try:
            tmp.unlink(missing_ok=True)
        except OSError:
            pass
        return False


@app.get("/api/rooms/{rid}/snapshot")
async def room_snapshot(rid: str):
    """当前直播画面快照（从最新已完成分段抽帧，JPEG；8s 缓存）。"""
    platform = next(
        (r.get("platform", "douyin") for r in CONFIG.get("rooms", []) if str(r.get("rid")) == rid),
        "douyin",
    )
    seg_dir = RECORDINGS_ROOT / platform / rid
    segs = sorted(seg_dir.glob("*.mp4"))
    if not segs:
        raise HTTPException(404, "暂无直播画面")
    now = time.time()
    seg = segs[-1]
    try:  # 优先取已写完的段（mtime 早于 2s），避免读到写了一半的文件
        if now - seg.stat().st_mtime < 2 and len(segs) > 1:
            seg = segs[-2]
    except OSError:
        pass
    out = seg_dir / ".snap.jpg"
    hit = _SNAP_CACHE.get(rid)
    if hit and now - hit[0] < _SNAP_TTL_S and out.is_file() and out.stat().st_size > 0:
        return FileResponse(hit[1], media_type="image/jpeg",
                            headers={"Cache-Control": "no-store"})
    # 并发去重：同房间只允许一个抽帧任务，其余直接回当前帧（宁可略旧也不黑屏）
    gen = _SNAP_GEN.get(rid)
    if gen is None or gen.done():
        _SNAP_GEN[rid] = asyncio.create_task(_gen_snapshot(seg_dir, seg))
        gen = _SNAP_GEN[rid]
    good = False
    try:
        good = await asyncio.wait_for(asyncio.shield(gen), 12)
    except Exception:
        good = False
    if good and out.is_file() and out.stat().st_size > 0:
        _SNAP_CACHE[rid] = (now, out)
        return FileResponse(out, media_type="image/jpeg",
                            headers={"Cache-Control": "no-store"})
    # 抽帧失败：退回上一帧，实在没有才 404
    if out.is_file() and out.stat().st_size > 0:
        return FileResponse(out, media_type="image/jpeg",
                            headers={"Cache-Control": "no-store"})
    raise HTTPException(404, "暂无直播画面")


@app.get("/api/settings")
async def get_settings():
    if _env_root:
        src = "env"
    elif CONFIG.get("recordings_root"):
        src = "config"
    else:
        src = "default"
    return ok({"recordings_root": str(RECORDINGS_ROOT), "source": src})


@app.post("/api/settings")
async def set_settings(req: Request):
    """自定义录制存放路径：写回 rooms.json，内置录制器立刻切到新路径继续录制。"""
    global RECORDINGS_ROOT, RECORDER
    try:
        return await _set_settings_impl(req)
    except Exception:
        import traceback
        traceback.print_exc()
        return _bad("保存失败，详见服务端日志", 500)


async def _set_settings_impl(req: Request):
    global RECORDINGS_ROOT, RECORDER
    try:
        body = await req.json()
    except Exception:
        return _bad("请求体必须是 JSON")
    raw = str((body or {}).get("recordings_root", "")).strip().strip('"')
    if not raw:  # 留空恢复默认
        CONFIG["recordings_root"] = None
        _save_config()
        RECORDINGS_ROOT = Path(_env_root) if _env_root else (OLD_CORE / "data" / "recordings")
    else:
        p = Path(raw)
        if not p.is_absolute():
            return _bad("请填写以盘符开头的绝对路径，例如 D:\\recordings")
        try:
            p.mkdir(parents=True, exist_ok=True)
        except OSError as exc:
            return _bad("路径无法创建：" + str(exc))
        CONFIG["recordings_root"] = str(p)
        _save_config()
        RECORDINGS_ROOT = p
    if "Supervisor" in globals():  # 重启录制器：已录文件留在原路径，新录制写入新路径
        if RECORDER is not None:
            try:
                await RECORDER.stop()
            except Exception:
                pass
        RECORDER = Supervisor(
            rooms_getter=lambda: CONFIG.get("rooms", []),
            probe_fn=_probe_fresh_shared,
            recordings_root=RECORDINGS_ROOT,
            poll_interval_s=float(CONFIG.get("poll_interval_s", 12)),
            segment_seconds=int(CONFIG.get("segment_seconds", 10)),
            record_default=bool(CONFIG.get("record_default", True)),
        )
        RECORDER.start()
    return ok({"recordings_root": str(RECORDINGS_ROOT)})


@app.get("/api/rooms/{rid}/latest")
async def room_latest(rid: str):
    """最新已完成 10s 分段（前端瓦片实时播放追帧用，开销极低）。"""
    platform = next(
        (r.get("platform", "douyin") for r in CONFIG.get("rooms", []) if str(r.get("rid")) == rid),
        "douyin",
    )
    segs = sorted((RECORDINGS_ROOT / platform / rid).glob("*.mp4"))
    if not segs:
        raise HTTPException(404, "暂无录制")
    now = time.time()
    pick = segs[-1]
    try:  # 优先选已写完的段（mtime 早于 2s）
        if now - pick.stat().st_mtime < 2 and len(segs) > 1:
            pick = segs[-2]
    except OSError:
        pass
    start_ms = None
    m = re.match(r"(\d{8})-(\d{6})", pick.name)
    if m:
        try:
            start_ms = int(datetime.strptime(m.group(1) + m.group(2), "%Y%m%d%H%M%S")
                           .timestamp() * 1000)
        except ValueError:
            pass
    return ok({"file": pick.name, "start_ms": start_ms})


@app.get("/api/rooms/{rid}/live.m3u8")
def room_live_m3u8(rid: str):
    """直播流播放列表：滑动窗口列出最新 6 个已完成分段（无 ENDLIST，hls.js 持续轮询无缝续播）。"""
    platform = next(
        (r.get("platform", "douyin") for r in CONFIG.get("rooms", []) if str(r.get("rid")) == rid),
        "douyin",
    )
    seg_dir = RECORDINGS_ROOT / platform / rid
    now = time.time()
    done = []
    for f in sorted(seg_dir.glob("*.mp4")):
        try:
            if now - f.stat().st_mtime >= 2:
                done.append(f)
        except OSError:
            pass
    if not done:
        raise HTTPException(404, "暂无可播放的直播流")
    window = done[-6:]
    seq = 0
    m = re.match(r"(\d{8})-(\d{6})", window[0].name)
    if m:  # 由文件名推导单调 MEDIA-SEQUENCE（不受整时合并删旧段影响）
        t = datetime.strptime(m.group(1) + m.group(2), "%Y%m%d%H%M%S")
        seq = (t.hour * 3600 + t.minute * 60 + t.second) // 10
    lines = ["#EXTM3U", "#EXT-X-VERSION:3", "#EXT-X-TARGETDURATION:10",
             "#EXT-X-MEDIA-SEQUENCE:" + str(seq)]
    for f in window:
        lines.append("#EXTINF:10.0,")
        lines.append("/api/recordings/" + rid + "/" + f.name)
    return Response("\n".join(lines) + "\n", media_type="application/vnd.apple.mpegurl",
                    headers={"Cache-Control": "no-store"})


@app.get("/api/rooms/{rid}/timeline")
async def room_timeline(rid: str, date: str | None = None):
    return ok(build_timeline(rid, date))


@app.get("/api/rooms/{rid}/clip")
async def room_clip(rid: str, at: int):
    # v1：切片标记仅前端展示；此处预留持久化入口（可写入 markers.json）
    return ok({"rid": rid, "at": at, "saved": False})


@app.api_route("/api/recordings/{rid}/{fname}", methods=["GET", "HEAD"])
async def recording_file(rid: str, fname: str):
    # 路径穿越防护（与旧项目 hls 路由同一约定）
    if "/" in fname or "\\" in fname or fname.startswith("."):
        raise HTTPException(400, "非法文件名")
    platform = next(
        (r.get("platform", "douyin") for r in CONFIG.get("rooms", []) if str(r.get("rid")) == rid),
        "douyin",
    )
    target = (RECORDINGS_ROOT / platform / rid / fname).resolve()
    if target.parent != (RECORDINGS_ROOT / platform / rid).resolve() or not target.is_file():
        raise HTTPException(404, "分段不存在")
    return FileResponse(target, media_type="video/mp4", filename=fname)


@app.api_route("/api/recordings/{rid}/hourly/{fname}", methods=["GET", "HEAD"])
async def recording_hourly_file(rid: str, fname: str):
    """整时合并文件（1小时1个视频）。"""
    if "/" in fname or "\\" in fname or fname.startswith("."):
        raise HTTPException(400, "非法文件名")
    platform = next(
        (r.get("platform", "douyin") for r in CONFIG.get("rooms", []) if str(r.get("rid")) == rid),
        "douyin",
    )
    base = (RECORDINGS_ROOT / platform / rid / "hourly").resolve()
    target = (base / fname).resolve()
    if target.parent != base or not target.is_file():
        raise HTTPException(404, "分段不存在")
    return FileResponse(target, media_type="video/mp4", filename=fname)


# 托管前端构建产物（同源，免 CORS）
if WEB_DIST.is_dir():
    app.mount("/", StaticFiles(directory=str(WEB_DIST), html=True), name="web")


if __name__ == "__main__":
    import uvicorn

    probe_state = "可用" if ADAPTER else "不可用"
    print(f"* 桥接服务 http://127.0.0.1:8765  （爬取模块: {probe_state}）")
    print(f"* 录制目录: {RECORDINGS_ROOT}")
    uvicorn.run(app, host="127.0.0.1", port=8765, log_level="warning")
