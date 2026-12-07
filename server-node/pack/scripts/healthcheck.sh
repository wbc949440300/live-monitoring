#!/usr/bin/env bash
# 直播间爬取与录制 - 健康检查脚本
#
# 用法：
#   bash healthcheck.sh          # 检查一次，打印结果
#   bash healthcheck.sh --quiet  # 只在异常时输出（适合 cron）
#
# 检查项：
#   1. 服务是否响应 /api/health
#   2. 最近是否有新录制分段写入（判断录制是否还活着）
#   3. 磁盘剩余空间
#   4. 最近的错误日志
#
# 退出码：0 = 正常，1 = 有异常（cron 可据此告警）
#
# 建议 crontab（每 5 分钟）：
#   */5 * * * * cd /opt/live/<包目录> && bash healthcheck.sh --quiet >> logs/health.log 2>&1
#
# 异常通知（可选）：
#   把 notify.conf.example 复制为 notify.conf，填入企业微信机器人 Webhook 地址。
#   留空则不发送通知，只写日志。状态变化时通知，持续异常每 60 分钟提醒一次，
#   恢复正常时也会发一条恢复通知。

cd "$(dirname "$0")" || exit 1

QUIET=0
[ "$1" = "--quiet" ] && QUIET=1

# 端口固定 8765（可用 PORT=xxx 临时覆盖用于调试）
PORT="${PORT:-8765}"
HOST="${HOST_CHECK:-127.0.0.1}"
# 录制目录：默认包内 recordings/；若服务由 systemd 托管且配置了自定义路径，以服务配置为准
RECORDINGS_ROOT="${RECORDINGS_ROOT:-}"
SERVICE_NAME="${SERVICE_NAME:-live-recorder}"
SERVICE_FILE="/etc/systemd/system/${SERVICE_NAME}.service"
if [ -r "$SERVICE_FILE" ] && [ -z "$RECORDINGS_ROOT" ]; then
  SVC_ROOT=$(grep -o 'Environment=RECORDINGS_ROOT=[^ ]*' "$SERVICE_FILE" 2>/dev/null | cut -d= -f3-)
  [ -n "${SVC_ROOT:-}" ] && RECORDINGS_ROOT="$SVC_ROOT"
fi
[ -z "$RECORDINGS_ROOT" ] && RECORDINGS_ROOT="$PWD/recordings"
STATE_DIR="logs"
STATE_FILE="$STATE_DIR/health-state.txt"
mkdir -p "$STATE_DIR" 2>/dev/null || true

# 阈值
DISK_WARN_GB="${DISK_WARN_GB:-10}"       # 剩余空间低于此值告警
SEG_STALE_MIN="${SEG_STALE_MIN:-15}"     # 超过多少分钟没有新分段视为录制停止

PROBLEMS=()
NOTES=()

say()  { [ "$QUIET" = "1" ] || echo "$*"; }
warn() { PROBLEMS+=("$1"); echo "[异常] $1"; }
info() { NOTES+=("$1"); say "[正常] $1"; }

now() { date '+%Y-%m-%d %H:%M:%S'; }

# ---------- 通知配置（可选，读 notify.conf） ----------
# 支持多种通道，填哪个用哪个；全部留空 = 不发送通知，只写日志。
NOTIFY_CONF="notify.conf"
WECOM_WEBHOOK=""
DINGTALK_WEBHOOK=""
FEISHU_WEBHOOK=""
SERVERCHAN_KEY=""
PUSHPLUS_TOKEN=""
GENERIC_WEBHOOK=""
NOTIFY_MIN_INTERVAL_MIN=60

if [ -r "$NOTIFY_CONF" ]; then
  while IFS= read -r line || [ -n "$line" ]; do
    case "$line" in \#*|'') continue ;; esac
    key=${line%%=*}
    val=${line#*=}
    key=$(printf '%s' "$key" | tr -d ' \t')
    val=$(printf '%s' "$val" | sed -e 's/^[[:space:]]*//' -e 's/[[:space:]]*$//' -e 's/^"//' -e 's/"$//')
    case "$key" in
      WECOM_WEBHOOK)           WECOM_WEBHOOK="$val" ;;
      DINGTALK_WEBHOOK)        DINGTALK_WEBHOOK="$val" ;;
      FEISHU_WEBHOOK)          FEISHU_WEBHOOK="$val" ;;
      SERVERCHAN_KEY)          SERVERCHAN_KEY="$val" ;;
      PUSHPLUS_TOKEN)          PUSHPLUS_TOKEN="$val" ;;
      GENERIC_WEBHOOK)         GENERIC_WEBHOOK="$val" ;;
      NOTIFY_MIN_INTERVAL_MIN) NOTIFY_MIN_INTERVAL_MIN="$val" ;;
    esac
  done < "$NOTIFY_CONF"
fi
case "$NOTIFY_MIN_INTERVAL_MIN" in ''|*[!0-9]*) NOTIFY_MIN_INTERVAL_MIN=60 ;; esac

# JSON 字符串转义：反斜杠、双引号、换行
json_escape() {
  printf '%s' "$1" | sed -e 's/\\/\\\\/g' -e 's/"/\\"/g' \
    | awk '{ if (NR > 1) printf "\\n"; printf "%s", $0 }'
}

# 临时文件：把请求体写文件再发送，避免命令行参数在非 UTF-8 环境下损坏中文
notify_tmpfile() {
  TMP_BODY=$(mktemp 2>/dev/null || echo "/tmp/.notify-$$-$RANDOM")
}

# POST JSON；curl 优先，其次 wget
post_json() {
  url="$1"; body="$2"
  notify_tmpfile
  printf '%s' "$body" > "$TMP_BODY" 2>/dev/null || { rm -f "$TMP_BODY"; return 1; }
  rc=1
  if command -v curl >/dev/null 2>&1; then
    curl -sS -m 10 -H 'Content-Type: application/json; charset=utf-8'       --data-binary @"$TMP_BODY" "$url" >/dev/null 2>&1 && rc=0
  elif command -v wget >/dev/null 2>&1; then
    wget -q -T 10 -O /dev/null --header='Content-Type: application/json; charset=utf-8'       --post-file="$TMP_BODY" "$url" >/dev/null 2>&1 && rc=0
  else
    echo "[通知] 未安装 curl 或 wget，无法发送通知" >&2
  fi
  rm -f "$TMP_BODY"
  return $rc
}

# 百分号编码（wget 兜底路径用）：保留 unreserved 字符，其余按字节转 %XX
# 纯 bash 实现，不依赖 python/od 的外部行为差异
urlencode() {
  local s="$1" out="" i c
  local keep="abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-._~"
  for (( i = 0; i < ${#s}; i++ )); do
    c="${s:i:1}"
    case "$keep" in *"$c"*) out="$out$c" ;; *) out="$out$(printf '%%%02X' "'$c")" ;; esac
  done
  printf '%s' "$out"
}

# POST 表单（Server酱/PushPlus 用）
# 参数：<url> <name=value> ...
# 值先写入临时文件再 --data-urlencode name@file，避免命令行编码损坏中文
post_form() {
  # 参数为 name=value 形式（不要再传 --data-urlencode）
  # curl 优先（--data-urlencode 自动处理 URL 编码）；
  # 无 curl 时用 wget 兜底，此时需自行做百分号编码，否则中文会损坏。
  url="$1"; shift
  if command -v curl >/dev/null 2>&1; then
    form_dir=$(mktemp -d 2>/dev/null || echo "/tmp/.notify-form-$$-$RANDOM")
    mkdir -p "$form_dir" 2>/dev/null || true
    args=()
    n=0
    for pair in "$@"; do
      n=$((n + 1))
      name=${pair%%=*}
      value=${pair#*=}
      f="$form_dir/$n"
      printf '%s' "$value" > "$f"
      args+=("--data-urlencode" "$name@$f")
    done
    curl -sS -m 10 "${args[@]}" "$url" >/dev/null 2>&1
    rc=$?
    rm -rf "$form_dir"
    return $rc
  fi
  if command -v wget >/dev/null 2>&1; then
    data=""
    for pair in "$@"; do
      name=${pair%%=*}
      value=${pair#*=}
      [ -n "$data" ] && data="$data&"
      data="$data$name=$(urlencode "$value")"
    done
    wget -q -T 10 -O /dev/null --post-data="$data" "$url" >/dev/null 2>&1
    return $?
  fi
  echo "[通知] 未安装 curl 或 wget，无法发送表单通知" >&2
  return 1
}

# 发送通知；没配置任何通道时直接返回 0
notify_send() {
  text="$1"
  esc=$(json_escape "$text")
  title="直播录制通知"
  ok=0
  sent_any=0

  if [ -n "$WECOM_WEBHOOK" ]; then
    sent_any=1
    post_json "$WECOM_WEBHOOK" "{\"msgtype\":\"text\",\"text\":{\"content\":\"$esc\"}}" && ok=1
  fi
  if [ -n "$DINGTALK_WEBHOOK" ]; then
    sent_any=1
    post_json "$DINGTALK_WEBHOOK" "{\"msgtype\":\"text\",\"text\":{\"content\":\"$esc\"}}" && ok=1
  fi
  if [ -n "$FEISHU_WEBHOOK" ]; then
    sent_any=1
    post_json "$FEISHU_WEBHOOK" "{\"msg_type\":\"text\",\"content\":{\"text\":\"$esc\"}}" && ok=1
  fi
  if [ -n "$SERVERCHAN_KEY" ]; then
    sent_any=1
    post_form "https://sctapi.ftqq.com/${SERVERCHAN_KEY}.send" \
      --data-urlencode "title=$title" --data-urlencode "desp=$text" && ok=1
  fi
  if [ -n "$PUSHPLUS_TOKEN" ]; then
    sent_any=1
    post_form "https://www.pushplus.plus/send" \
      --data-urlencode "token=$PUSHPLUS_TOKEN" \
      --data-urlencode "title=$title" \
      --data-urlencode "content=$text" && ok=1
  fi
  if [ -n "$GENERIC_WEBHOOK" ]; then
    sent_any=1
    post_json "$GENERIC_WEBHOOK" "{\"text\":\"$esc\"}" && ok=1
  fi

  if [ "$sent_any" = "0" ]; then
    return 0
  fi
  if [ "$ok" = "1" ]; then
    echo "[通知] 已发送"
  else
    echo "[通知] 发送失败，请检查 notify.conf 与网络" >&2
    return 1
  fi
}


# ---------- 1) 服务存活 ----------
HEALTH=""
if command -v curl >/dev/null 2>&1; then
  HEALTH=$(curl -s -m 8 "http://$HOST:$PORT/api/health" 2>/dev/null)
elif command -v wget >/dev/null 2>&1; then
  HEALTH=$(wget -q -T 8 -O - "http://$HOST:$PORT/api/health" 2>/dev/null)
else
  # 没有 curl/wget 时用 bash 内置 /dev/tcp 兜底（任何 Linux 的 bash 都支持）
  HEALTH=$(exec 3<>"/dev/tcp/$HOST/$PORT" 2>/dev/null || exit 1
    printf 'GET /api/health HTTP/1.0\r\nHost: %s\r\n\r\n' "$HOST" >&3
    timeout 8 cat <&3 2>/dev/null
    exec 3<&- 3>&-) 2>/dev/null || true
fi

if [ -z "$HEALTH" ]; then
  warn "服务无响应（http://$HOST:$PORT/api/health）—— 进程可能已退出"
else
  if echo "$HEALTH" | grep -q '"status":"ok"'; then
    info "服务运行中（端口 $PORT）"
  else
    # 401 说明启用了访问令牌，服务本身是活的
    warn "服务响应异常或需要令牌，原始返回：$(echo "$HEALTH" | head -c 120)"
  fi
fi

# ---------- 2) 录制是否还在写 ----------
# 录制目录优先级与主程序一致：环境变量 > rooms.json > 包内 recordings/
REC_ROOT="$RECORDINGS_ROOT"

if [ -d "$REC_ROOT" ]; then
  NEWEST=$(find "$REC_ROOT" -type f -name '*.mp4' -printf '%T@\n' 2>/dev/null | sort -n | tail -1)
  if [ -n "$NEWEST" ]; then
    NOW_S=$(date +%s)
    NEWEST_S=${NEWEST%.*}
    AGE_MIN=$(( (NOW_S - NEWEST_S) / 60 ))
    if [ "$AGE_MIN" -gt "$SEG_STALE_MIN" ]; then
      warn "最近 ${AGE_MIN} 分钟没有新录像分段（阈值 ${SEG_STALE_MIN} 分钟）—— 可能已下播，或录制异常"
    else
      info "录制正常，最近分段 ${AGE_MIN} 分钟前"
    fi
  else
    warn "录制目录 $REC_ROOT 下没有任何 mp4 文件"
  fi
else
  warn "录制目录不存在：$REC_ROOT"
fi

# ---------- 3) 磁盘空间 ----------
# 剩余 < 2GB：程序会自动暂停录制（不会自动删除录像）
# 剩余 < 10GB：提前提醒，便于安排清理或转移
DISK_AVAIL_GB=$(df -BG "$REC_ROOT" 2>/dev/null | awk 'NR==2 {gsub("G","",$4); print $4}')
if [ -n "$DISK_AVAIL_GB" ]; then
  if [ "$DISK_AVAIL_GB" -lt 2 ]; then
    warn "磁盘仅剩 ${DISK_AVAIL_GB}GB —— 录制已自动暂停；在包目录执行 bash cleanup.sh --free 20 可清理最旧录像"
  elif [ "$DISK_AVAIL_GB" -lt "$DISK_WARN_GB" ]; then
    warn "磁盘剩余 ${DISK_AVAIL_GB}GB，低于阈值 ${DISK_WARN_GB}GB —— 建议执行 bash cleanup.sh --free 20 清理最旧录像"
  else
    info "磁盘剩余 ${DISK_AVAIL_GB}GB"
  fi
else
  NOTES+=("无法读取磁盘剩余空间")
fi

# ---------- 4) 最近错误日志 ----------
if [ -f "$STATE_DIR/run.log" ]; then
  RECENT_ERR=$(tail -200 "$STATE_DIR/run.log" 2>/dev/null | grep -cE 'ffmpeg 启动失败|整时合并异常|EACCES')
  if [ "${RECENT_ERR:-0}" -gt 0 ]; then
    warn "最近日志中有 $RECENT_ERR 条录制/合并错误，详见 $STATE_DIR/run.log"
  fi
  # 平台探测连续失败：可能是抖音风控或页面改版，会直接影响能否开播
  PROBE_FAIL=$(tail -300 "$STATE_DIR/run.log" 2>/dev/null | grep -cE '\[probe-fail\]|PLATFORM_BLOCKED|PARSE_FAILED')
  if [ "${PROBE_FAIL:-0}" -ge 5 ]; then
    warn "平台探测失败 $PROBE_FAIL 次（近 300 行日志）—— 可能是抖音风控/改版，房间状态可能显示不准"
  elif [ "${PROBE_FAIL:-0}" -gt 0 ]; then
    NOTES+=("平台探测失败 $PROBE_FAIL 次（近 300 行日志）")
  fi
  # 磁盘写满导致的暂停
  DISK_STOP=$(tail -300 "$STATE_DIR/run.log" 2>/dev/null | grep -c '即将写满\|无法写入')
  if [ "${DISK_STOP:-0}" -gt 0 ]; then
    warn "日志显示曾因磁盘不足暂停录制，请执行 bash cleanup.sh --free 20 清理空间"
  fi
fi

# ---------- 汇总 ----------
{
  echo "===== $(now) ====="
  echo "状态：$([ ${#PROBLEMS[@]} -eq 0 ] && echo 正常 || echo 异常)"
  for p in "${PROBLEMS[@]}"; do echo "  [异常] $p"; done
  for n in "${NOTES[@]}"; do echo "  [正常] $n"; done
} > "$STATE_FILE" 2>/dev/null || true

# ---------- 异常通知（可选） ----------
# 只在状态变化时通知；持续异常按 NOTIFY_MIN_INTERVAL_MIN 间隔提醒；恢复时也通知。
NOTIFY_STATE_FILE="$STATE_DIR/.notify-state"   # 上一次的状态：ok / bad
NOTIFY_LAST_FILE="$STATE_DIR/.notify-last"     # 上次通知的时间戳（秒）
CUR_STATE="ok"
[ ${#PROBLEMS[@]} -gt 0 ] && CUR_STATE="bad"
PREV_STATE=$(cat "$NOTIFY_STATE_FILE" 2>/dev/null || echo "")
LAST_NOTIFY=$(cat "$NOTIFY_LAST_FILE" 2>/dev/null || echo 0)
case "$LAST_NOTIFY" in ''|*[!0-9]*) LAST_NOTIFY=0 ;; esac
NOW_TS=$(date +%s)
INTERVAL_S=$((NOTIFY_MIN_INTERVAL_MIN * 60))

SHOULD_NOTIFY=0
if [ -z "$PREV_STATE" ]; then
  # 首次运行：只记录状态。正常时不打扰，异常时才通知
  [ "$CUR_STATE" = "bad" ] && SHOULD_NOTIFY=1
elif [ "$CUR_STATE" != "$PREV_STATE" ]; then
  SHOULD_NOTIFY=1                       # 状态变化（变异常或恢复正常）
elif [ "$CUR_STATE" = "bad" ] && [ $((NOW_TS - LAST_NOTIFY)) -ge "$INTERVAL_S" ]; then
  SHOULD_NOTIFY=1                       # 持续异常，按间隔重复提醒
fi

if [ "$SHOULD_NOTIFY" = "1" ]; then
  if [ "$CUR_STATE" = "bad" ]; then
    MSG="【直播录制告警】$(hostname)
时间：$(now)
问题（${#PROBLEMS[@]} 项）："
    for p in "${PROBLEMS[@]}"; do MSG="$MSG
  - $p"; done
    MSG="$MSG

详情见服务器 logs/health-state.txt"
  else
    MSG="【直播录制已恢复】$(hostname)
时间：$(now)
所有检查项正常。"
  fi
  notify_send "$MSG"
  echo "$NOW_TS" > "$NOTIFY_LAST_FILE" 2>/dev/null || true
fi
echo "$CUR_STATE" > "$NOTIFY_STATE_FILE" 2>/dev/null || true

if [ ${#PROBLEMS[@]} -gt 0 ]; then
  echo ""
  echo "发现问题 ${#PROBLEMS[@]} 项，已写入 $STATE_FILE"
  exit 1
fi

[ "$QUIET" = "1" ] || echo ""
[ "$QUIET" = "1" ] || echo "全部正常。"
exit 0
