# 单文件可执行打包说明（amd64）

服务端可打包为免安装 Node 的单文件可执行程序（Node SEA 方案），Windows / Linux 双平台。

## 前置条件
- Node.js >= 24（本机 `node -v` 验证过 v24.21.0）
- esbuild（复用 `web/node_modules` 里的即可）
- postject（注入工具，npx 自动拉取）

## 步骤

```bash
cd server-node
npm run build                                   # 1. tsc 编译到 dist/（源码运行方式）

# 2. esbuild 打成单文件 CJS bundle
node ../web/node_modules/esbuild/bin/esbuild src/main.ts \
     --bundle --platform=node --format=cjs \
     --outfile=pack/server.cjs --log-level=warning

# 3. 生成 SEA blob（配置在 pack/sea-config.json）
cd pack && node --experimental-sea-config sea-config.json && cd ..

# 4a. Windows：复制 node.exe 外壳后注入
cp <node安装目录>/node.exe "直播间爬取与录制.exe"
npx -y postject "直播间爬取与录制.exe" NODE_SEA_BLOB pack/sea.blob \
     --sentinel-fuse NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2

# 4b. Linux：从 nodejs.org 下载对应版本 linux-x64 运行时后注入
curl -LO https://nodejs.org/dist/v24.21.0/node-v24.21.0-linux-x64.tar.xz
tar -xf node-v24.21.0-linux-x64.tar.xz node-v24.21.0-linux-x64/bin/node
cp node-v24.21.0-linux-x64/bin/node live-recorder
npx -y postject live-recorder NODE_SEA_BLOB pack/sea.blob \
     --sentinel-fuse NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2
```

## 打包后目录结构（两平台一致）

```
<包目录>/
  直播间爬取与录制.exe 或 live-recorder   # SEA 单文件服务端
  web/dist/                              # 前端产物（服务端自动托管）
  server/rooms.example.json              # 房间配置模板（复制为 rooms.json 生效）
  ffmpeg/ffmpeg.exe|ffmpeg               # 可选：录制依赖，缺省回退系统 PATH
```

单文件运行时资源目录 = 可执行文件所在目录（`src/config.ts` 的 `APP_DIR` 已做 SEA 适配）。

## Linux 运行与打包注意

- 启动脚本/systemd 单元必须设置 `TZ=Asia/Shanghai`，否则录制文件名和合并区段会按服务器本地时区（常见是 UTC）命名。
- `HOST` 不是 `127.0.0.1`/`::1`/`localhost` 时，必须设置 `LIVE_MONITOR_TOKEN`；新版本会拒绝无令牌的非回环监听。
- 打包时同步更新 release 内的 `start.sh`、systemd 示例和运行说明，不要直接复用旧包里的脚本与文档。

## 鉴权与反向代理部署

- 登录成功后浏览器只保存随机 `lm_session` 会话 Cookie，长期令牌不写入 Cookie；右上角“退出”会注销会话。
- 未设置 `LIVE_MONITOR_TOKEN` 时只允许本机直连；检测到 `X-Forwarded-*`/`X-Real-IP` 等代理头或非回环 Host 会返回 403，因此反向代理必须配置令牌。
- 反向代理需要真实客户端 IP、`X-Forwarded-Proto` 判断 HTTPS 时，设置 `LIVE_MONITOR_TRUST_PROXY=1`（此时启动强制要求令牌）；代理需覆盖而不是透传客户端伪造的转发头。
- TLS 在代理终止且代理不发送 `X-Forwarded-Proto` 时，用 `LIVE_MONITOR_COOKIE_SECURE=1` 强制会话 Cookie 加 `Secure`。
- 直接 HTTPS：设置 `LIVE_MONITOR_TLS_CERT`、`LIVE_MONITOR_TLS_KEY`（PEM；私钥有密码时加 `LIVE_MONITOR_TLS_PASSPHRASE`），服务端口直接提供 HTTPS；HTTPS 响应自动带 HSTS。
- `LIVE_MONITOR_REQUIRE_HTTPS=1` 会拒绝非 HTTPS 请求（426）；放在 HTTPS 反代后需同时设置 `LIVE_MONITOR_TRUST_PROXY=1` 并传递 `X-Forwarded-Proto: https`；无直接 TLS 且无受信反代时拒绝启动。
- 证书/私钥文件权限应限制为运行用户可读（Linux 建议 600），打包时不要把私钥放进发布包。
- 登录失败限速默认同一 IP 15 分钟 5 次后封禁 15 分钟，可用 `LIVE_MONITOR_LOGIN_MAX_FAILS`、`LIVE_MONITOR_LOGIN_WINDOW_S`、`LIVE_MONITOR_LOGIN_BLOCK_S` 调整；会话有效期用 `LIVE_MONITOR_SESSION_HOURS`（默认 168 小时）。
- HTTP 直连无法加密 Cookie；对外服务必须使用 HTTPS 反向代理。

## 录像硬删除

- 页面“录制文件”清单每行有“删除”，标题旁有“删除全部”；确认后直接 unlink，不进入回收站。
- 只删除已合并的 `hourly/*.mp4`、对应 `.meta.json` 和 `parts/<stem>/` 源分段归档；当前正在写入的顶层分段不动。
- 接口：`DELETE /api/rooms/{rid}/files`，JSON 体 `{"file":"hourly/..."}` 或 `{"all":true}`；需要正常令牌/Origin 校验。
- 整时合并正在进行（存在 `.part`/`.concat-*` 临时文件）时返回 409，稍后重试。
- 删除会同步刷新文件清单和时间流；操作不可恢复，生产环境务必确认权限与备份策略。

## 实例锁与重复启动

- 同一安装目录和同一录制根目录各只允许一个服务进程，避免两个进程同时写 `rooms.json` 或整时合并文件。
- 锁目录：`server/.instance.lock`（配置）和 `{录制根目录}/.live-monitor.lock`（录制）；重复启动会退出并提示占用 PID。
- 异常退出后 PID 不存在会立即接管；跨机共享录制目录时按心跳判断，超过 5 分钟视为陈旧锁。
- systemd 只配置一个服务单元；不要在服务运行时再手动启动同一份程序。运行期间不要删除锁目录。
