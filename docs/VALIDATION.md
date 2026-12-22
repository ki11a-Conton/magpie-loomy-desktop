# 验证记录（2026-12-21/22）

> 验证环境：Windows、magpie 0.1.6652、Bun 1.5.0、Chrome 159、系统 Node 24.14.0/undici 7.21；真实 Loomy 桌面端 2.0.2 账号（该账号已登录桌面端；手机号/ID 不在仓库中出现）。
> 上游接口、模型与规则会变化；以下结果只代表 2026-12-21/22 的实测。

## 1. 自动化测试

```powershell
bun test
# 91 pass / 0 fail / 638 expect() calls，6 个测试文件（index / limiter / headers / mark / sidecar / attribution）
```

覆盖：插件形状/`config`、提示词清洗（身份句/品牌名/零宽/白名单/tools/auto `loomy_auto`）、桌面登录协议（PKCE/回调/换 Cookie）、积分摘要与三个窗口、
自动/手动签到（含本地 Geetest 页全流程仿真）、设备证据（请求→浏览器→轮询→complete→缓存/过期）、模型目录（`/models`、`/desktop/models`、兜底、真实
capabilities 形态、video/image 分类）、反代（chat SSE + `points_consumed→credit`、401 续期、100002 登录失效、images、videos、404）、
自适应限流（429/限流信封/Retry-After/并发减半与恢复/排队/Abort）、工作区 GET 重试、请求体 3 MiB 413 与 400→413 改写、抓包对齐请求头/体。

## 2. 真实账号验证（方式 C：桌面端登录态 Cookie）

- `/api/workspace/auth/me` 正常；`/api/workspace/auth/model-session` 返回 32 字符 session（过期约 14 天）；强制续期幂等（同 token / 同过期时间）。
- `points-summary` 真实返回：永久 11555 / 每日 4991（初始）/ 当日已签 5000；网关 `/api/v2/points/records` 同值。发 chat 后每日积分随 `points_consumed` 减少（1 分/次起）。
- `/api/v1/models` 返回 12 个真实模型：6 chat（`spark-x2.6`、`deepseek-v4.1-flash-1214`、`Hy4-Flash`、`GLM-5.3-Flash`、`qwen3.8-flash`、`auto`）
  + 3 image（`doubao-seedream-5.5`、`Hy-Image-3.5-preview`、`doubao-seedream-5-lite`）+ 3 video（`seedance-2-0-fast`、`seedance-2-0`、`seedance-2-5`）。
  据此修复了目录归一化：按 `capabilities.output_modalities` 决定类型（Seedance 视频模型线上 `type` 写成 `chat`）、按 `capabilities.reasoning`/`vision`/`function_calling` 生成能力。
- 真实 chat（插件直连）：`spark-x2.6` 流式 200，返回 reasoning + `content`，SSE 末帧 `usage.points_consumed → usage.credit`。
- 真实 chat（沙箱 magpie 宿主）：`/v1/models` 列出 12 个 `loomy-desktop/*`；`/v1/magpie/quotas` 显示每日/永久/总积分与「立即签到」；`/v1/chat/completions` 返回 200。
- 签到：验证当天已签；`autoCheckin`/`manualCheckin` 如实返回「今日已签到」；`POST points/daily-check-in` 幂等返回 `claimed/5000`（当天未触发极验）。
- 设备证据 API：`requests` 成功返回 `requestId + openUrl`；`result` 初始 `waiting`；`cancel` 成功。打开证据页显示「更新设备安全资料 / 我的目标账号 / 我同意腾讯图灵盾 SDK…」，
  需用户点一次同意；本次未代点并已取消（0.2.0 时状态；0.3.0 已改为 silent 首试 + 无头 Chrome，见 §8.2）。
- 沙箱卸载/清理：测试用的真实账号与临时 Cookie 均已删除（不随仓库发布）。

## 3. 真实桌面端发消息抓包对齐

用 `Loomy.exe --inspect=9229` 在主进程拦截 `fetch`（只记录、不改响应），通过界面发送一条消息，抓到
`POST https://loomyad.xunfei.cn/api/v1/chat/completions`（SSE 200）。抓包显示并已修正：

| 项 | 真实桌面端 | 插件（修复后） |
|---|---|---|
| `x-loomy-client` | `loomy-desktop/2.0.2`（marked） | `loomy-desktop/2.0.2` |
| `x-loomy-kernel` | `pi/1.4.0` | `pi/1.4.0` |
| `x-loomy-request-id` | UUID | UUID（重试复用） |
| `token` 头 | 无 | 无（chat/images/videos） |
| `x-loomy-request-purpose` | chat 无 | chat 无；图片/视频保留 |
| `authorization` | `Bearer <32 位 session>` | 同 |
| `x-loomy-device-id` | `desktop-<uuid>` | 同（读 `~/.loomy/device-id`） |
| `x-loomy-device-token` / `x-loomy-risk-authorized` | 有（`v2:…` / `true`） | 仅在设备证据采集成功后带 |
| `chatid/turnid/msgid/traceparent` | 有 | 有 |

真实 chat body 字段：`model, messages, stream, stream_options:{include_usage:true}, store:false, max_completion_tokens, tools, loomy_auto`；
插件已对齐 `stream_options`、`store:false`，并在 `model:auto` 时从消息补 `loomy_auto:{user_text, prev_user_text, attachments}`。

修正后真实复测：`spark-x2.6` 流式 200（回复「你好」）；`auto` 非流式 200（`loomy_auto` 生效，路由到 `spark-x2.6`）；各扣 1 积分。

**traceparent 的 mark**：真实桌面端 `parent-id` 末 8 位为 native `mark(...)`；已用抓包参数在 Loomy 主进程复现一致（`af54bce8`），但独立 Node/Bun 下
`hasMark=false`、`mark()` 返回空（0.2.0 时状态；0.3.0 已还原算法并纯 JS 实现，见 §8.1）。设备 token 只存在 Loomy 进程内存，`~/.loomy` 里无可复用落盘缓存。

## 4. 自适应限流

- 真实账号（`spark-x2.6`，每次 1 积分）：6 并发 → 6×200（896–2077ms）；15 并发 → 15×200（925–1435ms）；响应只有 `x-trace-id`，无 `Retry-After`/`x-ratelimit-*`。
  未触发 429，**阈值未知**（不能据此说没有限流）。
- 实现：每账号 `AdaptiveLimiter`；正常不设速；429/限流信封时冷却（尊重 `Retry-After`，无则指数退避+抖动）、并发减半、起步间隔加倍、请求排队；连续成功后恢复；超预算返回 429 + `Retry-After`。
- 宿主级验证：mock 前 2 次 chat 返回 `429 + Retry-After: 1`，经真实 magpie 宿主，客户端得到 **200**（总耗时约 2172ms，上游 3 次尝试，间隔约 1s）。
- 请求体 3 MiB 上限：按社区四账号实测边界（约 3,145,477 字节）与主动 413/400→413 处理，未用真实账号打边界。

## 5. 模型指纹检测（magpie-fingerprint v0.5.0）

- 目的：确认 `loomy-desktop/deepseek-v4.1-flash-1214` 是否真是 `deepseek-v4.1-flash-1214`。
- 方法：用已安装的 `magpie-fingerprint` 工作台「外部接口」模式指向沙箱网关（装了本插件 + 真实账号）：`model=loomy-desktop/deepseek-v4.1-flash-1214`、
  `claimedModel=deepseek-v4.1-flash-1214`、chat_completions、3 轮、流式、并行 3。参考库 84 个模型（含 `deepseek-v4.1-flash-1214` / `-1017` / `deepseek-v4.1-flash` 等）。
- 结果：**Top-1 `deepseek-v4.1-flash-1214`，概率 97.24%**；`code: match`、`severity: ok`、`claimedInBank: true`、`responseModelMismatch: false`、`reason: exact_or_alias_match`；
  3 个样本全部 complete/accepted（解析数字 329/309/304，`model_like: true`）；耗时 163.3 秒；用量 input 758 / output 41,067（reasoning 38,875）。
- 排名：`deepseek-v4.1-flash-1214` 97.24%，`deepseek-v4-pro` 1.87%，`deepseek-v4-pro-0813` 0.17%，`deepseek-v4.1-flash-1017` 0.15%，`deepseek-v4.1-flash` 0.11%。
- 消耗：daily 4960 → 4876（84 积分，确认经过真实 Loomy 上游）。
- 说明：这是参考库封闭集合的统计排序，**不是模型身份的确定性证明**；服务端额外量化/微调等黑盒无法排除。

## 6. 线上头 / 字段级对齐升级（2026-12-22）

用真实桌面端与本地回显服务器实测了两种网络栈的实际 wire 头：

- **模型请求**（主进程 Node fetch / undici 7.21）：显式头之外追加 `accept: */*`、`accept-language: *`、`sec-fetch-mode: cors`、`user-agent: node`、`accept-encoding: gzip, deflate`（HTTP/1.1，显式头保留原始大小写/顺序）。
- **工作区 / 登录 / 模型目录 / 设备证据**（Electron `session.fetch` / Chromium 144）：`Sec-Fetch-Site: none`、`Sec-Fetch-Mode: no-cors`、`Sec-Fetch-Dest: empty`、
  `User-Agent: Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Loomy/2.0.2 Chrome/144.0.7559.236 Electron/40.8.2 Safari/537.36`、
  `Accept-Encoding: gzip, deflate, br, zstd`、`Accept-Language: zh-CN`；不显式传 Accept 时没有 `accept` 头；`session.fetch` POST 不自动加 Origin（工作区客户端 `GT` 自己加 `Origin`；登录不加）。
- 真实抓到的 unread-count 请求验证了同一组 Chromium 头与 Cookie（仅 `loomy_web_session`，长度吻合）。

据此升级（`src/desktop-headers.mjs`、`src/machine-id.mjs` + 各客户端）：

- 模型请求显式发送 Node/undici 默认头（覆盖 Bun 默认的 `User-Agent: Bun/1.5.0`、`Accept-Encoding` 与缺失的 `Accept-Language`/`Sec-Fetch-Mode`），Accept 改回 `*/*`（不再发 `text/event-stream`/`application/json`）。
- 工作区 / 登录 / 模型目录 / 设备证据发送 Chromium 风格的 Loomy UA 与默认头（Bun 默认 UA 不再暴露）。
- 模型目录改为先 `/api/v1/desktop/models`（`Accept: application/json` + Bearer，不带 token 头）→ 回退 `/models`。
- chat body 的 `max_tokens` 归一成 `max_completion_tokens`（桌面端字段），不再发 `max_tokens`。
- 登录 `/api/auth/desktop/requests` 优先带机器设备 ID（`desktop-machine-<sha256("loomy-device:"+MachineGuid)[:32]>`，与桌面端同算法；`LOOMY_MACHINE_ID_DISABLED=true` 可关），400 `INVALID_REQUEST` 时按 带 deviceId → 不带 → 不带 deviceEvidence 回退。
- 视频内容重定向下载、网关侧余额兜底也补上相应的 UA 默认头。

真实账号复测（2026-12-22）：

- `buildAuthFromCookie`（Chromium 头）成功；`points-summary` 正常（当日 daily 5000，已签到）。
- `GET /desktop/models`（仅 Bearer + Chromium 头）成功，`source: desktop/models`，12 个模型。
- `startDesktopLogin` 带机器设备 ID 成功（`deviceIdUsed: true`，requestId 43 字符，authorizeUrl 正确）。
- 真实 chat（`spark-x2.6` 流式）：200，SSE `[DONE]` + usage；实际发出头为 `accept: */*`、`accept-encoding: gzip, deflate`、`accept-language: *`、`sec-fetch-mode: cors`、`user-agent: node`、`x-loomy-client: loomy-desktop/2.0.2`、`x-loomy-kernel: pi/1.4.0`、`x-loomy-request-id`、`x-loomy-device-id`、`traceparent`、ChatId/TurnId/MsgId；body 含 `max_completion_tokens: 64`、`stream_options:{include_usage:true}`、`store:false`，无 `max_tokens`；回复「你好」，扣 1 积分（daily 5000→4999）。
- 在 Bun 1.5.0 运行时复测（不消耗积分）：`/desktop/models` 12 个、积分、login `deviceIdUsed=true`、`modelHeaders` 上表头齐全。

**残余差异（无法在 Bun 插件内消除）**：TLS 指纹不同——实测 JA3：Node `d67b094811e5145139d7cea5f014309f`（JA4 `t13d5212h1_b262b3658495_8e6e362c5eac`）、Bun `1523504b38f0fae0d881d4b6554aac1b`（JA4 `t13d1713h1_5b57614c22b0_cede769a2fb3`），均 HTTP/1.1；Bun fetch 会按名称排序请求头。
桌面端自身也同时用 Node 与 Chromium 两套 TLS 栈，所以服务器无法要求单一 JA3，但 Bun 的 TLS 指纹仍是可识别的差异。

## 7. 未验证 / 已知限制（持续更新）

- 真实 429 的触发阈值与形态（0.4.0 已在 20/30 并发实测；21–29 并发与精确阈值未定，默认重试恢复路径未真机验证）；真实图片/视频生成（**0.4.0 已真机验证图片生成与 `doubao-seedream-5.5` 改图；其他图片模型改图 400；视频真实创建/轮询/下载未调用**）；未签到当天的真实签到与真实极验；
- 设备证据：已同意账号的 silent 无头采集已真机跑通；**从未同意/已撤回账号的 403 响应体、交互式同意页未真实触发**；登录种子 `acceptLogin` 已接线并经登录前探针（result 409 EXPIRED）与 mock 测试，真实登录后 delivered/skipped 未验证；
- 工作区/登录/目录/证据的 TLS/HTTP 版本（Bun BoringSSL + h1.1，桌面 Chromium 预期 h2；工区 h1.1 实测可用）；模型侧 Node sidecar 仅在系统 Node 24 + undici 7.21 时自动启用；
- 请求头顺序/大小写：模型经 sidecar 时与 Node 一致；workspace 仍 Bun 排序；安装归因已实现（合成 marker 单测），本机普通安装无 CH/VID → 真实 `attributionUsed:false`；
- chat body 未注入桌面端 harness 的 `<turn_context>`（有意不做）；Anthropic `/messages` 未支持；`/images/edits` 已支持并真机成功（multipart 原样转发，未重写 mask 等字段）；
- 浏览器登录方式 A/B 的真实交互；`completionToken` 真实响应与 `/auth/desktop/complete` 成功路径；`deviceEvidence` 登录种子真实登录后行为；
- 极验/风控长期行为与封号风险；`client-features`/analytics 不复刻（无风控消费方/未随包分发）。

## 8. 深挖升级（0.3.0，2026-12-22，4 个子代理）

四个并行子代理报告在仓库外 `loomy-re/evidence/`：`native-mark-deep-dive.md`、`device-evidence-deep-dive.md`、`client-surface-audit.md`、`transport-fidelity-audit.md`；汇总 `deep-dive-v0.3.0.md`。

### 8.1 native mark 还原（已实现）

- 算法：`K = 2aa2990d…`（2.0.2 内嵌，从 `.rdata` 表派生）；`H1 = HMAC-SHA256(K, ASCII(sessionHash64))`；
  `M = "lm1\n"+minute+"\n"+METHOD+"\n"+PATH+"\n"+DIGEST+"\n"+RANDOM8`；`mark = hex(HMAC-SHA256(H1, M)[0:4])`。
- 门控：`hasMark('2.0.2')` 要求进程镜像名 `Loomy.exe` + `.node` 位于 `<exe目录>\resources\native\win32-x64\loomy-native.node`；无签名/环境变量/runtime 文件条件。
  因此 `ELECTRON_RUN_AS_NODE=1 E:\loomy\Loomy.exe helper` 可调真实 native。
- 验证：与 native **43/43** 一致（3 固定 + 40 随机）；真实抓包 `af54bce8` 复现；纯 JS 在 Node/Bun 通过；`mark.test.mjs` 4 个测试。
- 插件实现：`src/client-mark.mjs`；仅 chat 请求带 mark；用 body 前 64KiB 摘要、session 哈希、响应 Date 校正分钟；`LOOMY_DESKTOP_CLIENT_MARK=0` 可关。
- 真实账号：chat 发出 `traceparent: 00-<traceId>-<random8><mark>`，mark 与 JS 复算、`Loomy.exe` Node 模式 native helper 三方一致（例如 `0a106797`、`1d48833c`、`42b9975a`），请求 200。服务端是否校验 mark 未知。

### 8.2 设备证据 silent 首试（已实现）

- 真实实验：`requests {silent:true}` 不开页面 → 12s 一直 `waiting`；**silent:true + 无头 Chrome（全新临时 profile、无 Cookie、不点按钮）加载 openUrl → 4.3–7.7s `waiting→collecting→delivered`**，token `v2:` 287/307/311 字符，`remainingMs≈1672–1676s`，`complete→completed`。
- 页面文案「设备资料已提交」；silent 模式无同意按钮（已同意账号的后台更新通道）。普通（非 silent）页面才展示同意按钮。
- 插件 `src/evidence.mjs` 重写为桌面状态机：silent 首试 + 无头 Chrome（`src/evidence-window.mjs`，独立 profile、30s 窗口/60s silent/300s foreground/120s login，已按 surface 复核修正超时）；TTL≤1680s、lead=min(3+rand·3min, 剩余/2)、单调时钟/墙钟漂移、consent 30min 冷却、退避 15s..600s、4 次轮询失败、429 Retry-After、URL/响应严格校验；`headersForGrant`（奖励路径等待 12s）、`kick` 后台预热、`ensureInteractive` 交互回退；模型请求仅 POST+gU 附证据。
- 真实 v0.3.0 端到端：`headersForGrant` silent 5.8–7.6s 拿到 token（287/307 字符）并缓存（第二次 0ms）；带真实 token 的 chat 200；日志无同意页/无点击。

### 8.3 全客户端表面审计（已按 P1/P3 落地）

- 图片/视频头 profile：`modelHeaders()` 支持 chat/images/videos-create/videos-get；图片/视频不再发送聊天专属 Kernel/Request-Id/traceparent/TurnId；视频移除 `video_generate`（2.0.2 不存在）与 Device-ID；视频 GET 仅 Authorization+Client；证据头仅 POST+gU。
- 图片 body 归一 `{model,prompt,n:1,image?}`、Content-Type `application/json`；`/images/edits` 仍未支持。
- 限流识别扩展：`RATE_LIMIT_RPM/TPM/CONCURRENCY/DAILY`、`ACCOUNT_RATE_LIMITED`、`REQUEST_BUDGET` + 中文文案；HTTP 200/401/403 信封可入冷却。
- 登录：`authorizeUrl` 严格 query；`completionToken` → `/auth/desktop/complete`（3 次/500ms，失败忽略）；`deviceId/loomyId/loomy_id` fallback + 校验；`model-session` 无 Origin；device-evidence 带 Origin、无 X-Loomy-Client；`loomy_auto` 形状上限（prev 500、attachments 16×128 字符串）。
- 未改：`client-features`（无消费方/不涉风控）、login-banner/animation、desktop/release、analytics、`<turn_context>`、安装归因（本机为空）、`acceptLogin` 登录种子（未验证）。
- 测试新增 headers 16 项等；0.3.0 时 **80 pass / 549 expect / 5 files**；0.4.0 后 **91 pass / 638 expect / 6 files**（见 §9）。

### 8.4 Node sidecar 传输层（已实现，可选自动降级）

- 纯 Bun 不可行：Bun TLS 调参后 JA3 仍 `4ba5be87…`（Node `d67b0948…`）；`node:https` 为 `5355e385…` 且不认 HTTPS_PROXY；Bun fetch 头按名称排序。Bun `protocol:'http2'` 可用但 TLS/h2 帧≠Chromium，且有 HTTPS_PROXY 时 `HTTP2Unsupported`。
- `src/sidecar-client.mjs` + `sidecar-server.mjs`：仅模型网关请求；127.0.0.1 随机端口 + 192-bit token；懒启动；默认 `auto` 仅在 Node 24 + undici 7.21 时启用；Node 缺失/启动失败回退 Bun；SSE/流中取消/429/二进制/并发/重启/代理均验证；ready 79–88ms，稳态 +~2.2ms/请求，RSS ~47MB。
- 真实 v0.3.0：sidecar ready 79–83ms，chat 200，stats `requests=1, fallbacks=0`；实际请求头发 `user-agent: node`、`accept: */*`、`accept-encoding: gzip, deflate`、`x-loomy-client: loomy-desktop/2.0.2`、`x-loomy-kernel: pi/1.4.0`、`x-loomy-device-token`、`x-loomy-risk-authorized: true`、带 mark 的 traceparent。
- 旁证：`Loomy.exe` Node 模式回显确认 Node fetch 默认头顺序与 `accept-encoding: gzip, deflate`（与桌面端旧证据一致；transport 报告中 `br, gzip, deflate` 的差异按本实测修正）。
- 端点协议实测：两个 Loomy 域名都支持 h2/h1.1；桌面模型=Node h1.1（sidecar 对齐），工作区=Chromium 预期 h2（插件仍 Bun h1.1，残余）。

## 9. 0.4.0 剩余项实测（2026-12-22，3 个子代理 + Lead）

证据：`loomy-re/evidence/{live-image-video,login-seed-probe,rate-limit-live-probe}.md`、`v0.4.0-live-attempts.md`。

### 9.1 真实图片 / 改图 / 视频

- 目录修复与真实验证：真实 `/desktop/models` 行没有 `outputTypes/inputTypes`，只有 `capabilities.*_modalities`；0.4.0 修复 `normalizeDesktopModels` + `display_multiplier` + `image_pricing`/`token_pricing`。真实账号归一化：6 chat / 3 image / 3 video；倍率 1/2/0.5/0.8；图片价格 110/150/185；`spark-x2.6` reasoning=false、`auto` 无档位、`deepseek` 档位/vision 正确。
- 图片生成：`POST /images/generations` `{model:"Hy-Image-3.5-preview",prompt,n:1}` → 200（12.96s、110 分、PNG 1.93MB）；出站头与 0.3.0 profile 一致（Node 默认 + Client + purpose `image_generate` + Device-ID；无 Kernel/Request-Id/traceparent/证据）。
- 改图：`POST /images/edits` multipart（model,prompt,n=1,image，64×64 PNG 254B；无 mask 字段）→ `Hy-Image-3.5-preview` / `doubao-seedream-5-lite` 均 400 `model_operation_unsupported`（0 分，字段被接受）；**`doubao-seedream-5.5` 经插件 multipart 原样转发 → 200、11.8s、185 分**（`points_consumed=185`、`usage.credit=185`，返回 data[0].url；出站 `content-type: multipart/form-data; boundary=…`、purpose `image_edit`、Device-ID、Node 默认 + Client）。
- 视频：`/desktop/models` 无视频价格字段、倍率均 1×、客户端无预估、流水无 video 记录；**未调用 `/videos`**（0 分）。`/videos/{id}/cancel` 已实现并通过单测。
- 积分：本组总消耗 295 分（生成 110 + 改图 185）；daily 4995→4700；permanent 不变。

### 9.2 登录种子 / acceptLogin / complete 探针

- `startDesktopLogin({})` 真实：200，`{requestId(43), authorizeUrl(仅 request_id), expiresIn:600, deviceEvidence:{version:1, requestId===登录 requestId}}`；首候选带 deviceId（48 位），`deviceIdUsed:true`、`attributionUsed:false`；`deviceEvidenceRequestId` 已返回。
- 未登录前用现有 Cookie 轮询 login seed 的 `result`：6 次（0→10.7s）全部 **409 `DEVICE_EVIDENCE_EXPIRED`**；同参 `cancel` 也 409。→ 未登录的 seed 不可领取；`acceptLogin` 只能作为登录后的 best-effort。
- `EvidenceManager.acceptLogin` 实测：合法 43/43 → mode=login、state=collecting、0 次 requests、0 次 launch/open；仅轮询 result；42 位/auth.busy 被忽略；cancel 会发 cancel 并回 empty。mock 测试通过（attribution.test.mjs）。
- `/auth/desktop/complete` 伪造：合法 43 位 requestId → 409 `DESKTOP_LOGIN_EXPIRED`；非法/非 43 位 → 400 `INVALID_REQUEST`；codeVerifier/completionToken 格式在查库前不单独报 400。插件 `completeDesktopLogin` 映射 `{ok:false,status:409,error:...}`。
- 授权页：Next.js SPA，无“授权登录”按钮；已登录（authorized）时自动跑隐藏证据组件（`/api/auth/desktop/device-evidence/open|finish|status` + 腾讯图灵盾 SDK；仅 `sessionStorage['loomy-device-consent:<requestId>:<consentVersion>']==='yes'` 才采集，否则 skipped），随后自动回调 `loomy-desktop://auth/callback?...`。带 Cookie 加载会消费登录请求，故未做；真实登录后的 `completionToken`/`complete`/acceptLogin delivered 仍未验证。
- 插件接线（0.4.0）：`startDesktopLogin` 校验 seed version=1、43 位、与登录 requestId 相等；auto/paste 登录成功后后台 `acceptLogin`；Cookie 粘贴不接。

### 9.3 真实限流探测（20→30 并发）

- 基线 daily 4700 / permanent 11555；50 个 `spark-x2.6`（`stream:false`、`max_tokens:8`、无重试、evidence:null、重试预算 0），W1 20 并发 → **20/20 HTTP 200**（987–1430ms）；间隔 10.5s；W2 30 并发 → **20×200 + 10×429**（429 在 279–659ms 快速返回）。
- 429 形态：HTTP 429 JSON `error.code=429`（数字）、`type:"rate_limit_error"`、message 「模型服务当前繁忙，请稍候」、`metadata.provider_name="iflytek-spark-loomy-2"`；无 `Retry-After`、无 `x-ratelimit-*`，仅 `x-trace-id`。插件识别为限流、映射 `loomy_rate_limited`、合成 Retry-After 1–2s。
- 阈值线索：20 并发安全；30 并发 20 成 + 10 拒。与“并发上限≈20”或“短窗口配额≈40 次”均吻合；21–29 未测。limiter：64→35（首 429 降到 32+100ms，后续成功恢复；rateLimitedCount=10）。默认 64 高于观察接受面；如需避免触发 429，可设 `LOOMY_DESKTOP_MAX_CONCURRENCY=20`。
- 计费：50 逻辑请求实扣 34 分（daily 4700→4666）；40 个成功响应 usage.credit 合计 40；6 个成功 200 未入账（3 次复核至 +353s 未补记）；10 个 429 未扣费。

### 9.4 本轮新增代码/测试（0.4.0）

- `src/attribution.mjs` + 登录候选链（deviceId+attribution → deviceId → attribution → base → without）。
- `src/workspace.mjs`：`deviceEvidenceRequestId` 校验、`pickDeviceId`、`completeDesktopLogin`、`startDesktopLogin` 返回 attribution/device 使用标记；`src/login.mjs` auto/paste 接 `acceptLogin`；`index.mjs` 传入。
- `src/proxy.mjs`：`/images/edits`（multipart 原样 + JSON 归一）、`/videos/{id}/cancel`、`readIncomingRequest` 保留原始字节；`src/models.mjs` 真实目录归一化修复。
- `attribution.test.mjs`（7）+ headers 扩到 19 + index 46；总 **91 pass / 0 fail / 638 expect / 6 files**。

### 9.5 DeepSeek V4.1 Flash 限流补测（2026-12-22 12:00）

- `deepseek-v4.1-flash-1214`，`stream:false`、`max_tokens:8`、无重试，真实账号：单请求 200（5.77s / 8.53s / 24.16s，1 分/次）；20 并发 → **20×429**（248–393ms）；5 并发 → 5×200（其中一个 25.46s）；间隔 10.5s 后 10 并发 → **10×429**（266–422ms）；一次成功后紧接 2 并发 + 单请求也 429（短等 2s 后曾恢复 2×200）。
- 原始 429：`{"error":{"message":"模型服务当前繁忙，请稍候","type":"rate_limit_error","param":null,"code":429,"metadata":{"provider_name":"iflytek-spark-loomy-2"}}}`，无 Retry-After/x-ratelimit；与 spark 同一 provider 池。
- 45 次尝试：12×200 / 33×429，实扣 10 分；daily 4666→4656。
- 结论：DeepSeek 当时比 spark 更敏感（容量/短窗口/账号并发窗口 2–5 之间，无法唯一区分）；建议 `LOOMY_DESKTOP_MAX_CONCURRENCY=2`（最多 4–5），避免 10+ 突发；高并行用 spark-x2.6。详见 `loomy-re/evidence/deepseek-v4.1-rate-limit-2026-12-22.md`。
