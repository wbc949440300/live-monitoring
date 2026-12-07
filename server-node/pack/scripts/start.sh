#!/usr/bin/env bash
# 直播间爬取与录制 - Linux 一键启动脚本
#
# 默认行为：安装为系统服务并启动（服务器重启、SSH 断开都会自动恢复录制）
#   首次运行会自动配置，之后重复运行等于"重启服务"
#
# 用法：
#   bash start.sh              # 推荐：安装并启动后台服务（需 sudo 权限）
#   bash start.sh --foreground # 前台运行（调试用，Ctrl+C 停止，SSH 断开即停）
#   bash start.sh --stop       # 停止后台服务
#   bash start.sh --status     # 查看服务状态
#   bash start.sh --logs       # 实时查看日志
#
# 健康检查：bash healthcheck.sh（或按脚本内说明配置 cron）

set -u
APP_DIR="$(cd "$(dirname "$0")" && pwd)"
cd "$APP_DIR" || exit 1

SERVICE_NAME="live-recorder"
SERVICE_FILE="/etc/systemd/system/${SERVICE_NAME}.service"
LOG_DIR="$APP_DIR/logs"

# 端口固定 8765，不做配置项。
PORT=8765
HOST="${HOST:-127.0.0.1}"
LIVE_MONITOR_TOKEN="${LIVE_MONITOR_TOKEN:-}"

# 录制目录：默认就是包内的 recordings/，无需任何配置。
# 只有在确实需要换盘/换位置时，才在下面取消注释并填写绝对路径。
RECORDINGS_ROOT="${RECORDINGS_ROOT:-$APP_DIR/recordings}"

# ---------- 运行时必需环境（单机自用，全部显式固定，避免遗漏） ----------
# 时区：录制分段以本地时间命名（YYYYMMDD-HHMMSS.mp4），云端服务器默认 UTC，
# 若不设会偏 8 小时（文件名、时间轴、日期分组全错）。务必保持 Asia/Shanghai。
export TZ=Asia/Shanghai
# ffmpeg：显式指定系统安装路径，避免依赖 PATH 猜测。apt 装的都在 /usr/bin/ffmpeg。
export LIVE_MONITOR_FFMPEG="${LIVE_MONITOR_FFMPEG:-$(command -v ffmpeg 2>/dev/null || echo /usr/bin/ffmpeg)}"

# ---------- 可选配置（一般不用改） ----------
# 局域网访问时取消注释（必须同时设置令牌）
# export HOST=0.0.0.0
# export LIVE_MONITOR_TOKEN=你的访问口令
# 想换录像存放位置时，取消注释并改成你的绝对路径（默认已是包内 recordings/）
# export RECORDINGS_ROOT=/data/recordings
# 直接 HTTPS（不经过反向代理）：
# export LIVE_MONITOR_TLS_CERT=/etc/live-monitor/fullchain.pem
# export LIVE_MONITOR_TLS_KEY=/etc/live-monitor/privkey.pem
# export LIVE_MONITOR_REQUIRE_HTTPS=1
# 使用 HTTPS 反向代理时改为：
# export LIVE_MONITOR_TRUST_PROXY=1
# export LIVE_MONITOR_REQUIRE_HTTPS=1

SUDO=""
[ "$(id -u)" = "0" ] || { command -v sudo >/dev/null 2>&1 && SUDO="sudo"; }

# ---------- 子命令 ----------
case "${1:-}" in
  --stop)
    echo "* 停止服务..."
    $SUDO systemctl stop "$SERVICE_NAME" 2>/dev/null && echo "* 已停止" || echo "! 服务未运行或未安装"
    exit 0
    ;;
  --status)
    systemctl status "$SERVICE_NAME" --no-pager 2>/dev/null || echo "服务未安装，请先运行 bash start.sh"
    exit 0
    ;;
  --health)
    echo "* 定时健康检查状态："
    systemctl list-timers "${SERVICE_NAME}-health.timer" --no-pager 2>/dev/null || echo "  定时检查未安装"
    echo ""
    echo "* 最近一次检查结果："
    [ -f logs/health-state.txt ] && cat logs/health-state.txt || echo "  （还没有检查记录，跑一次 bash healthcheck.sh）"
    exit 0
    ;;
  --logs)
    if [ -f "$LOG_DIR/run.log" ]; then tail -f "$LOG_DIR/run.log"; else echo "暂无日志：$LOG_DIR/run.log"; fi
    exit 0
    ;;
esac

echo "* 直播间爬取与录制 启动中..."
echo "* 时区：$TZ（录像文件名/时间流按此为准）"
echo "* ffmpeg：$LIVE_MONITOR_FFMPEG"

# 1) 运行权限（拷贝/解压可能丢失执行位）
chmod +x live-recorder 2>/dev/null || true
chmod +x healthcheck.sh 2>/dev/null || true
chmod +x cleanup.sh 2>/dev/null || true
# 通知配置含密钥，限制为仅属主可读
[ -f notify.conf ] && chmod 600 notify.conf 2>/dev/null || true

# 2) ffmpeg 检测与自动安装（录制必需；仅浏览页面不依赖它）
if ! command -v ffmpeg >/dev/null 2>&1; then
  echo "* 未检测到 ffmpeg，正在尝试自动安装（需要网络，可能要求输入密码）..."
  if $SUDO apt-get update -y && $SUDO apt-get install -y ffmpeg; then
    echo "* ffmpeg 安装完成"
    export LIVE_MONITOR_FFMPEG="$(command -v ffmpeg)"
  else
    echo ""
    echo "!! ffmpeg 自动安装失败 —— 程序仍会启动：页面可以正常打开，"
    echo "   但在装好 ffmpeg 之前无法录制。请手动执行下面两行后重新运行本脚本："
    echo "     sudo apt update"
    echo "     sudo apt install -y ffmpeg"
    echo ""
  fi
fi

# ---------- 前台模式（调试用） ----------
if [ "${1:-}" = "--foreground" ]; then
  echo "* 前台运行（Ctrl+C 停止；SSH 断开也会停止，正式使用请去掉 --foreground）"
  exec ./live-recorder
fi

# ---------- 后台服务模式 ----------
if ! command -v systemctl >/dev/null 2>&1; then
  echo ""
  echo "!! 当前系统没有 systemd，无法安装为后台服务。"
  echo "   改用前台运行：bash start.sh --foreground"
  echo "   如需后台常驻，可用：nohup bash start.sh --foreground > logs/run.log 2>&1 &"
  exit 1
fi

if [ -z "$SUDO" ] && [ "$(id -u)" != "0" ]; then
  echo ""
  echo "!! 安装系统服务需要 root 权限，但当前没有 sudo。"
  echo "   请用 root 运行，或先安装 sudo。"
  echo "   也可以临时前台运行：bash start.sh --foreground"
  exit 1
fi

mkdir -p "$LOG_DIR"

# 把当前生效的配置写成 Environment 行。注意：这些值在安装时固化，
# 之后要改必须重新运行本脚本（或直接编辑单元文件后 daemon-reload）。
ENV_LINES="Environment=TZ=Asia/Shanghai
Environment=LIVE_MONITOR_FFMPEG=$LIVE_MONITOR_FFMPEG
Environment=PORT=$PORT
Environment=HOST=$HOST"
if [ -n "$LIVE_MONITOR_TOKEN" ]; then
  ENV_LINES="$ENV_LINES
Environment=LIVE_MONITOR_TOKEN=$LIVE_MONITOR_TOKEN"
fi
if [ -n "$RECORDINGS_ROOT" ]; then
  ENV_LINES="$ENV_LINES
Environment=RECORDINGS_ROOT=$RECORDINGS_ROOT"
fi
# 透传其余 LIVE_MONITOR_* 调优项（如探测并发、超时），避免安装后丢失
for var in LIVE_MONITOR_PROBE_CONCURRENCY LIVE_MONITOR_PROBE_TIMEOUT_S \
           LIVE_MONITOR_CORS_ORIGINS LIVE_MONITOR_ALLOW_ANY_ORIGIN \
           LIVE_MONITOR_SESSION_HOURS LIVE_MONITOR_LOGIN_MAX_FAILS \
           LIVE_MONITOR_LOGIN_WINDOW_S LIVE_MONITOR_LOGIN_BLOCK_S \
           LIVE_MONITOR_TRUST_PROXY LIVE_MONITOR_COOKIE_SECURE \
           LIVE_MONITOR_REQUIRE_HTTPS LIVE_MONITOR_TLS_CERT LIVE_MONITOR_TLS_KEY; do
  eval "val=\${$var:-}"
  if [ -n "$val" ]; then
    ENV_LINES="$ENV_LINES
Environment=$var=$val"
  fi
done

echo "* 配置系统服务（开机自启、崩溃自动重启）..."
echo "*   访问地址：http://127.0.0.1:$PORT"
echo "*   录制目录：$RECORDINGS_ROOT"
[ "$RECORDINGS_ROOT" = "$APP_DIR/recordings" ] && echo "*   （默认存放在包内 recordings/，如需换位置请编辑本脚本的 RECORDINGS_ROOT）"
[ -n "$LIVE_MONITOR_TOKEN" ] && echo "*   访问令牌：已设置"
$SUDO tee "$SERVICE_FILE" > /dev/null <<EOF
[Unit]
Description=Live Recorder (直播间爬取与录制)
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
WorkingDirectory=$APP_DIR
ExecStart=$APP_DIR/live-recorder
$ENV_LINES
Restart=always
RestartSec=3
StandardOutput=append:$LOG_DIR/run.log
StandardError=append:$LOG_DIR/run.log

[Install]
WantedBy=multi-user.target
EOF

$SUDO systemctl daemon-reload
$SUDO systemctl enable "$SERVICE_NAME" >/dev/null 2>&1
$SUDO systemctl restart "$SERVICE_NAME"

# ---------- 定时健康检查（systemd timer，每 5 分钟） ----------
# 不配它，healthcheck.sh 只在手动运行时才执行，异常通知也不会发出。
# 用 systemd timer 而不是 cron：不需要额外安装 cron 包，且与录制服务统一管理。
HEALTH_TIMER_FILE="/etc/systemd/system/${SERVICE_NAME}-health.timer"
HEALTH_SERVICE_FILE="/etc/systemd/system/${SERVICE_NAME}-health.service"
if [ -f "$APP_DIR/healthcheck.sh" ]; then
  $SUDO tee "$HEALTH_SERVICE_FILE" > /dev/null <<EOF
[Unit]
Description=Live Recorder health check

[Service]
Type=oneshot
WorkingDirectory=$APP_DIR
ExecStart=$APP_DIR/healthcheck.sh --quiet
EOF
  $SUDO tee "$HEALTH_TIMER_FILE" > /dev/null <<EOF
[Unit]
Description=Run live recorder health check every 5 minutes

[Timer]
OnBootSec=2min
OnUnitActiveSec=5min
AccuracySec=30s

[Install]
WantedBy=timers.target
EOF
  $SUDO systemctl daemon-reload
  $SUDO systemctl enable --now "${SERVICE_NAME}-health.timer" >/dev/null 2>&1
  HEALTH_TIMER_OK=$?
else
  HEALTH_TIMER_OK=1
fi

sleep 2
if systemctl is-active --quiet "$SERVICE_NAME"; then
  echo ""
  echo "* 服务已启动并在后台运行"
  echo "*   本机访问：http://127.0.0.1:$PORT"
  echo "*   查看状态：bash start.sh --status"
  echo "*   查看日志：bash start.sh --logs"
  echo "*   停止服务：bash start.sh --stop"
  echo "*   健康检查：bash healthcheck.sh（或 bash start.sh --health 看定时与最近结果）"
  if [ "$HEALTH_TIMER_OK" = "0" ]; then
    echo "*   定时检查：已启用（每 5 分钟自动跑一次，异常时按 notify.conf 发送通知）"
    echo "*   查看定时：systemctl list-timers ${SERVICE_NAME}-health.timer"
    echo "*   检查记录：logs/health.log"
  else
    echo "*   定时检查：未启用（找不到 healthcheck.sh）"
  fi
  echo "*"
  echo "* 服务器重启后会自动启动，无需手动操作。"
else
  echo ""
  echo "!! 服务启动失败，请查看日志："
  echo "   bash start.sh --logs"
  echo "   或：$SUDO journalctl -u $SERVICE_NAME -n 50 --no-pager"
  exit 1
fi
