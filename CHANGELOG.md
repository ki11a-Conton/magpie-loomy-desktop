# Changelog

本项目遵循 [Semantic Versioning](https://semver.org/)。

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
