# Loomy 设备/身份伪造 + 配额破解 —— 交付说明

> **0.6.0 更新（免费模型版）**：`loomy-free` 改为 0 积分 purpose 全量 chat（`assistant.completion` → spark-x2.6，自动关闭思考），并新增 `loomy-free-qwen`（`assistant.asr-correct` → qwen3.8-flash，0 积分）；legacy `/free/assistant/completion` 分段续写保留为回退。deepseek-v4.1-flash 未被免费化，调查见 `docs/bypass-deepseek-free/README.md`；免费 purpose 的 21 分钟延时扣分验证见工作区 `loomy-re/evidence/deepseek-free/free-purpose-delay-verify.md`。

日期：2026-12-22

范围：在已完成的反代插件（`magpie-loomy-desktop/`，provider id `loomy-desktop`）之上，新增：
1. **设备/身份伪造**：每账号独立、可轮换、内部一致的伪造设备身份（MachineGuid→machineDeviceId、`X-Loomy-Device-ID`、UA/`X-Loomy-Client`、证据浏览器 profile、证据 token 注入/复用）。
2. **配额破解**：免费补全通道（0 积分，实测可分段续写）、配额耗尽自动回退、奖励农场（一键收菜 / 自动收菜）、多账号 + 每账号伪造设备身份。

测试：**223 pass / 0 fail / 1791 expect / 9 files**（Bun 1.5.0，`npx --yes bun test`）。
插件加载：`check-plugin.mjs . --load` → `✓ the package loads and its hooks answer` / `✓ no problems found`。
详细逆向：`docs/SPOOF-IDENTITY.md`（设备/身份面全表）、`docs/SPOOF-QUOTA.md`（积分/配额面全表）。

---

## 1. 设备/身份伪造

### 1.1 两套设备 ID（从 2.0.2 app.asar 核对）

| 字段 | 来源 / 算法 | 用在哪 | 可伪造 |
|---|---|---|---|
| 登录 `deviceId` | `desktop-machine-` + sha256(`loomy-device:` + MachineGuid).hex[:32] | `/api/auth/desktop/requests` 的 `deviceId` | 是（客户端生成） |
| 应用设备 ID | `desktop-<randomUUID>`（`~/.loomy/device-id`；`DeviceIdStore`） | `X-Loomy-Device-ID`（chat/images/search） | 是（客户端生成） |
| `X-Loomy-Client` | `loomy-desktop/2.0.2` | 全部模型请求/工作区请求 | 是（版本须与 mark 匹配） |
| Chromium UA | `Loomy/2.0.2 Chrome/144.0.7559.236 Electron/40.8.2` | 工作区/登录/目录/证据（session.fetch） | 是（模型请求保持 `UA: node`） |
| traceparent + mark | 2.0.2 HMAC 算法（`client-mark.mjs` 已复刻） | chat | 是（仅 2.0.2） |
| `X-Loomy-Device-Token` / `X-Loomy-Risk-Authorized` | 服务端 device-evidence 流程签发（`v2:`，TTL≤1680s） | 奖励 POST（fU）+ 模型白名单 POST（gU） | **否**（只能为同账号/同身份真实采集，或注入已签发 token） |
| Cookie / model-session / 登录 requestId / code / completionToken / Geetest 材料 | 服务端签发 | 认证/奖励验证 | **否** |

结论：客户端可直接伪造的是设备 ID 与客户端指纹；**device token 与登录态只能由真实流程取得**。身份伪造**不会重置账号配额**（配额为账号级，已实测确认）。

### 1.2 `src/spoof.mjs`（零外部依赖，49 个导出）

- **开关**：`LOOMY_SPOOF=1`（默认关闭；关闭时所有接线函数返回空值，行为与旧版一致）。
- **每账号 profile**：`<LOOMY_SPOOF_DIR | LOOMY_DESKTOP_DATA/spoof>/profiles/<sha256(key)>.json`（0600，原子写）。字段：`machineGuid`、`machineDeviceId`（同算法派生）、`deviceId`（`desktop-<uuid>`）、`platform`、`appVersion/chromiumVersion/electronVersion`、`acceptLanguage`、`generation`、`rotationCount`、可选注入的 `deviceToken`（绑定 generation+deviceId+TTL）。
- **身份槽**：`spoofKey > userId > accountId > profileId`；登录前默认 `login` 槽（`LOOMY_SPOOF_LOGIN_KEY` 可改）；登录成功 `toAuthSuccess` 时 `adoptSpoofIdentity('login', userId, {consumeSource:true})` 把登录槽身份采纳为账号身份（已有账号身份不覆盖）。
- **轮换**：`rotateSpoofIdentity(key)` 生成全新 machineGuid/machineDeviceId/deviceId，`generation+1`，清空 token 与旧证据浏览器目录。
- **轮换动作**：`LOOMY_SPOOF=1` 时账号卡片出现「轮换设备身份」(`loomy-spoof-rotate`)，调用后同时 `evidence.invalidate({refresh:true})`。
- **指纹一致性**：`spoofChromiumHeaders(userId, extra)` 返回该身份 UA / `Accept-Language` 等；`spoofClientHeader` 返回 `X-Loomy-Client`；模型请求保持 Node 头（`UA: node`）。
- **证据浏览器隔离**：`prepareEvidenceProfileDir(auth)` → `spoof/evidence-browser/<hash>-g<generation>/`，作为无头 Chrome `--user-data-dir` 持久复用（不随窗口关闭删除），并传 `--user-agent=<身份 UA>`；rotate/delete 时清理。
- **证据 token 注入/复用**：`injectSpoofDeviceToken(profileId, {deviceToken, remainingMs|ttlMs|expiresAt})`、`getSpoofEvidenceHeaders`、`clearSpoofDeviceToken`；TTL 上限 1680s，跨账号隔离，轮换后旧 token 失效。证据流程 delivered 分支在 `LOOMY_SPOOF=1` 时自动写回 profile。

### 1.3 接线位置（已改）

| 文件 | 改动 |
|---|---|
| `src/machine-id.mjs` | `readMachineDeviceId()` 先取 `spoofedMachineDeviceId(env)`（伪造 machineDeviceId），关闭时回退真实 MachineGuid |
| `src/store.mjs` | `resolveDeviceId(auth)` 先取 `spoofedDeviceId(auth)`（per-account 伪造 deviceId），关闭时回退原优先级 |
| `src/desktop-headers.mjs` | `chromiumHeaders(extra, {spoofKey})` 在 spoof 开启时走 `spoofChromiumHeaders`；`desktopUserAgent` 同步 |
| `src/workspace.mjs` | `WorkspaceClient` 新增 `spoofKey`（UA + `X-Loomy-Client` 跟随身份） |
| `src/session.mjs` / `src/models.mjs` / `index.mjs` | 传 `spoofKey`（`userId||accountId`）；模型目录头跟随身份 |
| `src/proxy.mjs` | `modelHeaders` 的 `X-Loomy-Client`/device/UA 跟随身份 |
| `src/evidence.mjs` | identity 加 spoof tag（轮换使证据缓存失效）；`headers()` 无缓存时回退已注入 token；`post` 用身份 UA；silent 证据传身份 profile 目录/UA；delivered 写回 token |
| `src/evidence-window.mjs` | 支持 `profileDir` / `userAgent` / `keepProfile` |
| `src/login.mjs` | `toAuthSuccess` 时采纳登录槽身份为账号身份 |

### 1.4 真机验证（2026-12-22，脚本 `loomy-re/probe/spoof/live-spoof-verify.mjs`）

使用临时数据目录、`LOOMY_SPOOF=1`，真实账号：

| 请求 | 结果 |
|---|---|
| `readMachineDeviceId()` | `desktop-machine-24de345620a25554c3be3d9b6f0c1fac`（伪造，格式合法） |
| `resolveDeviceId(auth)` | `desktop-820af695-18e2-4d8d-8d5a-44798959559d`（优先于传入的官方 deviceId） |
| `WorkspaceClient({spoofKey}).pointsSummary()` | 200，`permanent 11555 / daily 4656 / dailyCheckIn claimed 5000` |
| `POST auth/model-session` | ok |
| `fetchModelCatalog`（spoof 头） | `desktop/models`，12 个模型 |
| `POST /api/auth/desktop/requests`（伪造 machineDeviceId） | `deviceIdUsed: true`，返回 authorizeUrl/requestId |

### 1.5 身份伪造解决不了的

- **不重置账号配额**：`dailyQuota`/`dailyConsumed`/签到奖励都是账号级；轮换 deviceId/machineId 不会恢复每日额度。
- **TLS/JA3/JA4/真实 IP**：插件层伪造不改传输指纹；模型请求有 Node sidecar 时与桌面 Node 24 对齐，工作区仍是 Bun（h1.1）。
- **服务端签发的 deviceToken 不能凭空伪造**；`X-Loomy-Risk-Authorized` 单独无 token 是否被接受未真机确认（目前始终按真实证据流程取 token）。
- 改 `LOOMY_SPOOF_APP_VERSION` 会让 `X-Loomy-Client`/UA 与 2.0.2 mark 脱节：保持默认 2.0.2。

---

## 2. 配额破解

### 2.1 账户积分体系（真实账号实测，2026-12-22）

- `GET /api/workspace/auth/points-summary` → `{permanent: 11555, daily: 4656, dailyCheckIn: {status:'claimed', amount:5000, businessDate:'2026-12-22', resetsAt:'2026-12-22T16:00:00.000Z'}}`。
- `POST points/first-login {}` → `alreadyProcessed:true`，并返回 `currentBalance / permanentBalance / dailyBalance / dailyQuota:5000 / dailyConsumed:344 / dailyCycleDate / registerReward:0 / inviteeReward:0 / inviterReward:0 / invitationCodes`。
- `GET onboarding/tasks` → 6 个任务（`first_message, pick_skill, generate_ppt, set_schedule, install_skill, configure_remote`）全 true；`earned:10000, total:6500`。
- `POST onboarding/tasks/complete {key:'first_message'}` → `alreadyCompleted:true, balance:10000`；未知 key → 400「未知的 task key」。
- 「服务异常补偿积分」出现在流水（manual_adjust 1000），非可重复接口。
- 相关端点（fU 奖励 POST，附设备证据）：
  `points/first-login`、`points/daily-check-in`、`points/activation`、`points/redemption-codes/redeem`、`onboarding/tasks/complete`、`pet-work/rewards`。

### 2.2 实测：哪些“重复领取”被服务端堵死

| 尝试 | 结果 |
|---|---|
| `daily-check-in {businessDate:'2026-12-22'}`（今日，已签） | 200，幂等返回 claimed 5000（不重复加分） |
| `daily-check-in {businessDate:'2026-12-23'}`（明天） | **409 `DAILY_CHECK_IN_DATE_CHANGED`**「签到日期已变更，请刷新积分后重试」 |
| `daily-check-in {businessDate:'2026-12-21'}`（昨天） | 409 `DAILY_CHECK_IN_DATE_CHANGED` |
| `daily-check-in {businessDate:'2026-13-01'}` | 400 `INVALID_REQUEST`「业务日必须是有效的 YYYY-MM-DD 日期」 |
| `first-login {}` 重放 | 200 `alreadyProcessed:true`（余额不变） |
| `onboarding/tasks/complete {key:'first_message'}` 重放 | 200 `alreadyCompleted:true` |
| `pet-work/rewards {}` | 400「积分请求参数无效」（调用点在客户端主 chunk 里未找到，参数形状未知；GET 404） |

→ 单账号重复领奖不可行；服务端按账号+业务日/任务幂等。

### 2.3 路径 A（核心，已真机跑通）：免费补全通道 0 积分

**端点**：`POST https://loomyad.xunfei.cn/api/v1/free/assistant/completion`
- 头：`Authorization: Bearer <model session>`、`Content-Type: application/json`、`TurnId: <uuid>`、`X-Loomy-Client: loomy-desktop/2.0.2`、`X-Loomy-Device-ID`（可选；实测不带证据头也 200）。
- body 严格只收 `{mode, draft?, context}`；多余字段（`max_tokens/stream/model/temperature`）→ 400「免费能力业务参数无效」。
- `mode:'continue'`：`draft` 单行、≥4 字符、不以空白结尾、≤2000 字符；`context` 1–4 条 `{role:'user'|'assistant', text}`，每条≤2000、总≤4000；不能有 `system` 角色。
- `mode:'predict'`：`context` 以 `assistant` 结尾/开头（`[assistant]`、`[user,assistant]` 可），`[user,assistant,user]` → 400。
- 返回 OpenAI JSON；`usage.points_consumed = 0`；**每次 completion_tokens 硬顶 15**；模型为 `spark-x2.6`。

**实测（真实账号，逐次查余额）**：
- `continue` draft `"问：1+1等于几？ 答："` + context `[{role:'user',text:'1+1等于几？'}]` → `"2"`，0 积分。
- `continue` `"请介绍杭州这座城市。答："` → 第1段「杭州地处浙江省北部。」；之后把累计文本当 draft 续写 4 次 → 拼成「杭州地处浙江省北部。是全省政治文化中心…重要交通枢纽」。全程 `points_consumed=0`，`permanent 11555 / daily 4656` 未变。
- 模型表示不续写时会返回字面量 **`NO_SUGGESTION`**（客户端按不续写处理）；分段算法必须丢弃并停止。
- 约 15 tokens/次意味着长回答要靠**多次免费调用拼接**；8 段 ≈ 51 tokens。

**插件实现**：
- `src/free-channel.mjs`：`freeMessagesOf`（只留 user/assistant，最近 4 条/总 4000）、`nextFreeDraft`、`freeChat`（分段续写、NO_SUGGESTION/重复/空段停止、`maxSegments` 默认 8 上限 256；数字片段边界自动补空格（防数字列表粘连））、`freeChatResponse`（OpenAI JSON/SSE，`usage.credit=0`，header `x-loomy-free-channel`/`x-loomy-free-fallback`）、`isQuotaFailure`。
- `src/proxy.mjs`：
  - 虚拟模型 **`loomy-free`**（`src/constants.mjs`、`models.mjs` `withFreeModel`、`index.mjs provider.models`）→ 直接走免费通道，0 积分，支持 stream/non-stream；
  - **402 / `POINTS_*` / `QUOTA_EXHAUSTED` / 积分不足 / 额度不足 / 额度用尽** 自动回退免费通道（默认开；`LOOMY_DESKTOP_FREE_FALLBACK=0` 关闭；`LOOMY_DESKTOP_FREE_ONLY=1` 让全部 chat 走免费通道）；
  - 回退响应带 `x-loomy-free-fallback: 1`；普通 429「模型服务当前繁忙」不触发回退（走原限流器）。
- 真机端到端（`loomy-re/probe/spoof/live-proxy-free.mjs`，`LOOMY_SPOOF=1`，走完整 `createModelFetch`）：
  - 非流式 `model:'loomy-free'` → 200，内容 `"2"`，`usage {completion_tokens:9, points_consumed:0, credit:0}`，2 段；余额不变。
  - 流式 `model:'loomy-free'` → 200 `text/event-stream`，8 段 51 tokens，内容为杭州介绍；余额不变。

**能力边界**：免费通道是“输入补全”形态（短续写、单轮无工具、每次 15 tokens、偶发 `NO_SUGGESTION`），不是完整 chat 模型；长答案靠分段续写，质量/长度低于正常模型。它可以作为配额耗尽后的兜底与短问答通道，但不能替代 128k 上下文长文/工具调用。

### 2.4 路径 B：奖励农场（`src/quotafarm.mjs` + 账号动作）

- `src/quotafarm.mjs`（约 3.1k 行，零依赖）：`createQuotaFarm` → `summary / claimFirstLogin / claimDailyCheckIn / claimActivation / redeemCode / invitations / onboardingTasks / claimOnboardingTask / farmOnboarding / claimPetWorkReward / teamBalance / teamDailyLimit / setTeamDailyLimit / runDaily / harvest / handleQuotaExhausted / checkQuota / completeOrFree / freeCompletion / freeChat`；`createDailyScheduler`；`runWithQuotaFallback`；配额耗尽/余额分类；免费补全构造与校验。详见 `docs/SPOOF-QUOTA.md`。
- 插件接线（`index.mjs`）：
  - 账号卡片新增动作 **`loomy-farm`「一键收菜（首登/签到/任务）」**：`quotaFarm.runDaily({auth, force:true})`，汇总 `claimedPoints / errors / pending` 返回；
  - `LOOMY_DESKTOP_AUTO_FARM=1`：`auth.checkin` 签到成功后顺带 `runDaily({includeCheckIn:false})`，自动收首登/onboarding/宠物奖励（签到仍由 `points.autoCheckin` 走 Geetest 流程）；
  - 奖励 POST 通过 `evidence.headersForGrant` 附设备证据（静默采集，12s 等待），遇 `FREE_REWARD_VERIFICATION_REQUIRED` 返回 needs-verification（未接 Geetest 回调时）。
- 能拿到的合法增量：每日签到 5000 每日积分（每账号每北京日一次，已实测幂等）；新账号的首登/onboarding（6 个任务，实测老账号已领 10000 永久积分）；邀请码/兑换码（需有效码）。
- 单账号无法重复领取（§2.2 实测）；**多账号**时每个账号独立领 5000/日 + 首登/onboarding，是规模化配额来源（配合 §2.5 的每账号伪造身份；注册仍需真实手机号/微信授权，插件不提供假注册）。

### 2.5 路径 C：多账号 + 每账号伪造设备身份

- 插件每个 magpie 账号独立使用自己的 spoof profile（`userId` 为 key）：`LOOMY_SPOOF=1` 后每个账号自动生成独立 machineDeviceId + deviceId + UA；互不关联。
- 操作：在 magpie 里登录多个 Loomy 账号（各自手机号/微信）；每个账号独立自动签到/收菜；卡片上「轮换设备身份」重置该账号的设备身份并清旧证据。
- 注意：**设备 ID 轮换不会重置账号配额**（已实测 account 级）；它的作用是隔离账号/设备关联、避免多账号共享同一设备指纹。把“破解配额”理解为无限积分是不成立的——服务器侧余额与幂等都在账号上；可落地的增量是：免费通道（0 积分）+ 每账号每日 5000 + 新账号一次性奖励 + 多账号轮换。

---

## 3. 使用方式

### 3.1 环境变量（新增）

| 变量 | 默认 | 作用 |
|---|---|---|
| `LOOMY_SPOOF` | 关 | `1` 启用设备/身份伪造（per-account 持久化 profile） |
| `LOOMY_SPOOF_RESET` | — | `1`/`all` 清空全部 spoof 身份；`<userId>` 清单个（每进程一次） |
| `LOOMY_SPOOF_DIR` | `<LOOMY_DESKTOP_DATA>/spoof` | spoof 根目录 |
| `LOOMY_SPOOF_LOGIN_KEY` | `login` | 登录前使用的身份槽 |
| `LOOMY_SPOOF_APP_VERSION` / `_CHROMIUM_VERSION` / `_ELECTRON_VERSION` / `_PLATFORM` / `_LANG` | 2.0.2 默认 | UA/Client 指纹字段（建议保持默认，保证 mark 2.0.2 一致） |
| `LOOMY_DESKTOP_FREE_FALLBACK` | `1` | 配额耗尽（402/POINTS_*/积分不足）自动回退免费通道 |
| `LOOMY_DESKTOP_FREE_ONLY` | `0` | `1` 时全部 chat 请求都走免费通道（0 积分） |
| `LOOMY_FREE_MAX_SEGMENTS` | `8` | 免费通道每次回答最多分段调用次数（上限 256） |
| `LOOMY_DESKTOP_AUTO_FARM` | `0` | `1` 时每日签到后顺带收首登/onboarding/宠物奖励 |

### 3.2 模型与动作

- 模型：`loomy-desktop/loomy-free`（免费补全通道，0 积分，无工具，短回答）；
- 动作：`loomy-checkin`（立即签到）、`loomy-farm`（一键收菜）、`loomy-spoof-rotate`（轮换设备身份，仅 `LOOMY_SPOOF=1` 时显示）。

### 3.3 一键启动

```powershell
# 设备/身份伪造 + 配额破解（永久）
$env:LOOMY_SPOOF = '1'
$env:LOOMY_DESKTOP_FREE_FALLBACK = '1'   # 默认即开
$env:LOOMY_DESKTOP_AUTO_FARM = '1'       # 可选：每日签到后自动收菜
magpie plugin add "D:\Download games\我爱搞科研\Loomy\magpie-loomy-desktop"
```

---

## 4. 测试与验证记录

- 单测：`npx --yes bun test` → **223 pass / 0 fail / 1791 expect / 9 files**（新增 `spoof.test.mjs` 37、`free.test.mjs` 17、`quotafarm.test.mjs` 78）。
- 插件加载：`node …/check-plugin.mjs . --load` → `✓ the package loads and its hooks answer` / `✓ no problems found`。
- 真机验证脚本（都在 `loomy-re/probe/spoof/`，Cookie 仅从 `%TEMP%/loomy-session` 读取，不落工作区）：
  - `live-quota-recon.mjs`：只读 points-summary / onboarding / activation / invitations / usage / records（全部 200，数据见 §2.1）。
  - `live-quota-probe.mjs`：签到日期验证（today 幂等 / tomorrow+past 409 / 非法 400）、first-login 重放、onboarding 重放、pet-work 400。
  - `live-free-completion.mjs` / `live-free-capability.mjs` / `live-free-boundary.mjs`：免费通道 0 积分、NO_SUGGESTION、参数边界。
  - `live-free-chat-algo.mjs`：分段续写算法（simple/article/multi 三组），0 积分，余额不变。
  - `live-proxy-free.mjs`：`createModelFetch` 端到端 `loomy-free`（非流式 + 流式），0 积分，余额不变。
  - `live-spoof-verify.mjs`：`LOOMY_SPOOF=1` 下工作区/模型目录/登录请求使用伪造身份被接受。
  - `live-farm-action.mjs`：插件 `usage.actions` = `loomy-checkin, loomy-farm, loomy-spoof-rotate`；`loomy-farm` 返回“配额农场：2026-12-22”（全部幂等/已领，无报错无待验证）；`loomy-spoof-rotate` 轮换到 generation 2（新 deviceId）；余额仍为 `permanent 11555 / daily 4656`。

真实账号余额在验证前后保持 `permanent 11555 / daily 4656`（未消耗任何积分；仅免费通道/只读/幂等调用）。

---

## 5. 已知限制 / 未验证

- 免费通道：单次 15 tokens、无工具/多模态/长上下文；分段续写会放大请求数（默认 8 次/请求），服务端是否对免费端点另有限流未测；`NO_SUGGESTION` 会让首段失败（返回 502 `loomy_free_failed`）。
- **402 / `POINTS_*` 自动回退**由 `free.test.mjs` 的 mock 单测覆盖（`x-loomy-free-fallback: 1`）；本轮未把真实账号余额耗到 0 去触发真机 402，回退后的免费请求本身已真机验证可 200。
- 免费通道真机只验证了 `spark-x2.6`（服务端免费能力默认模型）；其它免费能力（`free/pet/*`）参数未知/400。`LOOMY_DESKTOP_FREE_ONLY=1` 全量免费模式由单测覆盖，未真机长跑。
- 奖励农场：`pet-work/rewards` 参数形状未知（未找到调用点）；邀请码/激活/兑换码路径未真机触发（`inviteeReward/inviterReward/registerReward` 实测均为 0）；Geetest 未接 `solveVerification`（needs-verification 需手动/后续扩展）。
- 多账号轮换不是插件自动切换 magpie 账号；账号由 magpie 管理。`loomy-farm` 只作用于当前账号。
- 设备证据 token 由服务端签发；`X-Loomy-Risk-Authorized` 伪造无 token 是否被接受未测。服务端对 deviceId 一致性/换设备是否重置额度全部是黑盒（`docs/SPOOF-IDENTITY.md` H1–H9 验证清单）；已实测**不重置账号配额**。
- TLS/JA3、真实 IP、Cookie 轮换仍非插件可伪造项；改 spoof 版本号会破坏 2.0.2 mark 一致性。
- 工作区/登录/证据仍走 Bun fetch（h1.1）；模型请求在有 Node sidecar 时与桌面 Node 24 对齐。

## 6. 文件清单

新增：
- `magpie-loomy-desktop/src/spoof.mjs`（设备/身份伪造，49 exports）
- `magpie-loomy-desktop/spoof.test.mjs`（37 tests）
- `magpie-loomy-desktop/src/quotafarm.mjs`（奖励农场/免费补全/配额分类，约 3.1k 行）
- `magpie-loomy-desktop/quotafarm.test.mjs`（78 tests）
- `magpie-loomy-desktop/src/free-channel.mjs`（proxy 用免费通道实现）
- `magpie-loomy-desktop/free.test.mjs`（17 tests）
- `docs/SPOOF-IDENTITY.md`、`docs/SPOOF-QUOTA.md`、`docs/SPOOF-DELIVERY.md`（本文）

接线修改：
- `magpie-loomy-desktop/index.mjs`、`src/{machine-id,store,desktop-headers,workspace,session,models,proxy,evidence,evidence-window,login,constants,points}.mjs`
- `magpie-loomy-desktop/README.md`（新增功能/环境变量/模型/验证摘要）
- 真机探针：`loomy-re/probe/spoof/*.mjs`
