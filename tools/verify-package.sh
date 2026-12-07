#!/usr/bin/env bash
# 打包前强制校验：任何一项不通过就退出非 0，阻止打出有问题的包。
#
# 背景：Windows 上用编辑器/Python 修改 .sh 很容易引入 CRLF 行尾，
# 在 Linux 下会导致 "$'\r': command not found" 使脚本完全无法启动。
# 本项目已因此返工三次，所以把校验固化成脚本，打包前必须跑。
#
# 用法：
#   bash tools/verify-package.sh <包目录>
# 例：
#   bash tools/verify-package.sh "release/V1.0.17/直播间爬取与录制-ubuntu-amd64-V1.0.17-20261028"

set -u
TARGET="${1:-}"
if [ -z "$TARGET" ] || [ ! -d "$TARGET" ]; then
  echo "用法: bash tools/verify-package.sh <包目录>" >&2
  exit 2
fi

FAIL=0
note() { echo "  $*"; }
fail() { echo "  [不通过] $*"; FAIL=1; }
pass() { echo "  [通过] $*"; }

echo "== 1) 脚本行尾必须为 LF =="
found_sh=0
while IFS= read -r f; do
  [ -z "$f" ] && continue
  found_sh=1
  # 用 python 数 CRLF：Git Bash 的 grep 对 $'\r' 不可靠，会漏判
  crlf=$(python -c "
import io,sys
d=io.open(sys.argv[1],'rb').read()
print(d.count(b'\r\n'))
" "$f" 2>/dev/null || echo "?")
  if [ "$crlf" = "0" ]; then
    pass "$(basename "$f") LF"
  else
    fail "$(basename "$f") 含 $crlf 个 CRLF（Linux 下会无法启动）"
  fi
done < <(find "$TARGET" -maxdepth 1 -type f -name '*.sh')
[ "$found_sh" = "0" ] && note "（目录下没有 .sh）"

echo "== 2) 脚本语法 =="
while IFS= read -r f; do
  [ -z "$f" ] && continue
  if bash -n "$f" 2>/dev/null; then pass "$(basename "$f") 语法"; else fail "$(basename "$f") 语法错误"; fi
done < <(find "$TARGET" -maxdepth 1 -type f -name '*.sh')

echo "== 3) 可执行位 =="
for f in start.sh healthcheck.sh cleanup.sh; do
  p="$TARGET/$f"
  [ -f "$p" ] || continue
  if [ -x "$p" ]; then pass "$f 可执行"; else fail "$f 缺少执行位"; fi
done
# live-recorder 是 ELF 二进制，Windows 文件系统上 chmod 对它无效（Git Bash 限制），
# 因此不检查文件系统执行位，改为确认 start.sh 里有 chmod 兜底——解压丢失执行位时
# 由启动脚本补上，这是项目一直采用的方式。
if [ -f "$TARGET/live-recorder" ]; then
  if grep -q 'chmod +x live-recorder' "$TARGET/start.sh" 2>/dev/null; then
    pass "live-recorder 存在，且 start.sh 有 chmod 兜底"
  else
    fail "start.sh 缺少 chmod +x live-recorder 兜底"
  fi
fi

echo "== 4) 不得包含测试残留 =="
leftover=$(find "$TARGET" \( -name '*.lock' -o -name '.snap*' -o -name '.record.log*' \
  -o -name '.hls-init' -o -name '*.part' -o -name '.concat-*' \) 2>/dev/null | head -5)
[ -z "$leftover" ] && pass "无锁/快照/日志残留" || fail "发现残留: $leftover"
for d in logs recordings; do
  [ -d "$TARGET/$d" ] && fail "包含运行期目录 $d/" || true
done

echo "== 5) 必需文件 =="
for f in live-recorder server/rooms.json web/dist/index.html 版本说明.txt; do
  [ -f "$TARGET/$f" ] && pass "$f 存在" || fail "$f 缺失"
done

echo "== 6) rooms.json 是合法 JSON 且含房间 =="
if python -c "
import io,json,sys
j=json.load(io.open(sys.argv[1],encoding='utf-8'))
assert isinstance(j.get('rooms'), list), 'rooms 必须是数组'
sys.exit(0 if j['rooms'] else 3)
" "$TARGET/server/rooms.json" 2>/dev/null; then
  pass "rooms.json 合法且含房间"
else
  rc=$?
  if [ "$rc" = "3" ]; then fail "rooms.json 的 rooms 为空"; else fail "rooms.json 不是合法 JSON"; fi
fi

echo ""
if [ "$FAIL" = "0" ]; then
  echo "全部通过，可以打包。"
  exit 0
fi
echo "存在不通过项，请修正后再打包。" >&2
exit 1
