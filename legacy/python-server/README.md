# Python 版（历史归档）

本目录保存的是旧版 FastAPI 实现，仅用于历史参考，**不再维护，也不建议部署**。

- 已被 `server-node/` 的 TypeScript/Node 版取代。
- 不包含 Node 版后续的路径安全、访问令牌、Origin/CSRF 校验、保留策略、看门狗、HLS 回退等修复。
- 默认依赖开发机上的旧核心 `F:\project\modality-live-monitor-core`，缺少独立依赖清单，不能作为独立部署包。
- `server/` 目录现在只保留 Node 版共用的 `rooms.json` 和 `rooms.example.json`。
- 当前生产/迁移请使用 README 的 Node 版启动方式。

如需运行这些历史文件，请自行准备 FastAPI/uvicorn/httpx 和旧核心环境；不要将其暴露到网络。
