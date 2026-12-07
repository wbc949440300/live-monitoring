#!/usr/bin/env bash
# 直播间爬取与录制 - 清理最旧录像
#
# 用途：磁盘快满时，手动删除最旧的已合并录像，腾出空间。
#
# 用法：
#   bash cleanup.sh                    预览（不会删除任何文件）
#   bash cleanup.sh --free 20          删除最旧的录像，直到磁盘剩余 20GB
#   bash cleanup.sh --older-than 30    删除 30 天前的录像
#   bash cleanup.sh --yes              跳过确认（配合上面参数）
#
# 安全保证：
#   · 只删除已合并的 hourly/*.mp4 及其 .meta.json、parts/<同名>/ 源分段归档
#   · 正在录制的顶层 10 秒分段永远不动
#   · 正在合并（存在 .part / .concat- 临时文件）的录像自动跳过
#   · 默认只预览，必须手动输入“删除”两个字才真正执行

cd "$(dirname "$0")" || exit 1

# ---------- 录制目录（与服务一致） ----------
ROOT="${RECORDINGS_ROOT:-}"
if [ -z "$ROOT" ] && [ -r /etc/systemd/system/live-recorder.service ]; then
  SVC_ROOT=$(grep -o 'Environment=RECORDINGS_ROOT=[^ ]*' /etc/systemd/system/live-recorder.service 2>/dev/null | cut -d= -f3-)
  [ -n "${SVC_ROOT:-}" ] && ROOT="$SVC_ROOT"
fi
[ -z "$ROOT" ] && ROOT="$PWD/recordings"

if [ ! -d "$ROOT" ]; then
  echo "录制目录不存在：$ROOT"
  exit 1
fi

MODE="preview"
TARGET_GB=""
OLDER_DAYS=""
ASSUME_YES=0

while [ $# -gt 0 ]; do
  case "$1" in
    --free) MODE="free"; TARGET_GB="${2:-}"; shift 2 ;;
    --older-than) MODE="older"; OLDER_DAYS="${2:-}"; shift 2 ;;
    --yes|-y) ASSUME_YES=1; shift ;;
    -h|--help) sed -n '2,16p' "$0"; exit 0 ;;
    *) echo "未知参数：$1（用 --help 查看用法）"; exit 1 ;;
  esac
done

if [ "$MODE" = "free" ]; then
  case "$TARGET_GB" in ''|*[!0-9]*) echo "--free 需要正整数（GB），例如 --free 20"; exit 1 ;; esac
fi
if [ "$MODE" = "older" ]; then
  case "$OLDER_DAYS" in ''|*[!0-9]*) echo "--older-than 需要正整数（天），例如 --older-than 30"; exit 1 ;; esac
fi

human() {
  awk -v b="$1" 'BEGIN{ split("B KB MB GB TB",u," "); i=1; while(b>=1024 && i<5){b/=1024;i++} printf "%.1f%s", b, u[i] }'
}

free_gb() {
  df -BG "$ROOT" 2>/dev/null | awk 'NR==2 {gsub("G","",$4); print $4}'
}

NOW=$(date +%s)
LIST_FILE=$(mktemp 2>/dev/null || echo "/tmp/.cleanup-$$")
SEL_FILE=$(mktemp 2>/dev/null || echo "/tmp/.cleanup-sel-$$")
trap 'rm -f "$LIST_FILE" "$SEL_FILE"' EXIT

# 收集所有已合并录像：ROOT/<platform>/<rid>/hourly/<name>.mp4
while IFS= read -r f; do
  [ -n "$f" ] || continue
  dir=$(dirname "$f")
  stem="${f%.mp4}"
  name=$(basename "$f")
  rid=$(basename "$(dirname "$dir")")
  platform=$(basename "$(dirname "$(dirname "$dir")")")

  # 正在合并的录像跳过
  [ -e "${stem}.mp4.part" ] && continue
  ls "$dir"/.concat-* >/dev/null 2>&1 && continue

  ts="${name%.mp4}"
  epoch=$(date -d "${ts:0:4}-${ts:4:2}-${ts:6:2} ${ts:9:2}:${ts:11:2}:${ts:13:2}" +%s 2>/dev/null)
  [ -z "$epoch" ] && epoch=$(stat -c %Y "$f" 2>/dev/null || echo 0)

  size=$(stat -c %s "$f" 2>/dev/null || echo 0)
  meta_size=$(stat -c %s "${stem}.meta.json" 2>/dev/null || echo 0)
  parts_dir="$(dirname "$dir")/parts/${name%.mp4}"
  parts_size=$(du -sb "$parts_dir" 2>/dev/null | cut -f1)
  [ -z "$parts_size" ] && parts_size=0
  total=$((size + meta_size + parts_size))

  printf '%s|%s|%s|%s|%s|%s\n' "$epoch" "$platform" "$rid" "$name" "$total" "$f" >> "$LIST_FILE"
done < <(find "$ROOT" -type f -name '*.mp4' -path '*/hourly/*' 2>/dev/null)

if [ ! -s "$LIST_FILE" ]; then
  echo "没有找到已合并的录像（hourly/*.mp4）。"
  echo "录制目录：$ROOT"
  exit 0
fi

sort -t'|' -k1,1n "$LIST_FILE" -o "$LIST_FILE"

TOTAL_COUNT=$(wc -l < "$LIST_FILE")
TOTAL_BYTES=$(awk -F'|' '{s+=$5} END{print s+0}' "$LIST_FILE")
FREE_NOW=$(free_gb)
[ -z "$FREE_NOW" ] && FREE_NOW=0

echo "录制目录：$ROOT"
echo "已合并录像：$TOTAL_COUNT 个，共 $(human "$TOTAL_BYTES")；磁盘剩余 ${FREE_NOW}GB"
echo ""

show_rows() {
  while IFS='|' read -r epoch platform rid name total f; do
    days=$(( (NOW - epoch) / 86400 ))
    when=$(date -d "@$epoch" '+%Y-%m-%d %H:%M' 2>/dev/null || echo '?')
    printf '  %s  %s/%s  %-24s %10s  （%d 天前）\n' "$when" "$platform" "$rid" "$name" "$(human "$total")" "$days"
  done
}

case "$MODE" in
  preview)
    echo "最旧的 10 个录像（仅预览，不会删除）："
    head -10 "$LIST_FILE" | show_rows
    echo ""
    echo "清理方式（示例）："
    echo "  bash cleanup.sh --free 20        # 删到磁盘剩余 20GB"
    echo "  bash cleanup.sh --older-than 30  # 删 30 天前的录像"
    exit 0
    ;;
  free)
    need_gb=$((TARGET_GB - FREE_NOW))
    if [ "$need_gb" -le 0 ]; then
      echo "磁盘剩余 ${FREE_NOW}GB，已达到目标 ${TARGET_GB}GB，无需清理。"
      exit 0
    fi
    need_bytes=$((need_gb * 1024 * 1024 * 1024))
    echo "目标：释放约 ${need_gb}GB（删到剩余 ${TARGET_GB}GB）"
    acc=0
    while IFS='|' read -r epoch platform rid name total f; do
      [ "$acc" -ge "$need_bytes" ] && break
      echo "$epoch|$platform|$rid|$name|$total|$f" >> "$SEL_FILE"
      acc=$((acc + total))
    done < "$LIST_FILE"
    ;;
  older)
    cutoff=$((NOW - OLDER_DAYS * 86400))
    echo "目标：删除 ${OLDER_DAYS} 天前的录像"
    while IFS='|' read -r epoch platform rid name total f; do
      [ "$epoch" -lt "$cutoff" ] && echo "$epoch|$platform|$rid|$name|$total|$f" >> "$SEL_FILE"
    done < "$LIST_FILE"
    ;;
esac

if [ ! -s "$SEL_FILE" ]; then
  echo "没有符合条件的录像。"
  exit 0
fi

SEL_COUNT=$(wc -l < "$SEL_FILE")
SEL_BYTES=$(awk -F'|' '{s+=$5} END{print s+0}' "$SEL_FILE")

echo ""
echo "将删除以下 $SEL_COUNT 个录像（共 $(human "$SEL_BYTES")）："
show_rows < "$SEL_FILE"

if [ "$SEL_COUNT" -ge "$TOTAL_COUNT" ]; then
  echo ""
  echo "!! 注意：这会删除全部已合并录像。"
fi

echo ""
if [ "$ASSUME_YES" != "1" ]; then
  if [ ! -t 0 ]; then
    echo "当前不是交互终端，请加 --yes 确认执行。"
    exit 1
  fi
  printf '确认删除？输入“删除”两个字继续（其他任意输入取消）：'
  read -r ans
  [ "$ans" = "删除" ] || { echo "已取消，未删除任何文件。"; exit 0; }
fi

deleted=0
freed=0
failed=0
while IFS='|' read -r epoch platform rid name total f; do
  stem="${f%.mp4}"
  parts_dir="$(dirname "$(dirname "$f")")/parts/${name%.mp4}"
  size=$(stat -c %s "$f" 2>/dev/null || echo 0)
  if rm -f "$f" 2>/dev/null; then
    deleted=$((deleted + 1))
    freed=$((freed + size))
  else
    failed=$((failed + 1))
    continue
  fi
  msize=$(stat -c %s "${stem}.meta.json" 2>/dev/null || echo 0)
  rm -f "${stem}.meta.json" 2>/dev/null && freed=$((freed + msize))
  if [ -d "$parts_dir" ]; then
    psize=$(du -sb "$parts_dir" 2>/dev/null | cut -f1)
    [ -z "$psize" ] && psize=0
    rm -rf "$parts_dir" 2>/dev/null && freed=$((freed + psize))
  fi
done < "$SEL_FILE"

FREE_AFTER=$(free_gb)
echo ""
echo "完成：删除 $deleted 个录像，释放约 $(human "$freed")；当前磁盘剩余 ${FREE_AFTER:-未知}GB"
[ "$failed" -gt 0 ] && echo "有 $failed 个删除失败（可能正被占用），可稍后重试。"
exit 0
