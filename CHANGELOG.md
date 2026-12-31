# Changelog

本项目遵循 [Semantic Versioning](https://semver.org/)。

## 0.7.7 — 2026-12-31（统一鉴权：自动签到/一键收菜支持纯账号令牌）

- **自动签到不再 Cookie-only**：`src/points.mjs` 重写为 `checkinCore(auth, { interactive })`，自动签到与手动签到共用同一条 `clientFor(auth)`（`WorkspaceClient`）流程：`GET auth/points-summary`（Bearer/Cookie 均可）→ 当天已 `claimed` 直接返回已签到 → 未签则 `POST points/daily-check-in {businessDate}` → 409 极验走 `solveChallenge` 自动求解 → 失败时自动返回 `captcha`（不弹窗），手动打开人工验证页。纯短信/令牌账号（无 `loomy_web_session`）自动签到可用；删除「每日签到要用网页会话」误导文案与 `NO_WEB_SESSION`。
- **配额农场（`loomy-farm`/`runDaily`/`summary`/首登/onboarding/pet-work/邀请/团队）支持纯账号令牌**：`quotafarm.mjs` 新增 `hasWorkspaceAuth`（Cookie 或 `access/session/token`），`buildWorkspaceRequest` 对所有工作区请求附 `Authorization: Bearer <access>`（有 Cookie 同时保留）；移除各入口的 `authCookieOf` 强制门槛。2026-12-31 纯令牌账号实测 `GET auth/points-summary`、`GET onboarding/tasks`、`POST points/first-login`、`POST onboarding/tasks/complete` 全部通过。
- **一键收菜与自动收菜接入极验求解器**：`index.mjs` 共用 `geetestSolver`，给 `createQuotaFarm` 注入 `solveVerification`，农场奖励需验证时自动解滑块。
- **`claimedPoints` 不再是 0**：`runDaily` 统计 `checkInAmount + extraPoints`，`extraPoints = max(0, 总积分After - 总积分Before - 签到金额)`（新增字段），`includeCheckIn:false` 时只统计农场奖励增量；`LOOMY_DESKTOP_AUTO_FARM=1` 不再要求 Cookie，且仅按 `claimedPoints > 0` 追加「额外收菜 +N 积分」，不再被 `report.ok` 拦截。
- **测试更新**：`token-points`/`points-auth`/`checkin-background`/`geetest-solver`/`index` 改为新鉴权语义，`quotafarm.test.mjs` 新增 5 个纯令牌/增量用例；`bun test` 287 pass / 0 fail / 2106 expect / 19 files。
- **真机验证（纯令牌账号，无 Cookie）**：`auth.checkin` → `{outcome:'done', message:'今日（2026-12-31）已签到：每日积分 2000', until:'2026-12-31T16:00:00.000Z'}`（332ms）；`auth.action loomy-farm` → `{message:'配额农场：2026-12-31'}`（382ms）。

## 0.7.6 — 2026-12-29（签到极验 V4 自动求解）

- 签到遇到 409 `FREE_REWARD_VERIFICATION_REQUIRED` 时不再必须人工拖滑块：新增 `src/geetest-solver.mjs` + `scripts/geetest_v4_solve.py`，用 vendored PyPasser（`vendor/pypasser`，MIT）纯 HTTP 求解极验 Geetest V4（`/load` → 滑块 CV → PoW + RSA/AES 签名 → `/verify` → `seccode`），取 `lot_number / captcha_output / pass_token / gen_time` 后走 `POST points/reward-verification/verify`，再带 `X-Loomy-Reward-Verification` 重放 `points/daily-check-in`。
- 接线：`createPointsService({ solver })`（`index.mjs` 注入 `createGeetestSolver({ log })`）。自动签到（`auth.checkin`）收到 409 后先尝试自动求解，成功即返回 `{outcome:'done', message:'…（已自动通过极验滑块验证）'}` 且不弹窗/不建验证会话；求解失败才回退为原 `outcome:'captcha'` 提示。手动「立即签到」同样先自动求解，成功直接 `credit` 报领取，失败才打开人工验证页。
- 求解器自动尝试 `python` / `python3` / `py -3` 并记住可用解释器；超时 90s，进程无窗口（`windowsHide`）；缺少 Python 或依赖（`httpx`、`cryptography`、`numpy`、`pillow`）时自动降级到原人工验证页，不影响签到本身。
- 2026-12-29 真机验证（账号 #y3pb46，北京时间新一天未签到）：`POST daily-check-in` → 409（`captchaId=e413ccd653dcac337756536bc4d32413`、`verificationId=318a7f05…`）→ PyPasser 求解 1.36–2.09s → `reward-verification/verify` 200 `{verified:true}` → 带验证头重放签到 200 `{status:'claimed', amount:2000, businessDate:'2026-12-29'}`。JS 桥接实测 1.96s 返回四件套。
- 测试 282 pass / 0 fail / 2062 expect / 19 files（新增 `geetest-solver.test.mjs`）；`check-plugin.mjs --load` 0 fail；隐私扫描通过。

## 0.7.5 — 2026-12-28（网页登录自动捕捉 Cookie + 自动签到）

- 新增登录方式 **「Loomy 网页登录（自动捕捉 Cookie）」**：在系统默认浏览器完成 Loomy 网页登录（手机短信/微信 + 极验滑块），插件临时接管 `HKCU\Software\Classes\loomy-desktop\shell\open\command` 为本地回调转发器，自动捕获浏览器跳转的 `loomy-desktop://auth/callback`，校验 state/request_id 后走 `/api/auth/desktop/token` 换到 `Set-Cookie: loomy_web_session`，再 `buildAuthFromCookie` 完成登录；正常完成/取消/超时/进程退出恢复原协议处理器并清理临时文件。
- 实测服务端 `POST /api/auth/desktop/requests` 对本地 http 回调均返回 400 `INVALID_CLIENT`，只接受 `loomy-desktop://auth/callback`，因此采用协议处理器转发回调。登录方式现有 4 个：短信验证码 / 网页登录（自动捕捉）/ 令牌粘贴 / Cookie 粘贴。
- 自动签到（`auth.checkin`）照抄社区插件 `@magpie-community/opencode-loomy-auth` 的 `checkin`：用 `loomy_web_session` Cookie 直接 `POST /api/workspace/points/daily-check-in {businessDate: 北京时间当天}`，`redirect:'manual'`，20s 超时；严格校验 `success===true`、`status==='claimed'`、`businessDate===当天` 后才返回 `done`（`until` 取 `resetsAt`），不返回 `credit`；没有网页会话 Cookie 时明确失败并提示用 Cookie 粘贴补登录。
- 自动签到收到 409 `FREE_REWARD_VERIFICATION_REQUIRED`（服务端强制极验）时返回 `outcome:'captcha'` 与下一北京时间零点 `until`，提示点账号卡片「立即签到」完成滑块；不自动弹窗/创建验证会话。2026-12-28 真实复现：仅 Cookie、加 Origin/Referer/UA/`X-Loomy-Client`、加 Bearer、加 287 字符设备证据头四种请求全部 409。
- `openInDefaultBrowser` 在 Windows 上改用 `ComSpec` / `%SystemRoot%\System32\cmd.exe` 绝对路径启动，避免 magpie 进程 PATH 缺少 cmd 时验证页/登录页静默打不开。真实复测：手动签到验证页在默认 Edge 打开，完成滑块后服务端返回「签到成功，获得 2000 每日积分」，积分摘要 `daily:2000, dailyCheckIn.status:"claimed", businessDate:"2026-12-28"`。
- 测试 274 pass / 0 fail / 2036 expect / 18 files；`check.mjs` 19 项通过，插件加载检查与隐私扫描通过。

## 已归档 — 后台签到静默与验证页脚本修复

- 自动签到遇到服务端人工验证要求时仅返回待验证提示，不创建验证会话、不打开浏览器，即使旧自动弹窗开关启用也不弹出。
- 按Magpie契约返回 `captcha` 而非 `failed`，并返回下一北京时间零点 `until`，避免把待验证误报为网络失败反复重试。2026-12-28真实复现：每日余额0、待签到、上游要求Geetest，未领取成功。
- 手动安全验证页补载官方 `gt4.js`；此前只轮询 `initGeetest4` 却未加载脚本，导致必然超时。网络加载失败现在给出明确提示。
- 服务端要求人工验证时仍需主动完成；不会伪造签到成功或绕过奖励验证。

## 0.7.4 — 2026-12-27（账号登录直接查询积分与签到）

- 每日积分显示实际剩余量、签到奖励（接口返回优先，缺失时按用户报告2000）、具体北京时间重置时刻及需签到领取；永久积分不按日重置，总积分独立显示。
- 积分/签到使用模型令牌Bearer鉴权；鉴权错误不误伤尚未到期模型登录，宿主提前refresh无Cookie模型令牌时不伪造续期。
- 新发现：积分摘要与每日签到接口接受账号令牌 Bearer 鉴权，已接入，无需提供网页 Cookie；短信登录移除 Cookie 输入。
- 同账号真实验证：Bearer积分摘要HTTP200，永久11467、每日1997、签到奖励2000；Bearer签到POST幂等返回HTTP200 claimed 2000，重置时间为北京时间2026-12-28 00:00。未尝试重复领取或修改积分。

## 0.7.3 — 2026-12-27（长请求传输等待修复）

- 同名版本规范化重发：本地模型目录不联网；缺失额度保持未知，总余额参与路由；取消消费账本额度回退，临时额度失败保留登录态；请求内续期不写账号库。
- 复用完整账号导出共享模块，导出排在卡片首位；README 精简。SSE 在 `[DONE]` 后立即结束，保留 finish 帧后的 usage，异常 EOF 和错误帧报错；背压取消不再悬挂。
- 规范化回归：255 项通过、0 失败；新增契约和流生命周期测试。
- 规范化版真实请求：300212 字节输入 HTTP 200，正文首字 2178ms、完成 2185ms；非2xx最终响应保留上游状态、原文和头。
- Node sidecar 在收到上游响应头后立即转发，不再扣到首个正文块；空闲退出只在没有活跃请求时触发，并从最后一条请求结束重新计时。
- 两项本地回归在旧实现分别出现响应头等待超时、活跃流 ECONNRESET，修复后通过；完整测试 238 通过、0 失败，静态契约 19 项通过，插件加载检查通过。
- 隔离修复版真实 DeepSeek 请求：3212 / 300212 / 900212 字节均 HTTP 200，首个完整 SSE 块约 814 / 2205 / 4052ms；300190 字节、默认推理及最大输出预算的首推理增量约 2224ms。未复现用户原始请求的无限等待，不能将首块耗时当作正文首字或宣称上游推理变快。
- 当前运行的 Magpie 网关验证：900159 字节请求 HTTP 200，响应头 3096ms、正文首字 6288ms，6358ms 收到正常结束标记。

## 0.7.2 — 2026-12-25（deepseek 阵发 429 仍调用不了：有界短重试）

- 根因（0.7.1 后续）：上游 deepseek 模型池 `iflytek-spark-loomy-2` 阵发 429「模型服务当前繁忙」（无 Retry-After），两个账号/两个网关 IP/完整桌面端头都会 429、隔几秒到几十秒恢复；0.7.1 立即返回 429 让调用方直接失败；同时 0.7.1 仍调用限流器 onRateLimited，使并发上限降到 1、冷却累计到约 30s，后续请求在 acquire 排队导致 60s 超时/499。
- 修复：对「HTTP 429 且无 Retry-After」的临时繁忙做插件内有界短重试（每次 1.2–2.0s 抖动，重试 ≤ `LOOMY_DESKTOP_MAX_RATE_RETRIES`=8，总等待 ≤ `LOOMY_DESKTOP_RATE_RETRY_BUDGET_MS`=20000ms），耗尽后返回最后一次上游 429 原文；临时繁忙 429 不再惩罚限流器（不降并发、不推进冷却）。带 Retry-After 的 429 与 200 限流信封保持 0.7.1 行为（短 ≤1.5s 重试，否则直接 429）。
- 测试：limiter.test.mjs 覆盖临时 429 重试成功、预算耗尽返回原 429、预算关闭立即返回；全量 236 pass / 0 fail / 1877 expect / 11 files；check.mjs 19 项通过 0 失败。
- 实测（2026-12-25 18:40-19:00）：直连 200/429 交替；20s 预算 stream 形态 4/4 成功；修复后经网关连续 6 次 deepseek 全 200。

## 0.7.1 — 2026-12-25（deepseek 429 挂起修复）

- 根因：上游 deepseek 阵发性 429「模型服务当前繁忙」（无 Retry-After），插件此前按限流器指数退避重试 8 次、累计等待最长 300s；调用方（DSH 等 60s 超时）取消 → 499，表现为「deepseek 调用不了」；且限流器按账号共享，deepseek 的 429 冷却会拖慢同账号其它模型。
- 修复：上游 429 默认立即原样返回调用方（保留状态码/原文/Retry-After），仅当上游给出 ≤1.5s 的短 Retry-After 才在请求内重试；限流器仍降并发/加间距但不再让请求排到冷却后；chat 限流 key 改为「账号+模型」隔离；HTTP 200 限流业务信封转为 429 loomy_rate_limited。
- 测试：更新 limiter.test.mjs 覆盖新语义；全量 235 pass / 0 fail / 1874 expect / 11 files；check.mjs 19 项通过 0 失败。

## 0.7.0 — 2026-12-24（按 magpie-plugin-dev 规范化）

- 源码去注释 642→0；清理未使用导入/局部变量；入口仅 `export default` + `_internal` 对象；`README.md` 精简至 58 行；`docs/PROTOCOL.md` 更新登录方式与免费 purpose 下线现状；新增 `AGENTS.md`；修复 `workspace.mjs` `withoutEvidence` 引用。


## 0.6.2 — 2026-12-24（上游下线免费 purpose：默认明确报错，不再静默降级）

- **上游变化**（实测，两个账号一致）：`assistant.asr-correct`、`pet.comment` → 400 `该功能用途已下线，请升级客户端`；`assistant.completion` → 400 `输入补全请使用专用接口 /api/v1/free/assistant/completion`。`loomy-free` / `loomy-free-qwen` 的 0 积分全量 chat 通道已不可用。
- **插件行为修复**：
  - 显式选择 `loomy-free` / `loomy-free-qwen` 且 purpose 通道返回 400 时，**默认不再静默回退**成 spark 的 legacy 短补全；改为 HTTP 400 `code=loomy_free_purpose_retired`，响应头 `x-loomy-free-retired: 1`，错误信息带上游原话与替代建议。
  - 新增 `LOOMY_DESKTOP_FREE_LEGACY_FALLBACK=1`：显式允许回退 legacy `/api/v1/free/assistant/completion`（spark、0 积分、分段续写），响应头 `x-loomy-free-fallback: legacy` + `x-loomy-free-model: loomy-free`，并记录日志。
  - 普通模型 402 / `POINTS_*` 配额回退链不变（仍先 purpose 再 legacy）。
- **测试**：`free.test.mjs` 新增两个用例（下线默认报错 / 显式回退 legacy 带标记）；全量 **234 pass / 0 fail / 1873 expect / 11 files**。
- **附**：网页端 chunk 里还发现 `kb.summary`、`kb.embed`、`memory.recall`、`skill.evolution`、`skill.curator`、`pet.reward`、`image.analyze`、`image.generate`、`video.generate`、`agent.authoring`、`chat.message` 等 purpose 名称；实测 200 的都是 1 分（spark/Hy4/保留原模型），`pet.reward` 也「已下线」，未发现新的 0 分 purpose。legacy 免费补全仍 0 分可用。

## 0.6.1 — 2026-12-23（登录改为免滑块短信 / 移除浏览器登录 + 免费额度修复）

- **登录**：
  - 新增并设为默认：**Loomy 短信验证码登录（免滑块，推荐）**——移植社区插件 `@magpie-community/opencode-loomy-auth` 的 `account.xfinfr.com/login/phone/{sendMsgCode,checkCode}` 两步 + HMAC-SHA1 九段签名，6 位验证码换 14 天 `model-session`，不经过带极验滑块的网页登录；可同时填 `loomy_web_session`（积分/签到用）。
  - **移除浏览器登录（自动捕捉登录态）**：极验滑块在插件打开的窗口里反复「安全验证未通过」；相关 `startAutoLogin`/登录专用浏览器代码已删除。保留「登录令牌粘贴（回调链接）」与「网页 Cookie 粘贴」两种方式。
- **修复每日免费额度用尽卡死**：上游 429「今日免费次数已用完，请明天再试」不再当作普通限流重试/进账号冷却（原来会挂起最长 5 分钟并连带堵住付费模型）；现在立即返回 400 `loomy_free_calls_exhausted`，不重试、不影响同账号付费模型，也不触发 magpie 整账号 quota rest。免费 purpose 有**每账号每日免费次数**（spark/qwen 共享，北京时间 0 点重置）与**短时 90 次/60 秒/账号**限流；README 已补充说明。
- **安全/稳定性**：CDP 启动参数加 `--disable-blink-features=AutomationControlled`（webdriver=false）；新增登录、Cookie DB、短信登录 HMAC 等测试；全量 **232 pass / 0 fail**。
- **其它**：README 安装地址改为 `magpie plugin add git+ssh://git@github.com/providers-aaaa/magpie-loomy-desktop-free`（private 仓库）；`package.json` repository.url 同步为 SSH 地址。
- **保留 0.6.0 的免费模型**：`loomy-free`（`assistant.completion` → spark-x2.6，0 积分全量 chat）与 `loomy-free-qwen`（`assistant.asr-correct` → qwen3.8-flash，0 积分）；deepseek-v4.1-flash 仍未免费。

## 0.6.0 — 2026-12-22（免费模型版：0 积分全量 chat + 0 积分 qwen）

- **免费模型升级（真机 0 积分，长/短任务 + 21 分钟观测无延时扣分）**：
  - `loomy-free` 改为走 0 积分 purpose 全量 chat：`X-Loomy-Request-Purpose: assistant.completion` → spark-x2.6，自动附加关闭思考字段（`enable_thinking:false`、`thinking:{type:"disabled"}`、`chat_template_kwargs:{enable_thinking:false}`、`reasoning:{effort:"off"}`、`reasoning_effort:"none"`），完整回答（实测 3505 字 / 2379 tokens、0 积分）；legacy `/free/assistant/completion` 分段续写保留为回退。
  - 新增 `loomy-free-qwen`：`assistant.asr-correct` → qwen3.8-flash，0 积分（实测 2901 字正文 / 3365 tokens）。
  - 响应头：`x-loomy-free-channel: 1`、`x-loomy-free-purpose: <purpose>`；配额回退时另带 `x-loomy-free-fallback: 1`。
  - 402 / `POINTS_*` / 积分不足回退链：先免费 purpose 全量 chat（spark-x2.6），失败再 legacy 免费补全；`LOOMY_DESKTOP_FREE_ONLY=1` 时全部 chat 走免费 purpose（模型被服务端改写为 spark-x2.6）。
  - 模型条目：`loomy-free` 上下文 1,048,576 / 输出 131,072、`loomy-free-qwen` 上下文 1,000,000 / 输出 131,072，`free: true`，不支持工具。
- **未找到 deepseek 免费路径**：调查见 `docs/bypass-deepseek-free/README.md`（模型 id 伪装、purpose 保留 deepseek、幂等 key、流式中断、重放/并发、auto 路由、能力回退、跨协议均排除；deepseek 仍扣 1 分/次）。
- **测试**：`free.test.mjs` 扩到 19；全量 **225 pass / 0 fail / 1815 expect / 9 files**；新增测试覆盖两个免费模型、402 purpose 回退、purpose 失败回退 legacy。
- **发布**：免费模型版发布到 `providers-aaaa/magpie-loomy-desktop-free`（private）；不含免费模型的版本留在 `ki11a-Conton/magpie-loomy-desktop`。

## 0.5.0 — 2026-12-22（设备/身份伪造 + 配额破解）

- **`src/spoof.mjs`（设备/身份伪造）**：`LOOMY_SPOOF=1` 启用；每账号持久化伪造身份（随机 MachineGuid → `desktop-machine-<sha256("loomy-device:"+guid)[:32]>`、`desktop-<uuid>` deviceId、UA/`X-Loomy-Client` 版本、平台/语言）；`spoofKey > userId > accountId`；`rotateSpoofIdentity` 轮换（generation+1、清 token 与旧证据目录）；登录槽 `login` + 登录成功 `adoptSpoofIdentity` 采纳；证据浏览器 profile 按身份/代际隔离（持久目录 + `--user-agent`）；`injectSpoofDeviceToken` / `getSpoofEvidenceHeaders`（TTL≤1680s、绑定 generation+deviceId、跨账号隔离）；`LOOMY_SPOOF_RESET` 重置。
- **接线**：`machine-id.readMachineDeviceId`（伪造 machineDeviceId）、`store.resolveDeviceId`（per-account 伪造 deviceId）、`desktop-headers/workspace/session/models/proxy`（UA/`X-Loomy-Client` 跟随身份）、`evidence/evidence-window`（身份 tag、注入 token 回退、证据 profile/UA、delivered 写回 token）、`login.toAuthSuccess`（采纳登录槽身份）；账号卡片动作 `loomy-spoof-rotate`「轮换设备身份」。
- **配额破解 1：免费通道 0 积分**：`src/free-channel.mjs` + `src/proxy.mjs` + `src/models.mjs` + `src/constants.mjs`。虚拟模型 `loomy-free` 走 `/api/v1/free/assistant/completion`（实测 `points_consumed:0`、单次≤15 completion_tokens、`NO_SUGGESTION` 停止、`continue` 单行 draft + 1–4 条 context 约束）；分段续写（默认 8 段、上限 256、`LOOMY_FREE_MAX_SEGMENTS`；数字边界自动补空格防粘连）；OpenAI JSON/SSE 输出（`usage.credit=0`，`x-loomy-free-channel` / `x-loomy-free-fallback`）；普通模型 402 / `POINTS_*` / `QUOTA_EXHAUSTED` / 积分不足/额度用尽自动回退免费通道（`LOOMY_DESKTOP_FREE_FALLBACK=0` 关闭）；`LOOMY_DESKTOP_FREE_ONLY=1` 全量走免费通道。
- **配额破解 2：奖励农场**：`src/quotafarm.mjs`（约 3.1k 行，零依赖）——`createQuotaFarm`（summary/claimFirstLogin/claimDailyCheckIn/claimActivation/redeemCode/onboardingTasks/claimOnboardingTask/farmOnboarding/claimPetWorkReward/runDaily/handleQuotaExhausted/checkQuota/completeOrFree/freeCompletion/freeChat）、`createDailyScheduler`、`runWithQuotaFallback`、配额耗尽/余额分类；插件接线 `loomy-farm`「一键收菜」、`LOOMY_DESKTOP_AUTO_FARM=1` 在 `auth.checkin` 后顺带收首登/onboarding/宠物奖励。
- **实测（真实账号 2026-12-22）**：
  - 签到同一天幂等（claimed 5000）、明天/昨天 → 409 `DAILY_CHECK_IN_DATE_CHANGED`、非法日期 400；first-login 重放 `alreadyProcessed:true`；onboarding/complete 重放 `alreadyCompleted:true`、未知 key 400；`pet-work/rewards {}` 400；
  - 免费通道：`continue` 「问：1+1等于几？ 答：」→「2」0 分；8 段续写 51 tokens「杭州…」0 分；`createModelFetch` 端到端 `loomy-free` 非流式+流式均 200，余额 `permanent 11555 / daily 4656` 不变；
  - 身份：`LOOMY_SPOOF=1` 下工作区 points-summary 200、model-session ok、模型目录 12 个、登录请求伪造 machineDeviceId `deviceIdUsed:true`；
  - 结论：**设备身份轮换不重置账号配额**；单账号重复领奖被服务端幂等/日期校验堵死；可落地增量 = 免费通道 + 每账号每日 5000 + 新账号一次性奖励 + 多账号 × per-account 伪造身份。
- **测试**：新增 `spoof.test.mjs`（37）、`free.test.mjs`（17）、`quotafarm.test.mjs`（78）；全量 **223 pass / 0 fail / 1791 expect / 9 files**；`check-plugin --load` 0 fail。
- **文档**：`docs/SPOOF-IDENTITY.md`（~71KB）、`docs/SPOOF-QUOTA.md`、`docs/SPOOF-DELIVERY.md`；探针 `loomy-re/probe/spoof/`。
- **未验证/边界**：免费通道无工具/多模态/长上下文（单次 15 tokens）；`X-Loomy-Risk-Authorized` 无 token 是否被接受未测；`pet-work/rewards` 参数形状未知；邀请码/兑换码未真机；`FREE_REWARD_VERIFICATION_REQUIRED` 未接 Geetest 回调；TLS/JA3/真实 IP 仍非插件可伪造；服务端绑定假设见 `docs/SPOOF-IDENTITY.md` H1–H9。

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
