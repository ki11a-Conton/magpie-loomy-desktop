# Changelog

本项目遵循 [Semantic Versioning](https://semver.org/)。

## 0.4.0 — 2026-12-22（把“还没做到”尽量做掉）

- **修复真实模型目录归一化（重要）**：真实 `/desktop/models` 行没有 `outputTypes/inputTypes`，插件此前把真实 12 个模型全部误归为 chat、丢失倍率与价格。现在按 `capabilities.output_modalities/input_modalities` 分类，读取 `display_multiplier`（倍率）、`token_pricing`、`image_pricing.points_per_image`、`capabilities.reasoning/function_calling/vision`、`reasoning_efforts`；真实账号验证：6 chat / 3 image / 3 video、倍率 1/2/0.5/0.8、图片价格 110/150/185、`spark-x2.6` 无档位、`deepseek` 档位/vision 正确。
- **新增 `POST /api/v1/images/edits`**：multipart 原样转发（保留 boundary；桌面字段 `model,prompt,n=1,image|image[]`，purpose `image_edit`，profile images：无 Kernel/Request-Id/traceparent），也支持 JSON 归一；`readIncomingRequest` 保留原始字节；保留上游 400 语义。**真机**：`Hy-Image-3.5-preview`/`doubao-seedream-5-lite` 400 `model_operation_unsupported`（0 分）；**`doubao-seedream-5.5` 经插件 200（185 分、11.8s）**。
- **新增 `POST /api/v1/videos/{id}/cancel`**：profile videos-get（仅 Authorization + Client，无证据/Kernel/traceparent），OpenAI 风格映射；真实视频创建仍因成本不明确未调用（0 分）。
- **安装归因**：新增 `src/attribution.mjs`（Windows `%ProgramData%\Loomy\installer-filename-v2` UTF-16LE、mac `~/Downloads` 最新 7 天 dmg）；登录候选顺序改为 `deviceId+attribution → deviceId → attribution+base → base → without`（400 `INVALID_REQUEST/INVALID_PARAM` 才回退）；本机普通安装无 CH/VID → `attributionUsed:false`；`LOOMY_EXE` / `LOOMY_MAC_DOWNLOAD_SCAN` 控制。
- **登录种子 acceptLogin（best-effort）**：`startDesktopLogin` 解析 `deviceEvidence:{version:1, requestId}` 并校验等于登录 requestId/43 位；auto/paste 登录成功后后台调用 `EvidenceManager.acceptLogin`（不重新 requests、不开浏览器、失败静默）；Cookie 粘贴不接。真实探针：未登录前 result 409 `DEVICE_EVIDENCE_EXPIRED`；`/auth/desktop/complete` 伪造 43 位 → 409 `DESKTOP_LOGIN_EXPIRED`、非法 → 400 `INVALID_REQUEST`；授权页已登录会隐藏采集证据并自动回调（带 Cookie 加载会消费登录请求，未执行；真实登录后的 delivered 仍未验证）。
- **真实 429 探测**：20 并发 `spark-x2.6` 20/20 成功；30 并发 20×200 + 10×429（快速拒绝，无 Retry-After/x-ratelimit 头，`error.code=429/type=rate_limit_error/模型服务当前繁忙`）；插件识别/映射正确，limiter 64→35；阈值线索并发≈20 或短窗口≈40 次；实扣 34 分（40 个成功 usage 合计 40，6 个未入账）。建议可用 `LOOMY_DESKTOP_MAX_CONCURRENCY=20` 避免触发。
- **测试**：新增 `attribution.test.mjs`（7）与 headers 的 edits/cancel 等；`bun test` **91 pass / 0 fail / 638 expect / 6 files**。
- **真实消费**：本轮 295 分图片（生成 110 + 改图 185）+ 限流探测 34 分；daily 4995→4666，permanent 11555 不变。
- **仍未做到**：真实视频创建/轮询/下载（成本不明确）、fresh/撤回账号 403 consent 与交互式同意页、真实登录成功路径（completionToken/complete/acceptLogin delivered）、工作区 Chromium h2、`<turn_context>`（有意不做）、真实 Geetest、安装归因 CH/VID 真机（仅合成 marker 测试）。

## 0.3.0 — 2026-12-22（深挖升级）

四个并行子代理深挖后落地（报告在仓库外 `loomy-re/evidence/`）：

- **traceparent native mark（纯 JS 复刻）**：还原 Loomy 2.0.2 `loomy-native.node` 的 mark 算法与 key（版本绑定 2.0.2）；与 native 43/43 对拍 + 真实抓包 `af54bce8` 一致。`src/client-mark.mjs` 仅对 chat 签名（body 前 64KiB 摘要、session 哈希、响应 Date 校正分钟），失败/版本不符回退普通 traceparent；`LOOMY_DESKTOP_CLIENT_MARK=0` 关闭。真实账号 chat 200，mark 与 JS 复算、native helper 三方一致。
- **设备证据 silent 首试**：`src/evidence.mjs` 重写为桌面状态机——`requests {silent:true}` + 无头/隐藏 Chrome（`src/evidence-window.mjs`，独立临时 profile、不注入 Cookie、不点按钮、30s 窗口）→ delivered → complete；已同意账号真实 5.6–7.9s 拿到 token（287–311 字符）。`headersForGrant`（奖励路径，等 12s）、后台 `kick` 预热、403 同意冷却 30min、退避 15s..600s、4 次轮询失败、429 Retry-After、TTL≤1680s、`lead=min(3+rand·3min, 剩余/2)`、单调时钟/漂移/身份绑定、URL 严格校验；仅 POST+`MODEL_EVIDENCE_PATHS` 附证据；超时按桌面修正为 silent 60s / foreground 300s / login 120s。
- **全客户端表面审计落地**：端点头 profile（chat/images/videos-create/videos-get）；移除图片/视频上的聊天专属 Kernel/Request-Id/traceparent/TurnId，移除不存在的 `video_generate` 与视频 Device-ID，视频 GET 仅 Authorization+Client；图片 body 归一 `{model,prompt,n:1,image?}` 且 Content-Type `application/json`；证据头仅 POST+gU；限流识别扩展 `RATE_LIMIT_RPM/TPM/CONCURRENCY/DAILY`、`ACCOUNT_RATE_LIMITED`、`REQUEST_BUDGET` 与中文文案（200/401/403 信封）；`loomy_auto` 上限对齐（prev 500、attachments 16×128 字符串）；`deviceId/loomyId/loomy_id` fallback；`model-session` 无 Origin；device-evidence 带 Origin、无 X-Loomy-Client；`authorizeUrl` 严格 query；`completionToken` → `/auth/desktop/complete`（3 次/500ms）。
- **Node sidecar 模型传输（可选，默认 auto）**：`src/sidecar-client.mjs` + `src/sidecar-server.mjs`，仅模型网关请求经本机 Node（Node 24 + undici 7.21 时）发出，TLS/JA3/HTTP1.1/头顺序与桌面 Node fetch 一致；懒启动 ~80ms、空闲 5min、SSE/取消/429/代理/重启/回退 Bun；`LOOMY_DESKTOP_MODEL_TRANSPORT=auto|bun|node`、`LOOMY_DESKTOP_NODE` 控制。真实账号 chat 200（ready 79–83ms，fallbacks=0）。
- **新增测试**：`mark.test.mjs`（4）、`sidecar.test.mjs`（2）、`headers.test.mjs` 扩到 16、以及证据状态机/签到/登录/限流/形状等；`bun test` **80 pass / 0 fail / 549 expect / 5 files**。
- **真实账号复测（2026-12-22）**：auth/model-session（无 Origin）、login deviceId+authorizeUrl 严格校验、silent 证据 5.8–7.6s、带证据 token 的 sidecar chat 200、mark 三方一致、积分正常。
- **仍未做到**：workspace 仍是 Bun BoringSSL+h1.1（桌面 Chromium 预期 h2）；`/images/edits`、`acceptLogin` 登录种子、安装归因、`<turn_context>` 未实现；真实图片/视频生成、真实 403 consent、真实 429/极验未触发。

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
