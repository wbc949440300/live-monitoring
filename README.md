# 直播间爬取与录制 · Web 监控台

左侧为监控列表（可增删房间）与爬取的实时直播间画面瓦片；右侧为房间直播画面 + 录制时间流
（录制分段进度条，每段最长 1 小时 + 录制区间明细 + 录制文件清单），点击时间流任意位置即可定位回放对应分段。
有多个录制日期时，时间流右上角可以切换日期；查看历史日期时不会自动跟随直播。

后端统一为 **TypeScript/Node（server-node/，唯一维护实现）**。
原 Python 版已归档到 `legacy/python-server/`，仅作历史参考，不再维护、不随发布包分发；
`server/` 目录现在只保存 Node 版共用的房间配置。

## 目录结构

```
直播间爬取和录制/
├─ server/                 # Node 版运行时配置（rooms.json / rooms.example.json）
├─ legacy/python-server/   # Python 版历史归档（不维护，不用于部署）
├─ server-node/            # TypeScript/Node 版（唯一维护实现，零运行时依赖）
│  ├─ src/                 #   main / douyin / recorder / hourly / timeline / retention / ffmpeg / config
│  ├─ dist/                #   tsc 构建产物（node dist/main.js 直接运行）
│  ├─ test/                #   node:test 测试（路径、快照、时间流、看门狗、保留清理）
│  └─ package.json         #   devDependencies 仅 typescript 与 @types/node
├─ web/                    # Vue3 + Vite + Element Plus 前端
│  └─ dist/                # 构建产物（由后端静态托管）
└─ 验收截图*.png
```

## 快速开始（Windows / Node 版）

```bat
:: 前置：Node.js >= 20、ffmpeg 在 PATH（或设 LIVE_MONITOR_FFMPEG 指向 ffmpeg.exe）
cd server-node
npm install       :: 首次（若 npm 不在 PATH，请使用其完整路径）
npm run build     :: tsc 编译到 dist/
set PORT=8765 && node dist\main.js
:: 打开 http://127.0.0.1:8765/（服务同时托管前端构建产物 web/dist）
```

前端开发模式（可选）：

```bat
cd web
npm install && npm run dev   :: http://localhost:5173，/api 代理到 8765
npm run build                :: 产物写入 web/dist
```

Vite 代理保留浏览器原始 Host（`changeOrigin: false`），以配合后端写操作的 Origin 校验；
如果前端独立部署在其它 Origin，需要把该 Origin 加入 `LIVE_MONITOR_CORS_ORIGINS`。

本地后端测试（需要 ffmpeg 才能验证首次快照）：

```bat
cd server-node
npm test
```

测试覆盖路径穿越拦截、首次快照、时间流断流切段和看门狗启动宽限期。

## Linux Ubuntu 部署

```bash
# 1. 依赖（Node 20+/22 LTS 与 ffmpeg）
sudo apt update && sudo apt install -y curl ffmpeg
curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
sudo apt install -y nodejs

# 2. 上传项目目录，并在项目目录构建（建议使用专用用户，不要用 sudo npm）
cd /opt/live-monitor/server-node
npm ci && npm run build
cd ../web && npm ci && npm run build

# 3. 试运行（建议先用 systemd 托管）
PORT=8765 LIVE_MONITOR_FFMPEG=/usr/bin/ffmpeg TZ=Asia/Shanghai node dist/main.js
```

systemd 服务单元 `/etc/systemd/system/live-monitor.service`：

```ini
[Unit]
Description=Live Monitor (record + proxy)
After=network-online.target

[Service]
WorkingDirectory=/opt/live-monitor/server-node
ExecStart=/usr/bin/node dist/main.js
Environment=PORT=8765
Environment=TZ=Asia/Shanghai
Environment=LIVE_MONITOR_FFMPEG=/usr/bin/ffmpeg
Environment=RECORDINGS_ROOT=/opt/live-monitor/recordings
# 需要从局域网访问时再启用下面两项；令牌可用 `openssl rand -hex 24` 生成
# Environment=HOST=0.0.0.0
# Environment=LIVE_MONITOR_TOKEN=替换为随机长令牌
# 直接 HTTPS（不经过反代）时配置证书，并强制 HTTPS
# Environment=LIVE_MONITOR_TLS_CERT=/opt/live-monitor/certs/fullchain.pem
# Environment=LIVE_MONITOR_TLS_KEY=/opt/live-monitor/certs/privkey.pem
# Environment=LIVE_MONITOR_REQUIRE_HTTPS=1
Restart=always
RestartSec=3

[Install]
WantedBy=multi-user.target
```

```bash
sudo systemctl daemon-reload && sudo systemctl enable --now live-monitor
sudo ufw allow 8765/tcp   :: 仅当设置了 HOST=0.0.0.0 时才需要放行
```

**时区很重要**：录制分段以本地时间命名（YYYYMMDD-HHMMSS.mp4），务必让服务时区为
Asia/Shanghai（systemd 单元里的 `Environment=TZ=...`），否则文件名与时间流会偏 8 小时。

## 配置房间与路径

- 实例锁：同一安装目录（保护 `rooms.json` 配置）和同一录制根目录（保护整时合并）
  各只允许一个服务进程。重复启动会直接退出并提示正在运行的 PID；进程异常退出后，
  PID 不存在会立即接管，心跳超过 5 分钟也会视为陈旧锁接管。锁目录为
  `server/.instance.lock` 与 `{录制根目录}/.live-monitor.lock`，运行期间不要手动删除
- 监控房间：页面“监控列表 → ＋添加房间”粘贴直播间号或链接即可（后端真实探测，
  仅接受真实存在的抖音直播间；删除同步停止录制）。配置持久化在 `server-node/../server/rooms.json`
- 录制存放路径：页面时间流卡片底部“录制存放路径”输入绝对路径保存，立即生效
  （录制器原地切换继续录制，历史文件保留在原路径）；也可用环境变量 `RECORDINGS_ROOT` 指定。
  设置页会显示当前路径来源；`RECORDINGS_ROOT` 优先级最高，存在时界面修改只在本次运行生效，
  重启后仍使用环境变量。点“恢复默认”或清空后保存会删除 `rooms.json` 中的 `recordings_root`，
  然后回落到环境变量或默认路径。`recordings_root` 为空时默认使用项目内 `recordings/`。
  Windows 上不再自动探测开发机的 `F:\project\modality-live-monitor-core`；如需沿用旧核心，
  请显式设置 `LIVE_MONITOR_CORE` 或 `RECORDINGS_ROOT`
- 整合区间：页面"整合区间"下拉选择归并粒度（10 分钟~24 小时，默认 1 小时）。
  修改后从下一个整合区段生效，已合并文件保持不变；也可用 rooms.json 顶层 `merge_minutes` 配置
- 录制保留（可选）：设置页可配置 `retention_days`（保留天数，0=不清理，默认 0）和
  `min_free_gb`（最低剩余空间 GB，0=不限制，默认 0）。过期清理优先按录像起始时间
  （文件名/`meta.start_ms`）判断，文件名没有时间时回退 mtime，因此复制进来的旧录像
  不会因为新 mtime 而延迟清理；最多每小时执行一次。剩余空间低于阈值时，后台按录像时间
  从旧到新删除 `hourly/` 与 `parts/` 归档，清到阈值上方约 10%，仍不足则暂停录制，
  空间恢复后自动继续；不会删除当前顶层分段、锁文件和未知文件
- rooms.json 顶层可调：`poll_interval_s`(12) / `segment_seconds`(10) / `record_default`(true)；
  单房间 `"record": false` 可关闭录制
- 可选 `LIVE_MONITOR_DOUYIN_COOKIE`：风控页命中时注入登录 Cookie
- 可选 `LIVE_MONITOR_CORS_ORIGINS`：允许跨域的前端 Origin，逗号分隔；默认不发送 CORS 头
  （页面由本服务托管时无需配置，Vite 开发代理也不需要）
- 可选 `LIVE_MONITOR_PROBE_CONCURRENCY`：同时探测房间数（1~8，默认 3）；
  同一房间的并发探测会自动去重
- 写操作会校验来源：带 `Origin` 的 POST/DELETE 必须同源或位于 CORS 白名单；
  `POST /api/rooms` 与 `POST /api/settings` 还必须使用 `application/json`。
  反向代理请设置 `LIVE_MONITOR_TRUST_PROXY=1` 并保留 Host 或传 `X-Forwarded-Host`，
  否则同源判断会失败（也可把外部 Origin 加入白名单）
- 访问令牌 `LIVE_MONITOR_TOKEN`：
  - 默认只监听 `127.0.0.1`，可不设置；一旦 `HOST` 不是回环地址（如 `0.0.0.0` 或局域网 IP），
    必须设置，否则服务拒绝启动，避免无鉴权暴露录像、配置和删除接口
  - 设置后浏览器首次访问会进入登录页；登录成功只写入随机会话 Cookie
    （默认 7 天，HttpOnly/SameSite=Lax），长期令牌不会写入浏览器 Cookie；
    HLS、快照和视频请求会自动携带。右上角“退出”会立即注销当前会话
  - 会话 Cookie 在 HTTPS 下自动加 `Secure`（需 `LIVE_MONITOR_TRUST_PROXY=1` 才能按
    `X-Forwarded-Proto` 判断），也可用 `LIVE_MONITOR_COOKIE_SECURE=1` 强制。
    HTTP 直连无法加密 Cookie，远程访问请放在 HTTPS 反向代理后
  - 不想额外部署反代时，可直接启用 TLS：设置 `LIVE_MONITOR_TLS_CERT`（PEM 证书/全链）
    和 `LIVE_MONITOR_TLS_KEY`（PEM 私钥），有密码时再加 `LIVE_MONITOR_TLS_PASSPHRASE`，
    服务的 `PORT` 将直接提供 HTTPS；HTTPS 响应会带 HSTS（180 天）
  - 设置 `LIVE_MONITOR_REQUIRE_HTTPS=1` 后，非 HTTPS 请求返回 426。放在 HTTPS 反代后时
    还需设置 `LIVE_MONITOR_TRUST_PROXY=1`，由反代传递 `X-Forwarded-Proto: https`；
    既没有直接 TLS、也没有受信反代时，服务会拒绝启动
  - 纯 HTTP 无法从应用层解决链路窃听/会话劫持；上述 TLS 或 HTTPS 反代是唯一可靠方案
  - 登录失败限速：默认同一 IP 15 分钟内失败 5 次后封禁 15 分钟，
    可用 `LIVE_MONITOR_LOGIN_MAX_FAILS`、`LIVE_MONITOR_LOGIN_WINDOW_S`、
    `LIVE_MONITOR_LOGIN_BLOCK_S` 调整；反向代理需 `LIVE_MONITOR_TRUST_PROXY=1`
    才能按真实客户端 IP 限速
  - 会话有效期用 `LIVE_MONITOR_SESSION_HOURS` 调整（默认 168 小时）
  - 脚本/自动化可用 `Authorization: Bearer <token>`；`?token=<token>` 适合首次浏览器打开，
    会换取会话并跳转去掉 URL 中的令牌
  - 更换令牌需重启服务，现有会话同时失效；建议使用至少 16 位随机字符串
- 反向代理对局域网/公网提供服务时必须设置令牌：未启用令牌时，检测到代理头
  或非回环 Host 会直接返回 403；`LIVE_MONITOR_TRUST_PROXY=1` 时启动也强制要求令牌
- 公网部署仍建议放在带 TLS 的反向代理后，并限制来源地址

## 数据来源

- 爬取：server-node/src/douyin.ts（移植自旧核心 DouyinAdapter + Flight 协议解析，
  抓取 https://live.douyin.com/<rid> 页面内嵌数据，解析房间状态/标题/主播/人气/流地址）
- 录制：内置录制器直接调用 ffmpeg 拉流（`-c copy` 零转码），10s 快速分段；
  采集始终为 10s 小分段；按可配置粒度（`merge_minutes`，默认 60 分钟）无损合并为
  `hourly/YYYYMMDD-HHMMSS.mp4`（文件名=区段起点），源 10s 分段归档保留在同目录 `parts/` 下备用，meta 记录真实时长与起始时刻
- 录制文件：`{RECORDINGS_ROOT}/{platform}/{rid}/`，页面对应“录制文件清单”可逐个播放/下载；
  清单支持“删除”和“删除全部”硬删除：删除 hourly 成品、对应 meta 与 `parts/` 源分段归档，
  不可恢复；当前正在录制的顶层分段不受影响。尚未合并的顶层 10s 分段可在标题旁
  “清理原始分段”批量删除，服务端会保留最新分段和 60s 内仍有写入的分段。
  删除接口为 `DELETE /api/rooms/{rid}/files`，
  JSON 体 `{"file":"hourly/YYYYMMDD-HHMMSS.mp4"}`、`{"all":true}` 或 `{"raw":true}`

## 内置录制器（低延迟）

把端到端延迟从 1~3 分钟压到约 10~20 秒：

| 环节 | 参数 | 说明 |
| --- | --- | --- |
| 开播发现 | 12s 轮询 | 房间错峰 0.4s；失败退避 5s·3ⁿ（300s 封顶） |
| 拉流录制 | ffmpeg -c copy 直拷 FLV/HLS | 零转码；断流自动重连；备用线路自动切换 |
| 分段落盘 | 10s 一段 | 文件名=真实开始时刻；frag mp4 可边录边读 |
| 看门狗 | 分片 30s 无更新 / 文件名 90s 未前进 | 拉流卡死或时间戳异常时自愈；异常大分段不参与合并 |
| 录制日志 | `.record.log` 上限 20MB | 启动时轮转为 `.1`；运行中超过上限停止写入但继续排空管道；ffmpeg 关闭周期进度输出 |
| 前端跟随 | 5s 轮询 + HLS 直播流 | 播放头贴边自动跟随；画面瓦片直接播录制流（延迟约 10~15s） |
| 锁共存 | 75s 新鲜外部锁让路 | 陈旧/死进程锁立即接管，重启不断录 |

## API（响应统一包裹 {code,message,data,timestamp}；下表以 Node 版为准）

启用 `LIVE_MONITOR_TOKEN` 后，除 `POST /api/login`、`POST /api/logout` 外，所有 API 与静态资源都需要有效会话 Cookie、
`Authorization: Bearer <token>` 或 `?token=<token>`。

| 接口 | 说明 |
| --- | --- |
| POST /api/login | 用访问令牌换取随机会话 Cookie（登录失败按 IP 限速） |
| POST /api/logout | 注销当前会话并清除 Cookie |
| GET /api/auth | 当前连接是否启用了访问令牌（供前端显示退出按钮） |
| GET /api/health | 存活 + 爬取可用性 + 录制器状态（recorder.rooms） |
| GET /api/rooms | 监控房间列表（探测缓存 30s） |
| POST /api/rooms | 添加房间（支持粘贴完整直播间链接；真实探测校验） |
| DELETE /api/rooms/{rid} | 移除房间并停止其录制 |
| GET /api/discover | 爬取到的直播间（有录制文件 + 配置房间，实时画面瓦片数据源） |
| GET /api/rooms/{rid}/timeline?date=YYYYMMDD | 时间流（available_dates/sessions/segments/markers/live_url） |
| GET /api/rooms/{rid}/snapshot | 最新画面 JPEG（10s 瓦片刷新，失败自动退回上一帧） |
| GET /api/rooms/{rid}/latest | 最新已完成分段 {file,start_ms}（瓦片追帧） |
| GET /api/rooms/{rid}/live.m3u8 | 滑动窗口 HLS 直播流（最近 6 段，低延迟连续播放） |
| DELETE /api/rooms/{rid}/files | 硬删除录像：`{"file":"hourly/..."}` 单个、`{"all":true}` 全部整合、`{"raw":true}` 清理未合并原始分段 |
| GET/POST /api/settings | 查看/修改录制路径、整合区间、保留天数与最低剩余空间 |
| GET /api/recordings/{rid}/{file} | 分段 mp4 回放（含 hourly/ 子目录；支持 HEAD/Range） |
| POST /api/rooms/{rid}/clip | 手动切片标记（预留持久化） |

## 时间流约定

- 分段：按会话起点切段，每段最长 1 小时（不是按整点对齐）；紫色覆盖=已录制，斜纹=断流未录制
- 时段（session）：相邻分段间隔 >180s 视为断流，切分时段并打“断流”标记
- 分段（segment）：文件名即起始时刻；整时合并文件按 meta.start_ms 真实定位
- 标记（marker）：开始录制/断流/高峰/手动切片；下方“录制区间明细”逐行列出起止时间，点击定位
