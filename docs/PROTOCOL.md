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
  - `desktop/requests` 的候选请求体（桌面端顺序，去重）：`{...base, deviceId, channel, visitedId}`（deviceId+attribution）→ `{...base, deviceId}` → `{...base, channel, visitedId}` → `{...base, deviceEvidence:{version:1}}` → 去掉 deviceEvidence。
    `deviceId` = `desktop-machine-<sha256("loomy-device:"+MachineGuid)[:32]>`（Windows 注册表）；`channel/visitedId` 来自安装归因 marker（见 `attribution.mjs`）。服务端 400 `INVALID_REQUEST/INVALID_PARAM` 才下一档。
  - `desktop/token` body：`{requestId, code, codeVerifier, clientId, redirectUri}`。
  - 登录请求走 `session.fetch`（Chromium 头）：`Accept: application/json`、`Content-Type: application/json`、`X-Loomy-Client: loomy-desktop/2.0.2`（无 Origin）。
  - `authorizeUrl` 严格校验：origin/路径匹配、无用户名密码、query 只有 `request_id` 且等于本次 requestId（桌面端 `SD()`）。
  - token 响应若带 43 位 `completionToken`，桌面端会 `POST /api/auth/desktop/complete {requestId, codeVerifier, completionToken}`（3 次 / 500ms / 5s 超时，失败忽略）；插件已实现。真实探针：合法格式的伪造 requestId → **409 `DESKTOP_LOGIN_EXPIRED`**；requestId 非 43 位/非法 → **400 `INVALID_REQUEST`**；`codeVerifier/completionToken` 格式问题在 requestId 查库前不单独报 400。
  - `desktop/requests` 真实响应：`{requestId, authorizeUrl, expiresIn:600, deviceEvidence:{version:1, requestId}}`，且 `deviceEvidence.requestId === 登录 requestId`。桌面端登录成功后交给 `DeviceEvidenceService.acceptLogin` 直接轮询 result（不重新 requests、不开浏览器）。
    - **插件已接线（0.4.0，best-effort）**：`startDesktopLogin` 校验 version=1 / 43 位 / 与登录 requestId 相等后返回 `deviceEvidenceRequestId`；auto/paste 登录成功后后台 `evidence.acceptLogin(auth,{requestId, codeVerifier: login.verifier})`，失败静默；Cookie 粘贴登录不接。
    - 真实探针：**登录完成前**用现有 Cookie 轮询该 seed 的 result → 6 次（0→10.7s）全部 **409 `DEVICE_EVIDENCE_EXPIRED`**（cancel 也 409）；授权页在 `authorized` 时才会调用 `device-evidence/open {requestId, collect:true}`，仅当 `sessionStorage['loomy-device-consent:<requestId>:<consentVersion>']==='yes'` 才采集、否则 `finish skipped`，随后自动跳转回调。→ seed 只在真实授权页采集后可能 delivered；未完成真实登录，delivered/skipped 路径未验证。
- 登录态交换：`GET /api/workspace/auth/me`（userId / phone 等）→ `POST /api/workspace/auth/model-session` →
  `{session, baseUrl, expiresAt, deviceId?}`。session 约 32 字符，有效期约 14 天；临近过期/401/业务码 `100002` 时用 Cookie 重换。
- 登录方式（当前）：① **短信验证码登录（免滑块）**——`POST https://account.xfinfr.com/login/phone/sendMsgCode` → 6 位码 → `/login/phone/checkCode`，两步带 HMAC-SHA1 九段签名（`Authorization: account <AK>:<sig>`、`Date`/`Nonce`/`Content-Type`/`Content-MD5`；AK/SK/appid 为客户端内置常量），直接返回 `session`（14 天）与 `userid`，不经过网页登录/极验。② **网页登录（自动捕捉 Cookie）**（`src/web-login.mjs`）——用 `startDesktopLogin` 建授权请求，打开系统默认浏览器（用户日常浏览器，网页登录与极验行为同正常访问）；同时把 `HKCU\Software\Classes\loomy-desktop\shell\open\command` 暂改为临时 `callback.cmd`（`curl.exe --data-binary "%~1"` 把协议 URL POST 到本机 `127.0.0.1` 状态服务器的 `/callback`）。登录成功后浏览器跳转的 `loomy-desktop://auth/callback?code=…&request_id=…&state=…` 被捕获 → `parseDesktopCallback` 校验 state/request_id → `POST /api/auth/desktop/token` 拿 `Set-Cookie: loomy_web_session` → `buildAuthFromCookie`（`auth/me` → `model-session`）。正常完成、取消、10 分钟超时或进程退出时恢复原协议命令并删除临时目录。服务端只接受已登记的 `loomy-desktop://auth/callback`：实测同一 `desktop/requests` 提交 `http://127.0.0.1:<port>/auth/callback` / `localhost` 均 400 `INVALID_CLIENT`（客户端或回调地址未登记）。③ 粘贴回调令牌（`/api/auth/desktop/requests` → authorize → `/api/auth/desktop/token` → `loomy_web_session`）。④ 粘贴 `loomy_web_session` Cookie → `auth/me` → `auth/model-session`。

## 3. 模型目录

- 与桌面端一致：先 `GET /api/v1/desktop/models`（`Accept: application/json` + Bearer，Chromium 头）→ 失败回退 `GET /api/v1/models`（token + Bearer）→ 仍失败用内置兜底列表。
- 真实行包含 `type`、`protocol`、`context_length`、`max_output_tokens`、`reasoning_efforts`、`default_reasoning_effort`、`display_multiplier`、
  `token_pricing`、`image_pricing`（图片 `{points_per_image}`），以及
  `capabilities.{reasoning,vision,function_calling,streaming,input_modalities,output_modalities}`。**没有 `outputTypes/inputTypes`**。
- **分类以 `capabilities.output_modalities` 为准**：含 `text` → chat、含 `image` → image、含 `video` → video；线上有些 Seedance 视频模型的 `type` 写成 `chat`。
- 推理档位：仅当 `capabilities.reasoning === true` 或提供了 `reasoning_efforts` 时才生成 `variants`；`capabilities.function_calling` 决定 `tool_call`。
- 视觉输入看 `capabilities.input_modalities` 是否含 `image`（或 `vision: true`）。
- 倍率：`display_multiplier`（兼容名称 `(x…)`）；价格：聊天 `token_pricing` → `tokenPricing`，图片 `image_pricing.points_per_image` → `imagePricing`。
- 2026-12-22 修复 `normalizeDesktopModels`（此前只读 `outputTypes/output_types`，会把真实 12 个模型全归为 chat、倍率/价格丢失）；修复后真实验证：6 chat + 3 image + 3 video；倍率 `spark 1 / deepseek 2 / Hy4 0.5 / GLM 0.8`；图片价格 110/150/185；`auto` 无推理档位、`spark-x2.6` reasoning=false。

## 4. 模型请求（按真实桌面端抓包对齐）

真实桌面端发送一条 chat 时抓到的请求头：

- `Authorization: Bearer <model-session>`（无 `token` 头）
- `X-Loomy-Client: loomy-desktop/2.0.2`
- `X-Loomy-Kernel: pi/1.4.0`
- `X-Loomy-Request-Id: <uuid>`
- `ChatId`（同会话恒定）、`TurnId`、`MsgId`、`traceparent: 00-<32hex>-<16hex>-01`
- `X-Loomy-Device-ID: desktop-<uuid>`；设备证据有效时 `X-Loomy-Device-Token: v2:…` + `X-Loomy-Risk-Authorized: true`
- **没有** `X-Loomy-Request-Purpose`（chat 不带；**只有图片** `image_generate`/`image_edit` 带，视频 2.0.2 不存在 `video_generate`）
- 端点 profile（2026-12-22 表面审计）：chat 全量头；images 仅 `purpose=image_generate` + `Device-ID` + 证据（无 Kernel/Request-Id/traceparent），body 仅 `{model,prompt,n:1,image?}`；videos create 仅 `Idempotency-Key` + 证据（无 purpose/Kernel/Request-Id/traceparent/Device-ID）；视频 GET 仅 Authorization + Client。
- 证据头：仅 **POST 且命中 `MODEL_EVIDENCE_PATHS`** 才附缓存证据并触发 silent 预热（`noteExecution` 语义）；GET 视频/内容、models、cancel 不附不触发。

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
  - `auth/model-session` 走 AuthClient：带 `X-Loomy-Client`、**无 Origin**（插件已对齐）；device-evidence 五个 op **带 Origin、不带 X-Loomy-Client**（插件已对齐）。
- 登录 POST 没有 Origin；模型请求**没有** `Accept: text/event-stream`（用默认 `*/*`）。
  - `Loomy.exe` Node 模式回显确认：Node 24 fetch 默认顺序为 `host, connection, <显式头>, accept, accept-language, sec-fetch-mode, user-agent, accept-encoding: gzip, deflate`。
- 插件在 Bun（`User-Agent: Bun/1.5.0`、`Accept-Encoding: gzip, deflate, br, zstd`、无 `Accept-Language`/`Sec-Fetch-*`）下显式设置上面的头（`src/desktop-headers.mjs`）。
- 模型请求传输：`LOOMY_DESKTOP_MODEL_TRANSPORT=auto`（默认）且发现 Node 24 + undici 7.21 时，经本机 Node sidecar 发出（TLS/JA3 与 Node 24 完全一致：`d67b0948…`，HTTP/1.1、头顺序保留）；否则/失败回退 Bun fetch。workspace/登录/目录/证据仍走 Bun。
- 残余差异：工作区/登录/目录/证据在 Bun 是 BoringSSL + HTTP/1.1（桌面 Chromium 是 HTTP/2 + Chromium JA4）；无 Node 时模型也回退 Bun（JA3 `1523504b…`）。`traceparent` mark 已实现（见下）。

### 4.2 长请求传输等待修复（2026-12-27）

- sidecar 的 `writeHead` 原先没有立即刷新响应头，直到上游首个正文块才真正发送；上游只返回响应头、首块迟迟不出现时，插件的 fetch 也一直不能返回 Response。现在收到上游响应头后立即 `flushHeaders`；不伪造文本、心跳或成功完成帧，不改变上游首字生成时间。
- 原空闲计时只看请求开始时间，默认 5 分钟后即使还有活跃请求也会退出。现在按响应 `finish` / `close` 一次性结算活跃计数，只有零活跃请求才允许空闲退出，空闲时间从最后一次结算开始。
- 本地门控复现：约 900KB 中文请求，上游先返回头但暂不发正文，旧实现 2 秒内拿不到响应头；修复后立即返回，释放正文门控后流完整结束。缩短空闲阈值、延迟结束活跃流，旧实现 ECONNRESET，修复后完整结束。
- 实际验证采用托管 Bun 1.5.0 → Node 24.14.0 / undici 7.21.0 → Loomy。DeepSeek 输入 3212 / 300212 / 900212 字节，输出预算 32、推理 none，均 HTTP 200；首个完整 SSE 块约 814 / 2205 / 4052ms。默认推理、输出预算 393216 的 300190 字节输入，首推理增量约 2224ms、完成约 3065ms。
- 这些测试没有复现用户原始请求的无限等待，故仅确认并修复传输缺陷。规范化后收到 `[DONE]` 立即取消上游；`finish_reason` 仅作为 EOF 完成依据，保留其后的 usage；缺少完成标记的 EOF 与错误帧让流报错。背压等待在 drain / close / error 均结束；JSON 错标无限流仍未验证。

### 4.3 插件实现

- 请求头：上述头逐个对齐；`ChatId` 由 magpie 会话 ID（`x-magpie-loomy-session` 等）与账号哈希成 UUID，`MsgId`/`TurnId`/`X-Loomy-Request-Id` 每次逻辑请求生成（重试复用）。
- 请求体：白名单保留 `model, messages, stream, max_completion_tokens, max_tokens, temperature, top_p, stop, tools, tool_choice, reasoning_effort, response_format, seed, presence_penalty, frequency_penalty, parallel_tool_calls, user, stream_options, store, loomy_auto`。
  - `max_tokens` 统一归一成 `max_completion_tokens`（与桌面端一致），不再发送 `max_tokens`。
  - 流式默认 `stream_options:{include_usage:true}`；统一 `store:false`；`model:auto` 时自动从消息生成 `loomy_auto`。
  - 系统消息里的第三方编码代理身份句和品牌名会被中性化（`LOOMY_DESKTOP_PROMPT_CLEAN=0` 可关闭）；所有消息去零宽/控制字符；空 `tools` 删除；用户正文与工具调用不改写。
- `traceparent` 的 native mark（0.3.0 已还原）：`parent-id = random8 + mark8`；
  `H1 = HMAC-SHA256(K, ASCII(sha256(session).hex))`，`M = "lm1\n" + decimal(minute) + "\n" + METHOD + "\n" + PATH + "\n" + DIGEST + "\n" + random8`，
  `mark = hex(HMAC-SHA256(H1, M)[0:4])`；`K = 2aa2990d…`（2.0.2 内嵌，版本绑定）；`DIGEST = sha256(utf8(body 截 65536 字节))[:32]`（GET 无 body 用空串摘要）；
  `PATH` 从第一个 `/api/` 起；分钟数用响应 `Date` 头 +500ms 校正。仅 `CLIENT_VERSION=2.0.2` 的 chat 启用；失败/版本不符回退普通 traceparent。
  native 门控本身要求 exe 名 `Loomy.exe` + 原路径 `.node`，但纯 JS 复刻不需要该门控（与 native 43/43 对拍一致）；`LOOMY_DESKTOP_CLIENT_MARK=0` 关闭。
- 端点：chat `POST /api/v1/chat/completions`（SSE 透传，`usage.points_consumed` → `usage.credit`）；图片生成 `POST /api/v1/images/generations`；图片改图 `POST /api/v1/images/edits`（multipart 原样转发或 JSON 归一，purpose `image_edit`）；视频 `POST /api/v1/videos`、`POST /api/v1/videos/{id}/cancel`、`GET /api/v1/videos/{id}`、`GET /api/v1/videos/{id}/content`。
- 真实图片实测（2026-12-22）：生成 `Hy-Image-3.5-preview` 200（110 分，PNG 1.93MB）；改图 `hy-image`/`seedream-5-lite` → 400 `model_operation_unsupported`（字段被接受、0 分），`doubao-seedream-5.5` 经插件 200（185 分、11.8s、`points_consumed=185`）；改图出站头：Node 默认 + Authorization + Client + `X-Loomy-Request-Purpose: image_edit` + `X-Loomy-Device-ID`（无 Kernel/Request-Id/traceparent；证据仅 POST+gU 可用时附）。视频未真实创建（成本不明确）。
- 登录：`completionToken` → `/api/auth/desktop/complete`；设备 ID 取 `deviceId ?? loomyId ?? loomy_id` 并校验格式。

## 5. 积分与签到

- 2026-12-27真实接口确认每日签到奖励2000；卡片优先显示接口 `dailyCheckIn.amount`，缺失时以2000作说明，不覆盖实际余额。`daily` 是剩余量，永久积分独立且不按日重置，总积分优先取 `available`，缺失时为两类余额之和。
- 每日重置时刻优先取 `dailyCheckIn.resetsAt`，缺失时为下一北京时间00:00，卡片显示具体日期和北京时间，重置不等于自动签到领取。
- 模型令牌与网页 Cookie 是两套登录态，但服务端工作区接口同时接受 `Authorization: Bearer <access>` 或 `token`。实测无鉴权401，Bearer摘要200（永久11467、每日1997、奖励2000），Bearer签到POST200 claimed 2000；令牌当Cookie仍401。2026-12-31 纯令牌账号（无 Cookie）实测：`GET auth/points-summary` 200、`GET onboarding/tasks` 200、`POST points/first-login` 200 `alreadyProcessed:true`、`POST onboarding/tasks/complete` 200 `alreadyCompleted:true`、`POST pet-work/rewards {}` 400 `INVALID_REQUEST`（已通过鉴权，仅请求体无效）。`WorkspaceClient` 仅对 `auth/points-summary`、`points/daily-check-in`、`points/reward-verification/verify` 附 Bearer；配额农场 `buildWorkspaceRequest` 对所有工作区请求附 `Authorization: Bearer`（有 Cookie 时同时保留 Cookie）。
- `GET /api/workspace/auth/points-summary` → `{permanent, daily, dailyCheckIn:{status, amount, businessDate, resetsAt}, available?}`；缺失 `available` 时用 `permanent + daily`。界面显示三个窗口：每日积分 / 永久积分 / 全部总积分。
- 额度只从官方 `points-summary` 读取，不再用消费账本回退反推余额。缺失字段保持未知，临时失败保留登录态；总余额参与路由，每日和永久分项仅展示。固定寿命短信令牌不能假续期，到期后需再次账号登录。
- 账号卡片最多四个动作：导出账号排第一，其后签到、奖励任务、可选身份轮换。导出使用共享模块，只有用户点击动作才读取账号库，模型请求路径不读写账号库；会话续期只在进程内采用新令牌，持久化由宿主 refresh 钩子承担。
- `POST /api/workspace/points/daily-check-in` body `{businessDate: 北京日期}`；已签时幂等返回 `{dailyCheckIn:{status:"claimed", amount, businessDate, resetsAt}}`。
- 需要安全验证时返回 `FREE_REWARD_VERIFICATION_REQUIRED`，带 `captcha` 材料（极验 Geetest v4，`initGeetest4({product:'bind'})`）；验证结果提交
  `POST /api/workspace/points/reward-verification/verify` 后用 `X-Loomy-Reward-Verification: <verificationId>` 重放签到。
- **0.7.7 起自动签到与手动签到共用 `checkinCore`**（同一 `clientFor(auth)` + `WorkspaceClient`，账号令牌 Bearer 与网页 Cookie 都可用）：先 `GET auth/points-summary`（当天已 `claimed` 直接返回已签到，不重复 POST），未签则 `claimWithEvidence` 提交 `{businessDate: 北京时间当天}`；409 需验证时走 `solveChallenge` 自动解极验；求解失败时自动签到返回 `outcome:'captcha'`（不弹窗、不建验证页），手动签到打开人工验证页。自动签到不再要求 `loomy_web_session`，纯短信/令牌账号也能自动领；没有 Cookie 不再报「缺少网页会话」。`401` 不改模型登录态；模型令牌仍有效时提示鉴权失败但登录保留，已过期才提示重新登录。自动签到仅在 `data.dailyCheckIn.status === 'claimed'` 且日期为当天时返回 `outcome:'done'`（`until` 取 `resetsAt`），不返回 `credit`。
- **409 `FREE_REWARD_VERIFICATION_REQUIRED` 是服务端强制人机验证**（2026-12-28 真实复现：账号已有有效 `loomy_web_session` 时，仅 Cookie、加 Origin/Referer/UA/`X-Loomy-Client`、加 Bearer、以及另取 287 字符 `X-Loomy-Device-Token` + `X-Loomy-Risk-Authorized: true` 四种请求全部返回 409；响应含顶层 `verificationId`/`captchaId`/`expiresAt`，无 `data`）。**0.7.6 起自动求解**：`src/geetest-solver.mjs` 通过 `scripts/geetest_v4_solve.py` 调 vendored PyPasser（`vendor/pypasser`，MIT，纯 HTTP 走极验 `/load` → 滑块 CV → PoW + RSA/AES 签名 → `/verify` → `seccode`）拿到 `{lot_number, captcha_output, pass_token, gen_time}`，随后 `client.verifyReward({verificationId, ...seccode})` → 带 `X-Loomy-Reward-Verification: <verificationId>` 重放 `points/daily-check-in`。自动签到、手动签到、一键收菜共用同一求解器（`index.mjs` 注入 `solveVerification`）；自动签到求解成功返回 `{outcome:'done', message:'今日（日期）签到已确认：每日赠送 N 积分（已自动通过极验滑块验证）'}`，仍不弹窗/不建验证会话；求解失败才回退原 `{outcome:'captcha'}` 提示或人工验证页。解释器依次尝试 `python` / `python3` / `py -3`，超时 90s，`windowsHide:true`；依赖缺失（`httpx`、`cryptography`、`numpy`、`pillow`）时静默降级。
- **2026-12-29 真机验证**：未签到账号 `POST daily-check-in` → 409（`captchaId=e413ccd653dcac337756536bc4d32413`，`verificationId=318a7f05…321c`，`expiresAt=1798479204784`）→ PyPasser 求解 1.36–2.09s → `reward-verification/verify` 200 `{success:true, data:{verified:true}}` → 重放签到 200 `{dailyCheckIn:{status:'claimed', amount:2000, businessDate:'2026-12-29', resetsAt:'2026-12-29T16:00:00.000Z'}}`；JS 桥接实测 1.96s 返回四件套。
- 手动签到的人工验证页仍保留作兜底：页面加载 `https://static.geetest.com/v4/gt4.js`，`initGeetest4({captchaId, product:'bind', language:'zho', https:true})`，并显示脚本加载失败或超时原因。
- 手动签到（账号卡片 `loomy-checkin`）保持原逻辑：只在调用前摘要明确 `available` 且本次返回 `claimed` 时才报 `claimed + credit`，否则报 `done`，不虚报领取。
- **配额农场（`loomy-farm` / `runDaily` / 自动收菜）0.7.7 起支持纯账号令牌**：`hasWorkspaceAuth(auth)` = Cookie 或 `access/session/token` 任一；所有工作区奖励请求 `buildWorkspaceRequest` 附 `Authorization: Bearer <access>`；`summaryFor`、`runDaily`、`firstLogin/checkIn/activation/redeem/invitations/onboarding/petWork/team` 公开入口不再要求 Cookie。`runDaily` 的 `claimedPoints` = 本次签到 `claimed` 金额 + `max(0, 总积分(After) - 总积分(Before) - 签到金额)`（新增 `extraPoints` 字段），`includeCheckIn:false` 时只统计农场奖励增量；`LOOMY_DESKTOP_AUTO_FARM=1` 不再要求 Cookie，且只按 `claimedPoints > 0` 追加「额外收菜 +N 积分」提示，不要求 `report.ok`。
- **2026-12-31 真机验证（纯令牌账号，无 Cookie）**：插件 `auth.checkin` → `{outcome:'done', message:'今日（2026-12-31）已签到：每日积分 2000', until:'2026-12-31T16:00:00.000Z'}`（332ms）；`auth.action` `loomy-farm` → `{message:'配额农场：2026-12-31'}`（382ms，无登录报错）。

## 6. 设备证据（腾讯图灵盾）

- `POST /api/workspace/device-evidence/requests {clientId, version:1, codeChallengeMethod:'S256', codeChallenge, silent?}` → `{requestId, openUrl, expiresIn}`；`openUrl` 必须匹配 `https://loomy.xunfei.cn/auth/desktop/device-evidence?request_id=<43位>#launch_ticket=<43位>`。
- **silent 首试（0.3.0）**：`requests {silent:true}` → 无头/隐藏 Chromium 加载 `openUrl`（独立临时 profile，不注入 Cookie，不点任何按钮；桌面端 `show:false` + 内存 partition 的等价物）→ 2s 轮询 `result` → `delivered` → `complete`。
  - 对已同意过的账号实测 5.6–7.9s 拿到 `deviceToken`（`v2:` 前缀，287–311 字符）、`completionToken`（43 位）、`remainingMs≈1672–1676s`；页面自动显示「设备资料已提交」，无同意按钮。
  - 仅 silent `requests` 不开页面只会一直 `waiting`；silent 页面必须真实加载。从未同意/已撤回账号预期 403 `DEVICE_EVIDENCE_CONSENT_REQUIRED`（未真实触发）→ 30 分钟冷却（focus 缩短 60s），此时才回退系统默认浏览器交互式同意页（手动签到/用户主动；自动签到只提示）。
- 状态：`waiting|collecting|ready|delivered|skipped|failed|cancelled|expired|completed`；`delivered` 校验 `deviceToken` ASCII≤16384、`completionToken` 43 位、`consentVersion=tencent-h5-20261125-v2`、`sdkVersion` 白名单、`remainingMs`。
- TTL/lead：TTL≤1680s；`lead = min(3min + rand·3min, 剩余寿命/2)`；单调时钟；墙钟漂移>5s 失效；身份绑定 userId/authGeneration/consentVersion；同 token 续期不延长旧 deadline；`ages` 记录。
- 退避：`[15s,30s,60s,120s,300s,600s]`；429 尊重 `Retry-After`（min 2s/默认 60s）；轮询连续 4 次失败才放弃；仅 `POST + gU` 附缓存证据；`headersForGrant` 触发 silent 并最多等 12s（桌面 5s；插件另起 Chrome 冷启动较慢）。
- 失败/超时则不带这两个头照常发请求；`LOOMY_DESKTOP_EVIDENCE_SILENT=0` 关闭 silent，`LOOMY_DESKTOP_AUTO_EVIDENCE=0` 关闭模型请求后台预热，`LOOMY_DESKTOP_EVIDENCE_MANUAL=1` 不开任何浏览器只打印链接。
- 登录种子 `acceptLogin`（复用登录 requestId/verifier）已接线为 auto/paste 登录后的 best-effort（见 §2；未登录前 result 409）；`withdraw` 未暴露。

## 7. 限流与请求体上限

- 正常响应没有 `x-ratelimit-*` / `Retry-After` 头（真实实测）；**2026-12-22 受控探测**：20 并发 `spark-x2.6` 全 200（987–1430ms）；间隔 10.5s 后 30 并发 → 20×200 + **10×429**（279–659ms 快速拒绝）。429 形态：HTTP 429 JSON `{error:{code:429,type:"rate_limit_error",message:"模型服务当前繁忙，请稍候",metadata:{provider_name:"iflytek-spark-loomy-2"}}}`，无 `Retry-After`、无 `x-ratelimit-*`，仅 `x-trace-id`。阈值线索：并发上限≈20 或短窗口配额≈40 次（两者均吻合；21–29 并发未测）。50 个逻辑请求实际扣 34 分（40 个成功响应 usage 合计 40；6 个成功 200 未入账，3 次复核未补记；429 未扣费）。
- **DeepSeek V4.1 Flash 补充（2026-12-22 12:00）**：同一 429 形态/provider `iflytek-spark-loomy-2`；单请求 200 但 5.8/8.5/24.2s；20 并发 20×429；5 并发 5×200（一个 25.5s）；等待 10.5s 后 10 并发 10×429；刚成功后紧接 2 并发/单请求也可能 429（短等后曾恢复）。当前观察：DeepSeek 并发安全面约 2–5，10+ 突发必 429；建议 `LOOMY_DESKTOP_MAX_CONCURRENCY=2` 或高并行改用 spark；无 Retry-After，由 limiter 合成冷却。
- 插件对 429 / 限流信封 / 5xx / 408 / 网络错误做自适应处理（`src/limiter.mjs`）：
- **2026-12-25 修复（deepseek 429 长时间挂起）**：此前上游无 `Retry-After` 的 429（deepseek 阵发「模型服务当前繁忙」）也被内部重试 8 次、累计等待最长 300s，客户端 60s 超时即 499（表现为「调用不了」）；且限流器按账号共享会把 deepseek 的 429 冷却带到同账号其它模型。现在：
  - 上游 429 默认**立即返回给调用方**（原状态码 + 上游原文 body，保留 Retry-After）；只有上游明确给出且 ≤1.5s 的短 `Retry-After` 才在请求内重试（最多 `LOOMY_DESKTOP_MAX_RATE_RETRIES` 次，默认 8）。
  - 限流器仍记录 429 并降并发/加间距（自适应恢复不变），但不再把本次请求排到冷却之后；chat 的限流 key 按「账号+模型」隔离（`user:<id>:<model>`），deepseek 的限流不再拖累同账号其它模型。
  - HTTP 200 限流业务信封（`RATE_LIMITED` 等）转为 429 `loomy_rate_limited` 返回（保留上游文案）；5xx/408/网络错误重试逻辑不变。
  - 新的 `LOOMY_DESKTOP_MAX_WAIT_MS` 不再用于 429（仅保留兼容解析）；新增 `LOOMY_DESKTOP_SHORT_RATE_RETRY_MS`（默认 1500）控制「短 Retry-After 才重试」阈值。
- **2026-12-25 后续修复（0.7.2，deepseek 429 仍调用不了）**：0.7.1 的「立即返回 429」会让调用方（DSH 等）直接失败；且真实 429 是上游模型池 `iflytek-spark-loomy-2` 的阵发性繁忙（同一时刻两个账号、两个网关 IP、直连带全套桌面端头都可能 429，隔几秒到几十秒恢复；关闭无证据可绕过的参数/头差异）。现在对 **HTTP 429 且无 Retry-After（临时繁忙）** 的请求在插件内做**有界短重试**：每次等 1.2–2.0s 抖动，重试次数 ≤ `LOOMY_DESKTOP_MAX_RATE_RETRIES`（默认 8）、总等待 ≤ `LOOMY_DESKTOP_RATE_RETRY_BUDGET_MS`（默认 20000ms）；预算耗尽后返回**最后一次上游 429 原文**。临时繁忙 429 **不再调用 `onRateLimited`**（不降并发/不加间距、不推进冷却），避免 0.7.1 观察到的「并发降到 1、冷却累计到 ~30s、后续请求在 acquire 排队 60s 被客户端取消」；带 `Retry-After` 的 429 与 HTTP 200 限流信封仍走原限流器逻辑（短 Retry-After ≤1.5s 重试，否则直接 429）。实测（2026-12-25 18:40-19:00）：直连每 1-3s 单请求 200/429 交替，40s 预算重试 3/4 成功、20s 预算 stream 形态 4/4 成功；修复后经网关连续 6 次 deepseek 请求全部 200。
  识别信号：HTTP 429、`Retry-After` / `retry-after-ms`、JSON `code` 为 `RATE_LIMITED`/`RATE_LIMIT_*`（RPM/TPM/CONCURRENCY/DAILY）/`ACCOUNT_RATE_LIMITED`/`REQUEST_BUDGET`/`TOO_MANY_REQUESTS`/`THROTTLED`、文案含「频繁 / 限流 / too many requests / rate limit / throttle / 每分钟请求或 token 上限 / 并发请求数上限 / 当日用量上限」；HTTP 200/401/403 信封同样识别（识别顺序先于认证失效）。
- 单请求请求体约 3 MiB 上限：超过 `3 MiB - 4 KiB` 主动 413；上游 400「请求有误，请重试；若多次出现请更新应用版本」在接近上限时改写 413。
- 超预算的最终 429 响应带 `Retry-After` 与 `error.code: loomy_rate_limited`；`error.code: loomy_body_too_large` 表示请求体超限（413）。

## 8. 错误语义

- 登录失效：HTTP 401 或业务码 `100002` / `UNAUTHENTICATED` / `CORE_CREDENTIAL_LOGIN_REQUIRED` → 续期；Cookie 失效返回 `signIn: expired`（`x-magpie-sign-in: expired`）。
- 上游故障：`error.code: loomy_upstream_*`（400/502 等，视情况）；429 见上；本地参数错误 400；超限 413；未支持路由 404。
- 模型目录请求失败不会让插件报错，回退内置列表（8 个兜底 chat 模型）。


## 8. 2026-12-24 上游变化：免费 purpose 下线

- `X-Loomy-Request-Purpose: assistant.asr-correct`（qwen3.8-flash）与 `pet.comment`（spark-x2.6）→ 400 `该功能用途已下线，请升级客户端`。
- `assistant.completion`（spark-x2.6）→ 400 `输入补全请使用专用接口 /api/v1/free/assistant/completion`。
- legacy `POST /api/v1/free/assistant/completion` 仍可 0 积分（spark-x2.6，`mode: continue|predict`，约 15 completion tokens/段）；偶发 429「模型服务当前繁忙」。
- 其它 purpose 不变（chat.title→spark、kb.vision→qwen、kb.audio→doubao-seed-2.0-mini、feed.generate/feed.profile→Hy4-Flash、memory.dream/memory.extract/skills.learn/image.edit 保留 deepseek，均扣 1 分）。
- 插件行为：显式选 `loomy-free`/`loomy-free-qwen` 遇到 400 时默认返回 HTTP 400 `code=loomy_free_purpose_retired`（响应头 `x-loomy-free-retired: 1`），不再静默降级；`LOOMY_DESKTOP_FREE_LEGACY_FALLBACK=1` 时回退 legacy（`x-loomy-free-fallback: legacy`、`x-loomy-free-model: loomy-free`）。普通模型 402 配额回退链不变。
- 免费额度：此前实测 purpose 通道有每账号每日免费次数（北京时间 0 点重置）与 90 次/60 秒 短时限流；免费次数用尽返回 429「今日免费次数已用完，请明天再试」，插件立即返回 400 `loomy_free_calls_exhausted`（不重试、不进入账号冷却、不影响付费模型）。
- 网页端 purpose 映射表还包含 `chat.message`、`agent.authoring`、`image.analyze`、`image.generate`、`video.generate`、`kb.summary`、`kb.embed`、`memory.recall`、`skill.evolution`、`skill.curator`、`pet.reward`；2026-12-24 用 spark 请求实测均 1 分（或已下线），未发现新的 0 分 purpose。
