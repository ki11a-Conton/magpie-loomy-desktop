# Changelog

本项目遵循 [Semantic Versioning](https://semver.org/)。

## 0.2.0 — 2026-12-22

反风控线上头 / 字段级对齐升级（基于真实桌面端网络栈实测 + 真实账号复测）：

- **两套线上默认头**（`src/desktop-headers.mjs`）：
  - 模型请求显式补齐 Node/undici 默认头：`User-Agent: node`、`Accept: */*`、`Accept-Language: *`、`Sec-Fetch-Mode: cors`、`Accept-Encoding: gzip, deflate`（覆盖 Bun 默认的 `Bun/1.5.0` 等）。
  - 工作区 / 登录 / 模型目录 / 设备证据改为 Chromium 风格：Loomy UA（`… Loomy/2.0.2 Chrome/144.0.7559.236 Electron/40.8.2 …`）、`Accept-Language: zh-CN`、`Accept-Encoding: gzip, deflate, br, zstd`、`Sec-Fetch-Site: none` / `Sec-Fetch-Mode: no-cors` / `Sec-Fetch-Dest: empty`。
  - 模型请求不再用 `Accept: text/event-stream`/`application/json`（真实桌面端为 `*/*`）；视频重定向下载 / 网关余额兜底也补齐头。
- **模型目录顺序**：改为桌面端一致的 `/api/v1/desktop/models`（`Accept: application/json` + Bearer，无 `token` 头）优先，失败才回退 `/models`。
- **chat body**：`max_tokens` 归一成 `max_completion_tokens`（桌面端字段），不再发送 `max_tokens`。
- **登录**：`/api/auth/desktop/requests` 优先带机器设备 ID（`desktop-machine-<sha256("loomy-device:"+MachineGuid)[:32]>`，与桌面端同算法，Windows 读取注册表 MachineGuid；`LOOMY_MACHINE_ID_DISABLED=true` 可关）；服务端 400 `INVALID_REQUEST` 时按 带 deviceId → 不带 → 不带 deviceEvidence 回退。
- **测试**：新增 `headers.test.mjs`（线上头配置、MachineGuid 派生、登录 deviceId 回退、工作区/模型请求头与字段）；`bun test` 61 pass / 0 fail / 384 expect。
- **真实账号验证（2026-12-22）**：`/desktop/models` 仅 Bearer 成功（12 个模型）；登录请求 `deviceIdUsed=true`；`spark-x2.6` 流式 200「你好」且 body/头为新格式；Bun 1.5.0 运行时复测通过。
- 仍然无法复刻：`traceparent` native mark、Bun 的 TLS/JA3 指纹、请求头顺序/大小写、桌面端安装归因字段、`<turn_context>` 注入（详见 README 与 docs/VALIDATION.md）。

## 0.1.0 — 2026-12-21

首个公开版本（GitHub 发布）。

- Loomy Agent（讯飞 Loomy 桌面端 2.0.2）magpie / OpenCode 供应商插件，provider id `loomy-desktop`。
- 三种登录方式：浏览器登录自动捕捉 / 粘贴回调令牌 / 粘贴 `loomy_web_session` Cookie。
- 反代全部官方模型：chat（SSE 透传、`points_consumed → usage.credit`、推理档位）、images、videos（创建/查询/内容）。
- 动态模型目录：`/api/v1/models` → `/api/v1/desktop/models` → 兜底列表；按真实 capabilities 归一化（含 Seedance 视频模型修正）。
- 积分显示：每日 / 永久 / 全部总积分三窗口；网关余额兜底。
- 签到：magpie 每日自动签到 + 账号卡片手动签到；极验 Geetest v4 本地验证页；奖励验证头重放。
- 设备证据（腾讯图灵盾）：`requests → 浏览器页面同意 → result → complete`；有效期内附带 `X-Loomy-Device-Token` / `X-Loomy-Risk-Authorized`。
- 反风控：按真实桌面端抓包对齐请求头/请求体（marked client、kernel、request-id、device-id/token、ChatId/TurnId/MsgId、traceparent、stream_options/store/loomy_auto 等）。
- 提示词清洗：系统消息第三方编码代理身份句中性化、品牌名清理、零宽/控制字符清理、chat body 白名单、空 tools 删除。
- 自适应限流（每账号 `AdaptiveLimiter`）：429/限流信封时冷却 + 并发减半 + 间隔加倍 + 排队，成功后恢复；5xx/408/网络错误有界重试；最终 429 + `Retry-After`。
- 请求体约 3 MiB 上限：主动 413（`loomy_body_too_large`）+ 误导性 400 改写 413；工作区只读接口 429/5xx 重试。
- 测试：`bun test` 54 pass / 0 fail；真实账号、真实桌面端抓包、宿主级 mock 全链路、模型指纹检测（`deepseek-v4.1-flash-1214` Top-1 97.24%）验证见 [docs/VALIDATION.md](docs/VALIDATION.md)。
