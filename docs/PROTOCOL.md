# 协议与实现说明（Loomy 桌面端 2.0.2）

本文记录插件依赖的 Loomy 服务端协议与请求细节，来自对 Loomy 桌面端 2.0.2 的反编译 + 真实账号/真实桌面端抓包验证（2026-12-21）。
上游可能随时修改接口；若行为变化，请以实际日志为准并提 issue。

## 1. 两个服务面

| 用途 | Base | 鉴权 | 说明 |
|---|---|---|---|
| 工作区（账号、积分、签到、设备证据、模型会话） | `https://loomy.xunfei.cn`，路径 `/api/workspace/*` 与 `/api/auth/desktop/*` | 网站 Cookie `loomy_web_session` | 统一信封 `{success, data, code?, error?}` |
| 模型推理 | `https://loomyad.xunfei.cn/api/v1` | `Authorization: Bearer <model-session>`（部分端点也认 `token` 头） | OpenAI 形态 `/chat/completions`、`/images/generations`、`/videos`、`/desktop/models`、`/models` |

模型请求不发送额外的 `token` 头（与真实桌面端一致）；`/models` 目录请求仍带 `token` + Bearer。

## 2. 登录

- 授权页：`https://loomy.xunfei.cn/auth/desktop/authorize?request_id=…`（PKCE；回调 `loomy-desktop://auth/callback?code=…`）。
- `POST /api/auth/desktop/requests` → 授权 URL；`POST /api/auth/desktop/token`（code + request_id + verifier + state）→ `Set-Cookie: loomy_web_session`。
  - `desktop/requests` 的桌面端候选请求体：`{clientId, redirectUri, state, codeChallenge, codeChallengeMethod:"S256", deviceEvidence:{version:1}}`，
    优先加 `deviceId`（`desktop-machine-<sha256("loomy-device:"+MachineGuid)[:32]>`，Windows 取自 `HKLM\SOFTWARE\Microsoft\Cryptography\MachineGuid`），
    并可能带 `installationAttribution.channel/visitedId`；服务端 400 `INVALID_REQUEST` 时依次回退（带 deviceId → 不带 → 不带 deviceEvidence）。
  - `desktop/token` body：`{requestId, code, codeVerifier, clientId, redirectUri}`。
  - 登录请求走 `session.fetch`（Chromium 头）：`Accept: application/json`、`Content-Type: application/json`、`X-Loomy-Client: loomy-desktop/2.0.2`（无 Origin）。
- 登录态交换：`GET /api/workspace/auth/me`（userId / phone 等）→ `POST /api/workspace/auth/model-session` →
  `{session, baseUrl, expiresAt, deviceId?}`。session 约 32 字符，有效期约 14 天；临近过期/401/业务码 `100002` 时用 Cookie 重换。
- 三种登录方式（浏览器自动捕捉 / 粘贴回调令牌 / 粘贴 Cookie）最终等价于同一套 `loomy_web_session` + `model-session`。

## 3. 模型目录

- 与桌面端一致：先 `GET /api/v1/desktop/models`（`Accept: application/json` + Bearer，Chromium 头）→ 失败回退 `GET /api/v1/models`（token + Bearer）→ 仍失败用内置兜底列表。
- 真实行包含 `type`、`protocol`、`context_length`、`max_output_tokens`、`reasoning_efforts`、`default_reasoning_effort`、
  `capabilities.{reasoning,vision,function_calling,streaming,input_modalities,output_modalities}`。
- **分类以 `capabilities.output_modalities` 为准**：含 `text` → chat、含 `image` → image、含 `video` → video；线上有些 Seedance 视频模型的 `type` 写成 `chat`。
- 推理档位：仅当 `capabilities.reasoning === true` 或提供了 `reasoning_efforts` 时才生成 `variants`。
- 视觉输入看 `capabilities.input_modalities` 是否含 `image`（或 `vision: true`）。
- 2026-12-21 实测目录：6 chat + 3 image + 3 video（见 README 的模型表）。

## 4. 模型请求（按真实桌面端抓包对齐）

真实桌面端发送一条 chat 时抓到的请求头：

- `Authorization: Bearer <model-session>`（无 `token` 头）
- `X-Loomy-Client: loomy-desktop/2.0.2`
- `X-Loomy-Kernel: pi/1.4.0`
- `X-Loomy-Request-Id: <uuid>`
- `ChatId`（同会话恒定）、`TurnId`、`MsgId`、`traceparent: 00-<32hex>-<16hex>-01`
- `X-Loomy-Device-ID: desktop-<uuid>`；设备证据有效时 `X-Loomy-Device-Token: v2:…` + `X-Loomy-Risk-Authorized: true`
- **没有** `X-Loomy-Request-Purpose`（chat 不带；图片/视频等用途才带）

真实桌面端 chat body 字段：`model, messages, stream, stream_options:{include_usage:true}, store:false, max_completion_tokens, tools, loomy_auto`。
其中 `loomy_auto: {user_text, prev_user_text, attachments}` 只用于 `model:auto`。

### 4.1 线上头（wire-level）实测（2026-12-22）

桌面端使用两套网络栈：

| 类别 | 网络栈 | wire 默认头（显式头之外） |
|---|---|---|
| 模型推理（`loomyad…/chat/completions`、images、videos） | Electron 主进程 Node fetch（undici 7.21 / Node 24.14） | `accept: */*`、`accept-language: *`、`sec-fetch-mode: cors`、`user-agent: node`、`accept-encoding: gzip, deflate` |
| 工作区 / 登录 / 模型目录 / 设备证据 | Electron `session.fetch`（Chromium 144） | `Sec-Fetch-Site: none`、`Sec-Fetch-Mode: no-cors`、`Sec-Fetch-Dest: empty`、`User-Agent: Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Loomy/2.0.2 Chrome/144.0.7559.236 Electron/40.8.2 Safari/537.36`、`Accept-Encoding: gzip, deflate, br, zstd`、`Accept-Language: zh-CN` |

- 工作区请求（`GT` 客户端）：`X-Loomy-Client` + Cookie；POST 带 `Origin: https://loomy.xunfei.cn`；不带 Accept（由 Chromium 默认）；
  只有 `points/daily-check-in` 等奖励路径（`points/(first-login|daily-check-in|activation|redemption-codes/redeem)`、`onboarding/tasks/complete`、`pet-work/rewards`）才附 `X-Loomy-Device-Token` + `X-Loomy-Risk-Authorized`（`headersForGrant`），其余 POST 会删掉 `X-Loomy-Reward-Verification`。
- 登录 POST 没有 Origin；模型请求**没有** `Accept: text/event-stream`（用默认 `*/*`）。
- 插件在 Bun（`User-Agent: Bun/1.5.0`、`Accept-Encoding: gzip, deflate, br, zstd`、无 `Accept-Language`/`Sec-Fetch-*`）下显式设置上面的头（`src/desktop-headers.mjs`）。
- 残余差异：Bun 的 TLS（BoringSSL）与 Node（OpenSSL）/Chromium 不同（JA3：Node `d67b0948…`、Bun `1523504b…`）；Bun fetch 会按名称排序请求头；`traceparent` native mark 无法在 Loomy 进程外生成。

插件实现：

- 请求头：上述头逐个对齐；`ChatId` 由 magpie 会话 ID（`x-magpie-loomy-session` 等）与账号哈希成 UUID，`MsgId`/`TurnId`/`X-Loomy-Request-Id` 每次逻辑请求生成（重试复用）。
- 请求体：白名单保留 `model, messages, stream, max_completion_tokens, max_tokens, temperature, top_p, stop, tools, tool_choice, reasoning_effort, response_format, seed, presence_penalty, frequency_penalty, parallel_tool_calls, user, stream_options, store, loomy_auto`。
  - `max_tokens` 统一归一成 `max_completion_tokens`（与桌面端一致），不再发送 `max_tokens`。
  - 流式默认 `stream_options:{include_usage:true}`；统一 `store:false`；`model:auto` 时自动从消息生成 `loomy_auto`。
  - 系统消息里的第三方编码代理身份句和品牌名会被中性化（`LOOMY_DESKTOP_PROMPT_CLEAN=0` 可关闭）；所有消息去零宽/控制字符；空 `tools` 删除；用户正文与工具调用不改写。
- `traceparent` 的 native mark：真实桌面端 `parent-id = 随机 8 位 + mark 8 位`，`mark = native.mark(minute, method, path, sha256(body[:65536])[:32], random8, sha256(session))`；
  native 模块仅在 Loomy 自己的 Electron 进程内启用（独立 Node/Bun 下 `hasMark=false`、`mark()` 返回空），**插件不伪造 mark**，发送普通 traceparent。
- 端点：chat `POST /api/v1/chat/completions`（SSE 透传，`usage.points_consumed` → `usage.credit`）；images `POST /api/v1/images/generations`；videos `POST /api/v1/videos`、`GET /api/v1/videos/{id}`、`GET /api/v1/videos/{id}/content`。

## 5. 积分与签到

- `GET /api/workspace/auth/points-summary` → `{permanent, daily, dailyCheckIn:{status, amount, businessDate, resetsAt}, available?}`；缺失 `available` 时用 `permanent + daily`。界面显示三个窗口：每日积分 / 永久积分 / 全部总积分。
- 兜底：`GET https://loomyad.xunfei.cn/api/v2/points/records?...` → `balance`（永久）/ `dailyBalance`（每日）。
- `POST /api/workspace/points/daily-check-in` body `{businessDate: 北京日期}`；已签时幂等返回 `{dailyCheckIn:{status:"claimed", amount, businessDate, resetsAt}}`。
- 需要安全验证时返回 `FREE_REWARD_VERIFICATION_REQUIRED`，带 `captcha` 材料（极验 Geetest v4，`initGeetest4({product:'bind'})`）；验证结果提交
  `POST /api/workspace/points/reward-verification/verify` 后用 `X-Loomy-Reward-Verification: <verificationId>` 重放签到。
- 插件只在调用前摘要明确 `available` 且本次返回 `claimed` 时才报 `claimed + credit`，否则报 `done`，不虚报领取。

## 6. 设备证据（腾讯图灵盾）

- `POST /api/workspace/device-evidence/requests {codeChallenge}` → `{requestId, openUrl, expiresIn}`；
- 浏览器打开 `openUrl`（需在页面上点「我同意腾讯图灵盾 SDK…」）；插件轮询 `POST /api/workspace/device-evidence/result {requestId, codeVerifier}`，
  状态 `waiting|collecting|ready|delivered|skipped|failed|cancelled|expired|completed`；`delivered` 时返回 `{deviceToken, completionToken, consentVersion, sdkVersion, remainingMs}`；
- `POST /api/workspace/device-evidence/complete {requestId, codeVerifier, completionToken}`；之后对风控白名单 POST 附 `X-Loomy-Device-Token` / `X-Loomy-Risk-Authorized: true`；
- 失败/超时则不带这两个头照常发请求（与桌面端一致）；`LOOMY_DESKTOP_AUTO_EVIDENCE=0` 关闭聊天触发的自动采集，`LOOMY_DESKTOP_EVIDENCE_MANUAL=1` 只打印链接。

## 7. 限流与请求体上限

- 正常响应没有 `x-ratelimit-*` / `Retry-After` 头（真实账号实测）；限流阈值未知（≤15 并发 `spark-x2.6` 小请求未触发）。
- 插件对 429 / 限流信封 / 5xx / 408 / 网络错误做自适应处理（详见 README 的「自适应限流」与 `src/limiter.mjs`）；
  识别信号：HTTP 429、`Retry-After` / `retry-after-ms`、JSON `code` 为 `RATE_LIMITED`/`429`/`TOO_MANY_REQUESTS`/`THROTTLED`、文案含「频繁 / 限流 / too many requests / rate limit / throttle」。
- 单请求请求体约 3 MiB 上限：超过 `3 MiB - 4 KiB` 主动 413；上游 400「请求有误，请重试；若多次出现请更新应用版本」在接近上限时改写 413。
- 超预算的最终 429 响应带 `Retry-After` 与 `error.code: loomy_rate_limited`；`error.code: loomy_body_too_large` 表示请求体超限（413）。

## 8. 错误语义

- 登录失效：HTTP 401 或业务码 `100002` / `UNAUTHENTICATED` / `CORE_CREDENTIAL_LOGIN_REQUIRED` → 续期；Cookie 失效返回 `signIn: expired`（`x-magpie-sign-in: expired`）。
- 上游故障：`error.code: loomy_upstream_*`（400/502 等，视情况）；429 见上；本地参数错误 400；超限 413；未支持路由 404。
- 模型目录请求失败不会让插件报错，回退内置列表（8 个兜底 chat 模型）。
