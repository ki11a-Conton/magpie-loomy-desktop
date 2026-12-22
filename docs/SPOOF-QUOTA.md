# Loomy 2.0.2 配额（积分）机制逆向 + 绕过/农场方案

> 负责人：quota-re（task-2） · 日期：2026-12-22 · 对应插件模块：`magpie-loomy-desktop/src/quotafarm.mjs`
>
> 证据等级（全文使用）：
> - **【客户端证实】**：来自 `E:\loomy\resources\app.asar` 解包产物（`loomy-re/app/electron/chunk-MYPSKMC3.js` = 下称 `MYP`，`chunk-2ADW5JLJ.js` = 下称 `2AD`，`chunk-OO4BA434.js` = 下称 `OO4`）与 `loomy-re/scratch/points-slice.txt` 的静态实现；行号/偏移量随包版本固定。
> - **【源码+真实账号】**：既有真实账号只读验证（`loomy-re/evidence/real-account-verification.md` 等）。
> - **【Lead 真机实测 2026-12-22】**：本轮用真实账号在会话内直接验证（见 §9）。
> - **【黑盒假设】**：服务端没有源码，只能推断；均标注需真机复测，禁止在文档里当作既成事实。
>
> 边界：本文与 `quotafarm.mjs` **不伪造积分余额**、不修改本地显示；余额完全由服务端 `points-summary` 决定。
> 本条线只做三件真事：**领奖励**（一次性/每日）、**走 0 积分免费补全通道**、**配额耗尽检测 + 切号/回退编排**。

---

## 0. 结论速览（按可行性排序）

| 排名 | 路径 | 可行性 | 证据等级 | 收益 | 代价/风险 |
|---|---|---|---|---|---|
| 1 | **免费补全通道** `POST /api/v1/free/assistant/completion`（`continue` 分段续写拼接） | ★★★★★ | 【Lead 真机实测】0 分、多次拼接成功 | 每次 ≤15 completion tokens，0 积分；可多段拼长文本 | 仅文本续写语义（无 tools/图片/流式），context ≤4 条/≤4000 字，单次约 15 token；无积分可扣，风控未知 |
| 2 | **每日/一次性奖励自动收割**：`daily-check-in` + `first-login` + `onboarding/tasks/complete` | ★★★★☆ | 【客户端证实】+【真实账号】+【Lead 实测】 | 签到实测 +5000 每日积分；首登/引导任务一次性积分（金额随活动） | 每日签到仅当天 date、幂等；首登一次性；引导任务需服务端验证真实行为，不可跳过；可能触发设备证据/Geetest |
| 3 | **多账号池 + 配额耗尽自动切号 + 每账号独立设备身份** | ★★★★☆ | 【客户端证实】+【集成实现】 | 把 N 个账号的每日/一次性额度合起来；402/`POINTS_*` 秒切 | 需要多个可登录账号；同设备多账号关联风险（图灵盾/设备证据）；单账号额度并不会因切号增加 |
| 4 | **邀请码 / 兑换码**（`points/activation`、`points/redemption-codes/redeem`） | ★★☆☆☆ | 【客户端证实】+【Lead 实测字段】 | 邀请/兑换奖励（金额未知） | 一次性；邀请码需真实来源；自邀/同设备/同手机是否被拒为黑盒；兑换码需真实码 |
| 5 | **设备/身份轮换重置奖励**（同账号换 deviceId / machineGuid） | ★☆☆☆☆（预期无效） | 【黑盒假设】 | 若奖励按设备绑定则可重复领 | 大概率按账号（userId+businessDate）绑定，轮换无效；换设备可能反触发风控，高风险 |
| 6 | **参数注入**：伪造 `businessDate`、瞎填 onboarding task key、额外 body 字段 | ☆（不可行） | 【Lead 实测】+【客户端证实】 | 无 | 昨天/明天签到 409 `DAILY_CHECK_IN_DATE_CHANGED`；未知 task key 400；首登/签到幂等；多余字段 400 |
| 7 | **`pet-work/rewards` / `free/pet/{comment,reward}`** | ☆（当前不可用） | 【Lead 实测】 | 无 | 前者空 body 400「积分请求参数无效」、GET 404；后者 `{}`/text/comment 均 400「免费能力业务参数无效」 |
| 8 | 改本地存储/伪造 `points-summary` 显示 | ☆（不可行） | — | 仅本地显示 | 上游计费/风控仍按服务端余额；不实现 |

**一句话结论**：服务端没有可利用的「重复领奖」漏洞可从客户端证实；真正能稳定拿到额度的只有
① **0 分免费补全通道**（Lead 已实测并可分段拼接）和 ② **把每月/每日/一次性奖励真实地领干净**；
多账号轮换只是把合法额度乘以账号数，不是单账号的无限额度。

---

## 1. 积分模型（`points-summary`）与消耗/重置

### 1.1 字段与归一化

`GET /api/workspace/auth/points-summary`（Cookie 鉴权）真实响应（`loomy-re/evidence/real-account-verification.md:17-21`）：

```json
{"permanent":11555,"daily":4991,"dailyCheckIn":{"status":"claimed","amount":5000,"businessDate":"2026-12-21","resetsAt":"2026-12-21T16:00:00.000Z"}}
```

| 字段 | 含义 | 重置/来源 | 客户端/插件处理 |
|---|---|---|---|
| `permanent` | 永久积分（不过期） | 购买/活动/奖励入账；实测短期消费不动它 | `points.mjs:40-52`、`quotafarm.mjs:825` |
| `daily` | 每日积分（每日重置） | 每日 00:00（北京时间）重置；`dailyCheckIn.resetsAt` 为 UTC `16:00:00.000Z`（= 北京次日 00:00） | `points.mjs:63-77` 用 `nextBeijingMidnightIso(now)` 兜底；`util.mjs:63-71` |
| `available`（插件归一为 `total`） | 总可用 = `permanent + daily` | 桌面端 PointsService 本地相加；`quotafarm.mjs:825-832` 兼容 `available`/`total` | `points.mjs:44-45` |
| `dailyCheckIn.status` | `available` 待签 / `claimed` 已签 / `inactive` 未开放 | 按 `businessDate`（北京时间日期） | `points.mjs:28-37`；`quotafarm.mjs:814-823` |
| `dailyCheckIn.amount` | 签到奖励额（真实账号实测 5000） | 活动/账号相关，**不要写死** | 同上 |
| `dailyCheckIn.businessDate` | 该签到状态所属日期 `YYYY-MM-DD` | **只接受今天**（见 §2.3） | 同上 |
| `dailyCheckIn.resetsAt` | 下一次重置时刻 ISO | UTC `16:00Z` | 同上 |

- 真实账号消费链路实测：两次 `spark-x2.6` chat（每次 `points_consumed:1`）后 `daily` 4991→4989，`permanent` 11555 不变（`docs/DELIVERY.md:57`、`loomy-re/evidence/real-account-verification.md:73`）。→ **短期优先扣每日积分；每日为 0 后是否扣永久积分，未在本轮完整验证（黑盒）**。
- 消耗来源：模型 SSE 末帧/非流式 JSON 的 `usage.points_consumed`（插件映射 `usage.credit`，`src/proxy.mjs:249` `streamWithPoints`、`src/proxy.mjs:308-314` `enrichPointsJson`）；图片/视频等按各自计费（真实图片 110/改图 185 分，见 `docs/DELIVERY.md:110-118`）。
- 网关兜底余额：`GET /api/v2/points/records?...` → `balance`（永久）、`dailyBalance`（每日），插件 `src/points.mjs:170-213`（非桌面端接口）。
- 积分流水/用量（只读）：`GET points/usage?timezone=Asia/Shanghai`（7 日）、`GET points/records?pageNo=&pageSize=&direction=debit|credit&granularity=chat|msg|purpose`（`MYP@376438-376568`；桌面端归一化见 `points-slice.txt:429-441,630-668`）。
- 团队池：`GET team/points/balance`（`currentBalance`/`totalEarned`/`totalConsumed`/`dailyLimitPoints`/`dailyConsumedPoints`/`dailyRemainingPoints`/`dailyLimitEnabled`/`dailyLimitTimezone`，`points-slice.txt:421,781-784`）；`team/points/daily-limit` 仅团队管理员可设（`points-slice.txt:495-502,947-959`）。**个人配额不是团队池**；`POINTS_DAILY` 是「今日团队个人额度已用完」，只能等北京时间次日 0 点重置/切账号，不能通过改限额给自己加额度。

### 1.2 配额耗尽错误语义（上游模型通道）

客户端错误分类器（`chunk-REFGLAWF.js`）与 `client-surface-audit.md:122-134`：

| 错误 | 触发 | 建议动作（`quotafarm.mjs`） |
|---|---|---|
| HTTP 402 | 积分不足/额度受限；真实账号本轮未触发 402 样本，插件映射为 `loomy_points`（`proxy.mjs:355-358`） | `claim-rewards` → `switch-account` → `free-channel` |
| `POINTS_PERSONAL` | 个人积分余额不足（文本「积分余额不足」） | 同上（先看当日签到/首登是否可领） |
| `POINTS_TEAM` | 团队积分余额不足 | 切号/免费通道（管理员充值） |
| `POINTS_DAILY` | 今日团队个人额度已用完 | `wait-reset`（北京时间次日 0 点）→ 切号 → 免费通道 |
| `QUOTA_EXHAUSTED` / `PAYMENT_REQUIRED` / `insufficient_quota` / `quota_exceeded` | 模型服务可用额度不足/支付要求 | 切号/免费通道 |

文案归一化依据：`chunk-REFGLAWF.js` 的 `POINTS_*` 映射、`客户端分类器`（`POINTS_DAILY`=「今日团队个人额度已用完」、`POINTS_TEAM`=「团队积分余额不足」、`POINTS_PERSONAL`=「积分余额不足」）；我们的 `classifyQuotaExhaustion` 逐条对齐（`quotafarm.mjs:425-469`）。

---

## 2. 奖励 / 配额端点全表

> 工作区 base：`https://loomy.xunfei.cn`，统一前缀 `/api/workspace/`；鉴权 Cookie `loomy_web_session`；
> 统一信封 `{success:true,data}` / `{success:false,code,error}`（`src/errors.mjs:35-56`；桌面 `Dr.request` 见 `MYP@367xxx`、`points-slice.txt:226-276`）。
> 工作区头对齐桌面 `createWorkspaceFetch`（`MYP@449119-450716`）：`Accept: application/json`、`X-Loomy-Client: loomy-desktop/2.0.2`、`Cookie`；**POST 加 `Origin`**；
> **仅奖励 POST（fU）** 附设备证据头 `X-Loomy-Device-Token` / `X-Loomy-Risk-Authorized`（`headersForGrant`）与可选 `X-Loomy-Reward-Verification`；GET 不带证据/验证头。
> 模型 base：`https://loomyad.xunfei.cn/api/v1`，`Authorization: Bearer <model session>`。

### 2.1 奖励/额度端点

| # | 方法 路径 | 鉴权/头 | Body | 证据/验证 | 响应 `data` 形状 | 限次/幂等（证据） | 来源 |
|---|---|---|---|---|---|---|---|
| 1 | `GET auth/points-summary` | Cookie；GET（无 Origin） | — | 无 | `{permanent,daily,dailyCheckIn?}`（`available` 本地算） | 只读 | `MYP@376357`；`points.mjs:39-52`；真实响应 `real-account-verification.md:17-21` |
| 2 | `GET points/usage?timezone=Asia/Shanghai` | Cookie | — | 无 | 原始 `{timezone,today,days[7],total,current,yesterday}`；桌面归一化补 `average/todayShare/changePercent` | 只读；`timezone` 必填合法时区 | `MYP@376438`；`points-slice.txt:634-646` |
| 3 | `GET points/records?pageNo=&pageSize=&direction=&granularity=` | Cookie | — | 无 | `{pageNo,pageSize,total,list:[{direction,points,description,purpose,...}]}` | 只读；`pageSize` 1-100；`direction∈debit|credit`；`granularity∈chat|msg|purpose` | `MYP@376477` 起；`points-slice.txt:429-441` |
| 4 | `GET invitation-codes` | Cookie | — | 无 | `{list:[{inviteCode,usedCount,maxUses,status}]}` | 只读 | `MYP@377318`；`points-slice.txt:449-450` |
| 5 | `GET points/activation` | Cookie | — | 无 | `{activated, appliedInvitationCode}` | 只读 | `MYP@377372`；`points-slice.txt:450-451` |
| 6 | `GET onboarding/tasks` | Cookie | — | 无 | `{tasks:{key:boolean}, earned, total}`；已知 key 仅 6 个 | 只读；key 过滤见 §4 | `MYP@378281`；`points-slice.txt:489-490,847-852` |
| 7 | `GET team/points/balance` | Cookie（团队上下文） | — | 无 | `{teamId,currentBalance,totalEarned,totalConsumed,dailyLimitPoints,dailyConsumedPoints,dailyRemainingPoints,dailyLimitEnabled,dailyLimitTimezone}` | 团队账号；个人账号不适用 | `MYP@376357`（`summary(true)`）；`points-slice.txt:774-786` |
| 8 | `GET team/points/daily-limit` | Cookie；团队管理员语义 | — | 无 | `{teamId,enabled,dailyLimitPoints,timezone}` | 仅团队；服务端校验 `teamId` 一致 | `MYP@378454`；`points-slice.txt:947-953` |
| 9 | `PUT team/points/daily-limit` | Cookie；团队 owner | `{enabled:boolean, dailyLimitPoints:int≥(enabled?1:0), timezone}` | 无（非 fU） | 同 #8 | 仅团队管理员可设；**不会增加个人总额度**，只是给团队成员设上限 | `MYP@378514`；`points-slice.txt:953-959` |
| 10 | `POST points/first-login` | Cookie + Origin | `{}` | **fU**：证据头；可选 `X-Loomy-Reward-Verification` | `{alreadyProcessed, rewardProtection?:{rewardGranted?, rewardVerification?}, dailyQuota?, dailyConsumed?, registerReward?, inviteeReward?, inviterReward?, invitationCodes?}` | 一次性；Lead 实测重放返回 200 `alreadyProcessed:true`（含 `dailyQuota:5000`、`dailyConsumed`、`registerReward`/`inviteeReward`/`inviterReward`、`invitationCodes`）；新账号首次可能触发 `rewardProtection.rewardVerification` | `MYP@377830`；`points-slice.txt:470-474,830-840`；`vT` `points-slice.txt:680-688` |
| 11 | `POST points/daily-check-in` | Cookie + Origin | `{businessDate:"YYYY-MM-DD"}` | **fU**：证据头；可选 `X-Loomy-Reward-Verification` | `{dailyCheckIn:{status:"claimed",amount,businessDate,resetsAt}}` | **只能今天**：明天/昨天 409 `DAILY_CHECK_IN_DATE_CHANGED`（Lead 实测）；今天重放幂等 claimed；可 409 `FREE_REWARD_VERIFICATION_REQUIRED`（Geetest）；`DAILY_CHECK_IN_INACTIVE` 表示未开放 | `MYP@377563`；`points-slice.txt:459-469,818-830`；Lead 实测 |
| 12 | `POST points/activation` | Cookie + Origin | `{inviteCode}` | **fU**：证据头；可选验证头 | `{activated:boolean, alreadyActivated:boolean}` | 一次性（已激活返回 `alreadyActivated`）；邀请码必填、去空白、≤128 字符、无控制字符（桌面 `zr` 校验） | `MYP@377426`；`points-slice.txt:451-458,811-817` |
| 13 | `POST points/redemption-codes/redeem` | Cookie + Origin | `{code}` | **fU**：证据头；可选验证头 | `{redeemed:boolean, points:number, targetType:string, senderName:string}` | 兑换码必填、去空白、≤128 字符、无控制字符；是否一次性/能否重复由服务端决定（黑盒） | `MYP@378145`；`points-slice.txt:481-488,840-847` |
| 14 | `POST onboarding/tasks/complete` | Cookie + Origin | `{key}` | **fU**：证据头；可选验证头 | `{alreadyCompleted:boolean, balance:number}`（客户端把 `balance` 归为 `earned`） | key 仅允许 6 个；未知 key → 400「未知的 task key」（Lead 实测）；任务未完成 → 400 code `200047`；重放 `alreadyCompleted:true`（Lead 实测）；`FREE_REWARD_REJECTED` 表示账号不满足；验证触发同上 | `MYP@378334`；`points-slice.txt:490-494,853-876`；Lead 实测 |
| 15 | `POST pet-work/rewards` | Cookie + Origin | 未知（客户端无调用点；fU 正则里出现） | **fU**：证据头；可选验证头 | 未知 | Lead 实测：POST 空 body `{}` → 400「积分请求参数无效」；`GET pet-work/rewards` → 404。**当前不可用**，`quotafarm.claimPetWorkReward` 仅保留可调用骨架与可注入 body | `MYP@448983` 的 fU；`points-slice.txt:1880`；Lead 实测 |
| 16 | `POST points/reward-verification/verify` | Cookie + Origin | `{verificationId, lot_number, captcha_output, pass_token, gen_time}` | **非 fU**：**不带**证据头/验证头（桌面 GT 仅 fU 才注入；`device-evidence-deep-dive.md:169-171`、`endpoint-inventory.json`） | 桌面端忽略返回值，成功即继续重放 | 验证材料来自 Geetest v4；`FREE_REWARD_VERIFICATION_INVALID` 时可重取材料（桌面 `maxAttempts=3`） | `MYP@377915`；`points-slice.txt:475-480,360-379` |

### 2.2 模型/免费端点

| # | 方法 路径 | 鉴权/头 | Body | 证据 | 响应 | 限次/实测 | 来源 |
|---|---|---|---|---|---|---|---|
| 17 | `POST /api/v1/free/assistant/completion` | `Authorization: Bearer <model session>`；`Content-Type: application/json`；`TurnId: <uuid>`；`X-Loomy-Device-ID`；`X-Loomy-Client`；POST 可附证据（gU，缓存头） | **严格只有** `{mode:"continue"|"predict", draft?, context}`；`context` 1-4 条 `{role:"user"|"assistant", text}`，每条 ≤2000 字符、总 ≤4000，**不能有 system** | 可选（gU POST）；无 `X-Loomy-Request-Purpose` | JSON：`{choices:[{message:{content}}], usage:{points_consumed:0, completion_tokens:≤15}, model:"spark-x2.6"}`（实测） | `continue`：draft 单行、≥4 字符、≤2000、不以空白结尾，至少 1 条 user；`predict`：无 draft、context 以 assistant 结尾（`[assistant]` 或 `[user,assistant]`）。**每次 ≤15 completion tokens、0 积分**；Lead 实测可分段续写拼接；多余字段（max_tokens/stream/model/temperature）→ 400「免费能力业务参数无效」；换行 draft → 400 | `2AD@1648236`（`bH`）、`2AD@1648368`（`vH`）、`2AD@1650849-1651900`（`InputCompletionModel` 请求体/头/解析、5s 超时、32768 字节上限）；`2AD@1648857-1649300`（InputCompletionService 校验、60 次/60s 客户端限速）；Lead 真机实测 |
| 18 | `POST /api/v1/free/pet/{comment\|reward}` | Bearer + 证据（gU） | 未知 | 可选（gU POST） | 未知 | Lead 实测：`{}`、text、comment 均 400「免费能力业务参数无效」→ **暂不可用** | gU 正则 `MYP@454982`；`endpoint-inventory.json` `model.free-pet`（无调用点）；Lead 实测 |
| 19 | `POST /api/v1/chat/completions`（付费对照） | Bearer；`X-Loomy-Client/Kernel/Request-Id`、traceparent、ChatId/TurnId/MsgId、Device-ID、证据（gU） | OpenAI chat（`stream_options`、`store:false` 等） | 可选（gU POST） | SSE/JSON；`usage.points_consumed`；402 积分不足 | 受 429 限流（真实：20 并发安全、30 并发 20×200+10×429，`docs/REVERSE-ENGINEERING.md:286`、§12）；3 MiB body 上限 | `docs/REVERSE-ENGINEERING.md:44-55,130-136`；`proxy.mjs:249-314,348-370` |

### 2.3 关键结论（已实测）

- **日期不能穿越**：`daily-check-in.businessDate` 只能是今天（Asia/Shanghai）；前天/明天 409 `DAILY_CHECK_IN_DATE_CHANGED`（Lead 实测）。今天重放幂等返回 `claimed`（真实账号 2026-12-21 已验：`real-account-verification.md:24`；Lead 2026-12-22 再验）。
- **首登一次性**：重放 200 `alreadyProcessed:true`（Lead 实测）；客户端 `firstLogin` 在 `PointsService.run` 中走 reward 队列但无 `rewardKey`（`points-slice.txt:830-832`）；`verifiedFirstLogin` 走 `Rewards.verify`。
- **签到/任务重复领**：服务端幂等/已完成返回 `claimed`/`alreadyCompleted`，客户端无「重复领取」漏洞可证实。
- **奖励响应可能带验证挑战**：`first-login` 的成功响应可能在 `data.rewardProtection.rewardVerification` 里要求先验证（客户端 `vT`：`points-slice.txt:680-688`，无 verificationId 时抛 `FREE_REWARD_VERIFICATION_REQUIRED`）。

---

## 3. 奖励安全验证（Geetest）与设备证据

### 3.1 路径清单（与原版一致）

- **fU = 奖励路径（POST，附设备证据头）**（`MYP@448983-449119`；`points-slice.txt:1880`；插件 `src/constants.mjs:72-76`）：
  ```
  points/first-login | points/daily-check-in | points/activation | points/redemption-codes/redeem
  onboarding/tasks/complete | pet-work/rewards
  ```
- **gU = 模型通道附证据路径（仅 POST + 缓存头）**（`MYP@454982`；`client-surface-audit.md:78-80`）：
  ```
  chat/completions | responses | messages | models/<id>:(streamGenerateContent|generateContent)
  images/(generations|edits) | videos | search/tencent
  free/(pet/(comment|reward) | assistant/completion) | athena/chat/completions
  conversations/<id>/title/generate
  ```
- 工作区 `createWorkspaceFetch`（`GT`，`MYP@449119-450716`）：
  - 校验 URL 必须落在配置的 `/api/workspace/` 下；删除入站 `Authorization`/`token`/`X-Loomy-Device-Token`/`X-Loomy-Risk-Authorized`；写 `X-Loomy-Client`；
  - `m = POST && fU.test(path)`；**只有 m** 时 `await headersForGrant()` 并写入两个证据头；非 m 删除 `X-Loomy-Reward-Verification`；
  - 非 GET/HEAD 加 `Origin`；`credentials: include`（有 session 时 omit）；`redirect:'error'`；`cache:'no-store'`。
  - 证据头由 `DeviceEvidenceService.headersForGrant` 取得（`risk-slice.txt`、`device-evidence-deep-dive.md:146-173`）：缓存 → 后台 silent 采集（腾讯图灵盾 H5，`tencent-h5-20261125-v2`；实测 4.3-7.7s delivered），TLS 上的 `X-Loomy-Device-Token` 最长 1680s（`src/constants.mjs:47-52`）；403 `DEVICE_EVIDENCE_CONSENT_REQUIRED` 表示需重新同意（30 分钟冷却）；**证据 token 与账号 + generation + consent 版本绑定**（`evidence.mjs:221-235,329-343`）。
  - 图灵盾页面自述用途：「用于 Loomy Website 免费积分及 Core 资源请求的风险识别」（`real-account-verification.md:89-91`）→ **免费积分与设备证据强相关；农场领取奖励时更需要保持每账号独立、稳定、真实的证据环境。**

### 3.2 `FREE_REWARD_VERIFICATION_REQUIRED`（Geetest v4）流程

1. 奖励 POST（`daily-check-in` / `first-login` / `activation` / `redeem` / `onboarding:complete` / `pet-work:rewards`）被风控 → 响应 `code:"FREE_REWARD_VERIFICATION_REQUIRED"`（HTTP 409，`points-slice.txt:287`；`device-evidence-deep-dive.md:197-199`），并携带：
   ```json
   {"verificationId":"...", "captchaId":"...", "expiresAt": 1799999999999}
   ```
   字段位置：顶层或 `data`（桌面 `Cq`：`points-slice.txt:223-225`；`MYP@367751`）；首登成功响应则在 `data.rewardProtection.rewardVerification`（`vT`）。
2. 桌面 `RewardVerification`（`MYP@371863-374900`；`points-slice.txt:305-402`）：
   - 校验 `verificationId`（`/^[A-Za-z0-9_.:-]{8,256}$/`）、`captchaId`（`/^[A-Za-z0-9_-]{1,128}$/`）、`expiresAt`（必须可解析且未过期）；否则 `FREE_REWARD_VERIFICATION_UNAVAILABLE/INVALID`。
   - 用 `verifyWindow`（桌面端独立 470×560 隐藏窗口 + `data:` 隔离页 + CSP 仅 `static.geetest.com`/`gcaptcha4.geetest.com`，随机 partition `loomy-risk-<uuid>`）加载 `gt4.js`，`initGeetest4({captchaId, product:"bind", language:"zho", https:true})`，成功后取 `getValidate()` → `{lot_number, captcha_output, pass_token, gen_time}`。
   - `POST points/reward-verification/verify` body `{verificationId, ...materials}`；成功后带 `X-Loomy-Reward-Verification: verificationId` **重放**原奖励 POST（并附设备证据头）。
   - 重试：verify 返回 `FREE_REWARD_VERIFICATION_INVALID` 时重新取材料，`maxAttempts=3`；`expiresAt` 到期、或 `verifyWindow` 不可用/主窗口不在前台则延迟/取消（`FREE_REWARD_VERIFICATION_CANCELLED`）；错误码文案见 `src/constants.mjs:33-39`、`points-slice.txt:277-278`。
3. 插件/农场侧接口：
   - `quotafarm` 依赖注入 `solveVerification(challenge, {signal, attempt, reward})` → 返回材料或 `null`（取消）；或直接调用返回的 `resume(materials)` 回调（由 UI/Geetest 页驱动）。
   - **无法自动过极验**：`solveVerification` 是用户/浏览器验证回调；无回调时返回 `needs-verification` + `resume`，不虚报领取。
   - 现成插件 `src/points.mjs:309-350` 的 `GeetestServer` 可作为 Lead 接 `solveVerification` 的桥（打开本地验证页 → 完成 → 回调材料）；`quotafarm` 也保留 `pending` 供 UI 展示「待安全验证」。
4. 相关错误码（`client-surface-audit.md:130`、`points-slice.txt:277-278`）：`FREE_REWARD_REJECTED`（账号不满足）、`FREE_REWARD_VERIFICATION_REQUIRED`（需验证）、`FREE_REWARD_VERIFICATION_INVALID`（材料无效/过期）、`FREE_REWARD_VERIFICATION_UNAVAILABLE`（服务不可用/无窗口）、`FREE_REWARD_VERIFICATION_CANCELLED`（取消）、`CAPTCHA_CANCELLED`。另：`200047`=引导任务未完成；`DAILY_CHECK_IN_DATE_CHANGED`/`DAILY_CHECK_IN_INACTIVE` 来自渲染层签到卡（`loomy-re/app/dist/assets/app-5A8HkEoz.js@643922`）。

---

## 4. Onboarding（新手任务）机制

### 4.1 任务 key 与触发/验证

桌面常量（`MYP@386911-386920`；`points-slice.txt:660`）：

```js
Jb = ["first_message","pick_skill","generate_ppt","set_schedule","install_skill","configure_remote"]
qq = ["first_message","pick_skill","generate_ppt"]   // 客户端 claimVerifiedTask 会 200047 重试
Uq = "200047"                                         // 任务尚未完成
```

| key | UI 文案（`settings-page-CcjxpazP.js@66898`） | 客户端何时调用 `completeTask` | 服务端如何判定（推断/证据） |
|---|---|---|---|
| `first_message` | 发送你的第一条消息 | 运行完成事件：`taskCompletion` 返回 `hasUserVisibleResult` 且非 background → `PM(x,Se)` 产出该 key → `claimVerifiedTask`（`2AD@2287109-2287300`；`MYP@485167-485401`；`OO4@228070-228270`） | 服务端校验该账号是否存在真实完成的 run/助手可见结果（客户端在 `run.completed && !requiresInput` 才上报；`200047` 表示尚未满足） |
| `pick_skill` | 试试选择一个技能 | 同上；`taskCompletion.onboarding.selectedSkill`=用户文本命中 `使用「…」技能（…）` 正则（`MYP@485029-485167`） | 服务端校验对话/运行中是否有技能使用证据 |
| `generate_ppt` | 生成第一份 PPT | 同上；`taskCompletion.onboarding.publishedPresentation`=本轮 assistant 消息含 `application/vnd.openxmlformats-officedocument.presentationml.presentation` 的 artifact（`MYP@485103-485167`） | 服务端校验是否真的产出了 PPT artifact |
| `set_schedule` | 设置定时任务 | `createConversationSchedule` 创建成功后直接 `completeTask("set_schedule")`（`2AD@2302748-2302811`） | 服务端校验定时任务记录 |
| `install_skill` | 在技能广场安装一个技能 | `installMarketplaceSkill` 安装成功后直接 `completeTask("install_skill")`（`2AD@2302940-2303004`） | 服务端校验技能安装记录 |
| `configure_remote` | 配置远程控制 | 远程渠道 `onConfigured` 回调 `completeTask("configure_remote")`（`2AD@2300326-2300340`） | 服务端校验远程渠道配置 |

- `PointsService` 流程（`points-slice.txt:847-876`；`MYP@389490-398000`）：
  - `onboarding()` → `GET onboarding/tasks` → 只保留 `Jb` 中且响应里存在的 key（布尔值）。
  - `completeTask(key)`：本地 `taskDone` 去重；`client.completeTask(key,{verificationId})` → 返回 `{alreadyCompleted, balance}`（客户端命名为 `earned: balance`）；`FREE_REWARD_REJECTED`/`FREE_REWARD_VERIFICATION_CANCELLED` 不重试且清 `taskDone`；其它错误清除 `taskDone` 允许重试；`rewardKey:"onboarding:<key>"` 进入奖励队列。
  - `claimVerifiedTask(key)`：只对 `qq` 三个 key，遇 `200047` 等待 3s（`retryDelayMs=3000`）重试一次。
  - `claimOnboarding(key)`（UI「验证并领取」/待验证补领）：清本地去重 + 清 pending 后直接 `completeTask`。
- **Lead 真机实测 2026-12-22**：测试账号 `onboarding/tasks` 已全部 `true`；`completeTask` 重放返回 `alreadyCompleted:true`；未知 key 返回 400「未知的 task key」。
- 结论：6 个任务都是一次性、以**账号**为维度、由服务端校验真实行为；客户端只在真实操作完成后才调用 `completeTask`；`200047` 说明「服务端没看到对应行为」。
  - 理论绕过只能是「直接调 complete 端点试探服务端是否只校验 key」——**本轮实测重放仅返回 alreadyCompleted，不是可重复领取**；未完成 key 的伪造调用预期 400/`200047`（**黑盒假设，需真机用已有一两个未完成任务的小号验证**）。`quotafarm.farmOnboarding` 会如实归为 `incomplete`/`rejected`，不重试（`200047` 按客户端规则最多等 3s 重试一次）。

---

## 5. 免费补全通道（0 积分，核心绕过路径）

### 5.1 源码事实（输入补全，不是 chat）

`InputCompletionModel`（`2AD@1650849-1651900`）：

```js
POST `${baseUrl}/free/assistant/completion`
headers: { "Content-Type":"application/json", Authorization:`Bearer ${session}`, TurnId: randomUUID(), ...X-Loomy-Device-ID }
body: JSON.stringify({ mode, ...(mode==="continue" ? { draft } : {}), context })
timeout: 5s（客户端）；读取上限 32 KiB；解析 JSON choices[0].message.content
```

桌面 `InputCompletionService`（`2AD@1648236-1649300`）的校验/清洗：
- `mode ∈ {continue,predict}`；`context ≤4` 条，每条 `{role:"user"|"assistant", text}` 非空且 ≤2000 字符，总 ≤4000；**没有 system/tool**。
- `continue`：`prefix`（即 draft）≥4 字符、不以空白结尾（否则客户端直接拒），请求里 `draft = prefix.slice(-2000)`；`context` 至少 1 条 user。
- `predict`：`prefix` 必须为空；`context` 以 assistant 结尾。
- 响应清洗 `vH`（`2AD@1648368`）：去 `<已回答|已输入|回答|续写>` 标签、`NO_SUGGESTION` → 空、去成对引号、去掉回显 prefix、只留首行、折叠空白；`continue` 结果 >15 字符或 `predict` >40 字符视为无效（客户端展示层限制）。
- 客户端限速：60 次 / 60 秒（`InputCompletionService.complete`，`2AD@1649175` 起）。**该限速在客户端渲染/服务层，服务端是否另有限流未知。**

### 5.2 Lead 真机实测（2026-12-22）

- 端点：`POST https://loomyad.xunfei.cn/api/v1/free/assistant/completion`，模型 `spark-x2.6`；返回 `HTTP 200`、`usage.points_consumed: 0`、余额不变（不扣每日/永久）。
- body 严格只收 `{mode, draft?, context}`；`max_tokens/stream/model/temperature` 等多余字段 → 400「免费能力业务参数无效」。
- `continue`：`draft` 单行、≥4 字符、不以空白结尾、≤2000 字符；`context` 1-4 条 `{role:user|assistant,text}`、每条 ≤2000、总 ≤4000、不能有 system；`draft` 带换行 → 400「免费能力业务参数无效」。
- `predict`：`context` 以 assistant 结尾（`[assistant]` 或 `[user,assistant]` 可）。
- 单次 `completion_tokens` 硬顶 **15**（约 5-15 个汉字/次）。
- **分段续写拼接实测**：第 1 次 `draft="请介绍杭州这座城市。答："` + `context=[{role:"user",text:"请介绍杭州这座城市"}]` → `"杭州地处浙江省北部。"`；之后 `draft=累计文本`（去换行、≤2000）、同一个 context → 每次追加 5-8 字；4 次拼到 `"杭州地处浙江省北部。是全省政治文化中心…重要交通枢纽"`，全程 `points_consumed=0`。
- `/api/v1/free/pet/{comment,reward}`：`{}`、text、comment 均 400「免费能力业务参数无效」→ 暂不可用（不再投入时间）。

### 5.3 可落地用法（`quotafarm.mjs` 已实现）

- **单次**：`freeCompletion({ messages | context, draft?, mode?, auth | getAuth | token, fetchImpl, ... })` → `{ok:true, content, pointsConsumed, charged, model, usage, draft, context}`；失败不抛，返回 `{ok:false, kind, code, status, message, quota?}`。
- **分段续写（核心）**：`freeChat({ messages, maxSegments=8, maxChars=2000, draft?, ... })`：
  - 首段 draft 缺省按实测 pattern 由最后一条 user 文本推导：`最后一条 user 文本（单行）+ 。（若末字不是句末标点）+ 答：`；e.g. `请介绍杭州这座城市` → `请介绍杭州这座城市。答：`。
  - 每段成功后把累计文本（尾部 ≤2000 字符、换行→空格、去尾部空白）作为下一段 `draft`，`context` 保持不变；直到 `maxSegments` / `maxChars` / 空片 / 重复片 / `stopSequences` / `stopWhen` / draft 过短。
  - `continue` 的 `buildFreeCompletionBody` 严格拒绝换行 draft、空白结尾、<4 字符、system 角色、超限 context；`freeChat` 内部自动裁剪 `messages`（只留 user/assistant，最多 4 条、每条 2000、总 4000）并清洗 draft，避免 400。
  - 防重复：空片停止；与上一片相同或累计文本以该片结尾 → `stopReason:"repeated"`；`NO_SUGGESTION` → 空片停止。
  - 失败会抛出 `QuotaFarmError`/`FreeCompletionValidationError` 并带 `.partialText/.pieces/.calls`（已拿到的段仍可取回）；网络/超时同段默认重试 1 次（`maxRetriesPerSegment`）。
  - 响应也兼容 `text/event-stream`（SSE delta 聚合）与 `usage.points_consumed`/`usage.credit` 字段。
- **与付费通道的关系**：
  - 免费通道只适合**纯文本续写**：无 tools、无图片/视频、无真正多轮 system 指令、context 极小、单次 15 tokens、模型固定 `spark-x2.6`（实测）；需要工具/推理/长上下文的请求仍应走付费 + 402 回退-free 文本。
  - `runWithQuotaFallback` / `farm.completeOrFree`：付费调用抛 402/`POINTS_*`（或返回 402 Response）→ `onQuotaExhausted` → `switchAccount` 重试付费（最多 `maxAccountSwitches`）→ 仍失败/无账号 → `freeChat` 回退；返回 `{ok, via:"paid"|"free", value, info, switches, attempts}`。
  - Lead 已按预留接口实现 `src/free-channel.mjs` + `proxy.mjs` 的 `loomy-free` 虚拟模型与 402 回退（`proxy.mjs:657-673,692-724`、`index.mjs:279` 附近），`quotafarm.freeChat` 保持独立可用（Lead 不必再改 proxy）。

---

## 6. 配额绕过 / 农场方案（按可行性排序、可落地细节）

### 方案 A（★★★★★）：免费补全通道 + 分段续写

- **做法**：调用 `freeChat({ messages:[{role:"user",text:问题}], maxSegments:N })` 或 `farm.freeChat(...)`；按 §5 的 draft 续写规则拼接输出。也可用 `predict` 单次（≤40 字符）。
- **收益**：0 积分；可无限次（只受 60 次/分客户端限速与未知服务端限流约束）；无需签到/设备证据（实测不带证据也可用；建议带 `Device-ID`/`X-Loomy-Client` 与缓存证据头，与桌面端一致）。
- **限制**：文本续写语义；`context` 极小；无 system/tools；15 tokens/次；输出可能重复/截断（`maxSegments` 默认 8 → 约 60-120 tokens）；可能被上游改规则/限流（黑盒）。
- **实现**：`quotafarm.mjs:1426-1620`（`freeChat`）、`1327-1370`（`freeCompletion`）、`1019-1180`（构造/校验）、`1184-1325`（发送）；`free-channel.mjs`（Lead 的 proxy 接入）。
- **真机**：已由 Lead 验证 0 分、4 段拼接成功（§9）。

### 方案 B（★★★★☆）：每日/一次性奖励自动收割（合法额度最大化）

- 每日北京时间 00:00 后（建议 00:00-00:10 + 抖动）执行：
  1. `GET auth/points-summary`；若 `dailyCheckIn.status=claimed` 且 `businessDate=今天` → 跳过签到；否则 `POST points/daily-check-in {businessDate:今天}`（+ 证据头；如遇 `FREE_REWARD_VERIFICATION_REQUIRED` 走 `solveVerification`/`resume`）。实测当前奖励 5000 每日积分。
  2. `first-login`：每账号首次运行（或状态未记录前）调用；重放幂等（`alreadyProcessed`），不重复发奖；有 `rewardProtection.rewardVerification` 时走验证流程。Lead 实测响应含 `dailyQuota/dailyConsumed/registerReward/inviteeReward/inviterReward/invitationCodes`。
  3. `onboarding/tasks`：每天最多扫描一次；对 `tasks[key]===false` 的已知 key 调 `complete`；`200047` 仅对 `first_message/pick_skill/generate_ppt` 等 3s 重试一次；`FREE_REWARD_REJECTED` 不重试；本地 `onboardingDone` 去重。**任务必须真实完成**（见 §4）。
  4. 可选：`pet-work/rewards`（当前不可用）、`activation`（邀请码）、`redeem`（兑换码，去重）。
- **幂等**：`runDaily` 以 `账号 key + 北京时间日期` 缓存完整 report；同日再次调用直接返回 `skipped:true`；`force:true` 可强制复查（不会绕过本地 onboarding 去重，也不会重复 POST 已 claimed 的签到）。
- **实现**：`quotafarm.mjs:2437-2676`（`runDaily`）、`1695-2925`（`createQuotaFarm`）；调度器 `2931-3105`（`createDailyScheduler`：下一个北京时间 0 点 + jitter，同日幂等，失败 `retryMs` 重试，`maxRetriesPerDay` 后等跨日）。
- **风险**：设备证据/Geetest 触发；多账号同设备关联；签到 5000 为活动值可能变。

### 方案 C（★★★★☆）：多账号池 + 配额耗尽自动切号 + 每账号独立身份

- **做法**：为每个账号维护稳定、独立的 `loomy_web_session` + `userId` + `deviceId` + 证据浏览器 profile（见 `docs/SPOOF-IDENTITY.md`、`src/spoof.mjs`、`src/evidence.mjs`）；`getAuth` 返回当前活跃账号。
  - 支付/模型调用：`completeOrFree({ paidCall, messages, maxAccountSwitches })` 或直接用 `runWithQuotaFallback`：付费调用 402/`POINTS_*`/余额 0 → `onQuotaExhausted` → `switchAccount(info)` → 重试付费；无可用账号 → `freeChat` 回退。
  - 主动巡检：`farm.checkQuota({ switchAccount: true, refill: true })`：读 `points-summary`，`daily+permanent` 都为 0 → 触发切号 hook，并可先 `refill`（跑一轮 `runDaily` 收当日签到/奖励）。
  - 每日农场：`createDailyScheduler({ run: () => farm.runDaily(...) })`；切号后对新账号直接调用 `runDaily({force:false})`（按账号独立状态，会单独扫描/签到/首登）。
  - `switchAccount(info, ctx)` 由调用方实现：切活跃账号（含 store/spoof profile/evidence generation）；返回新 auth/`true`/`{ok:true}` 视为成功。**不要在账号间复用 `X-Loomy-Device-Token`**：证据 token 与账号+generation 绑定（`evidence.mjs:221-235`），跨账号复用无效且可能关联。
- **边界**：切号不会增加单账号额度；设备轮换是否重置首登/签到/引导任务：**预期不会**（奖励按 userId/daily 维度），仍属黑盒假设（见 §8）。同设备多账号可能被图灵盾/设备证据关联；建议每账号独立 `spoof.mjs` 身份 + 独立证据 profile + 低并发。
- **实现**：`handleQuotaExhausted`（`quotafarm.mjs:2678-2706`）、`checkQuota`（`2708-2749`）、`completeOrFree`（`2772-2801`）、`runWithQuotaFallback`（`568-638`）。

### 方案 D（★★☆☆☆，黑盒）：邀请 / 自邀 / 兑换码

- **已知**：`GET invitation-codes` 返回自己的邀请码列表；`GET points/activation` 返回 `activated/appliedInvitationCode`；`POST points/activation {inviteCode}` → `{activated, alreadyActivated}`；`POST points/redemption-codes/redeem {code}` → `{redeemed, points, targetType, senderName}`。首登响应/Lead 实测出现 `registerReward/inviteeReward/inviterReward/invitationCodes` → 邀请关系有奖励（金额/条件未知）。
- **可落地（需真机小号验证）**：账号 A 取 `invitationCodes` → 新账号 B（独立设备身份/手机号/证据）调 `activate({inviteCode:A 的码})`；如返回 `activated:true` 再观察双方奖励是否到账。`redeem` 需要真实兑换码；同一码重复提交行为未知（`quotafarm` 本地去重防重复请求，不会帮你绕过服务端）。
- **黑盒假设（需验证）**：是否禁止自邀（同手机/同设备/同支付/同实名/IP/同证据 token）；邀请是否要求被邀请人完成首登/消费；每账号邀请次数/奖励上限；兑换码是否一次性。
- **风险**：批量自邀是明显的滥用模式，可能触发风控/封号；仅用少量真实账号验证，不要循环。`quotafarm` 只实现单次 `claimActivation`/`redeemCode` + `runDaily` 可选项，不自动刷邀请。

### 方案 E（★☆☆☆☆，预期无效 + 高风险，黑盒）：设备/身份轮换重置奖励

- **假设**：如果 `first-login`/`onboarding`/签到绑定 `deviceId` 或设备证据指纹而不是 userId，轮换 `spoof.mjs` 身份可能重置奖励。
- **反证/风险**：`points-summary` 的 `permanent/daily/dailyCheckIn` 按 Cookie 的 userId；`dailyCheckIn.businessDate` 按账号；首登、邀请奖励与账号强相关（Lead 实测首登重放 `alreadyProcessed:true` 未因设备变化而变化——本轮未换设备，属推断）。同账号轮换设备/身份更可能被风控视为异常，而非重置奖励。**不建议作为刷分手段**；可写一个受控实验（见 §8）。
- **实现现状**：`quotafarm` 不自动轮换设备；它只消费 `currentAuth`/`getAuth` 和注入的 `headersForGrant`。若 Lead 想实验：切 `spoof.mjs` profile → 清 evidence → 用同一账号调 `runDaily({force:true})`，看 `firstLogin.rewardGranted`、`onboarding.tasks`、签到是否变化。

### 方案 F（☆，已实测不可行）：参数注入

- `businessDate` 仅今天：前天/明天 409 `DAILY_CHECK_IN_DATE_CHANGED`；今天重放幂等。
- `onboarding` key 仅 6 个已知值；未知 key 400；`complete` 需要服务端看到任务完成（`200047`）。
- 首登/签到/complete 幂等（`alreadyProcessed`/`claimed`/`alreadyCompleted`）。
- 免费补全 body 严格三字段；多余字段/换行 draft/system 角色/超限 context → 400。
- 结论：没有可注入的「重复领奖」参数；不要在这上面浪费时间。

### 方案 G（☆，当前不可用）

- `pet-work/rewards`：只有 fU 正则引用、无调用点/body 线索；Lead 实测 `{}` → 400「积分请求参数无效」，GET 404。保留 `claimPetWorkReward` 以便未来发现 body 后直接复用（可注入 `body`）。
- `free/pet/{comment,reward}`：仅 gU 正则、无调用点；Lead 实测 `{}`/text/comment 均 400「免费能力业务参数无效」。暂不可用。

### 方案 H（☆，不做）：本地伪造余额/跳过客户端校验

- 余额与扣费都在服务端（`points-summary` + 模型网关 `usage.points_consumed`）；修改本地显示/插件状态不影响上游额度，且会被服务端余额/流水对账发现。本模块不提供此类功能。

---

## 7. 多账号农场与配额耗尽回退的接线设计

### 7.1 推荐的依赖注入（`createQuotaFarm`）

```js
const farm = createQuotaFarm({
  fetchImpl: fetch,
  getAuth: async () => currentAuth,                  // 当前活跃账号 auth（cookie/refresh/access/userId/deviceId/modelBaseUrl…）
  workspaceBase: 'https://loomy.xunfei.cn',
  headersForGrant: (auth, { timeoutMs, signal }) => evidence.headersForGrant(auth, { timeoutMs, signal }), // 仅奖励 POST（fU）
  evidenceHeaders: (auth) => evidence.headersFor(auth),  // 仅缓存头（免费补全，不触发采集）
  solveVerification: async (challenge, ctx) => materialsOrNull, // Geetest 回调（可接 GeetestServer / 手动验证页）
  switchAccount: async (info, ctx) => { /* 切账号 + 轮换/恢复对应 spoof 身份与 evidence generation */ return true },
  onQuotaExhausted: (info, ctx) => log(...),
  state: savedState,                                  // createQuotaFarmState()，JSON 持久化以跨重启幂等
  log,
})
```

- 也支持**每调用传 `auth`**（Lead 当前 `index.mjs:98-104,197,227` 的接法：`farm.runDaily({ auth: authNow, ... })`）；不传 `auth` 时才走 `getAuth`。所有 `claim*`/`summary`/`runDaily`/`checkQuota` 均支持 `options.auth`。
- 奖励路径设备证据：`headersForGrant` 优先，其次 `evidenceHeaders`；只在 fU 奖励 POST 上附带（`buildWorkspaceRequest` 强制只对 fU 才合并证据头）。
- `token` 头：桌面 `GT` 在 context 有 session 时会设 `token`；插件现有 `WorkspaceClient` 不设；`quotafarm` 默认不设（实测签到/积分接口 Cookie 足够），可用 `tokenHeader: true` 打开。
- 验证端点（`points/reward-verification/verify`）强制 `skipEvidence: true`，不带证据/验证头。

### 7.2 语义速查（给 Lead 接线）

| API | 成功返回 | 失败返回/抛错 |
|---|---|---|
| `farm.summary()` | `{ok:true, permanent, daily, total, dailyCheckIn}` | `{ok:false, kind, code, status, message}`（不抛） |
| `farm.claimFirstLogin()` | `{ok:true, kind:'claimed'|'already-processed'|'not-granted', alreadyProcessed, rewardGranted?, reward:{dailyQuota,dailyConsumed,registerReward,inviteeReward,inviterReward,invitationCodes}, data, verified}` | `needs-verification`（带 `challenge`+`resume`）或 `auth-expired`/`rejected`/`cancelled`/`failed` |
| `farm.claimDailyCheckIn({businessDate?})` | `{ok:true, kind:'claimed'|'already-claimed'|'inactive', amount, dailyCheckIn, verified?, skipped?}` | `needs-verification`+`resume`、`date-changed`、`auth-expired`、`failed`、`unconfirmed` |
| `farm.claimActivation({inviteCode})` | `{ok:true, kind:'activated'|'already-activated'|'not-activated', activated, alreadyActivated, verified}` | `invalid`/`needs-verification`/`rejected`/`failed` |
| `farm.redeemCode({code})` | `{ok:true, kind:'redeemed'|'not-redeemed', redeemed, points, targetType, senderName, verified}` | `invalid`/`needs-verification`/`failed` |
| `farm.onboardingTasks()` / `farm.farmOnboarding({maxTasks, retryDelayMs, retryWait, continueOnVerification, keys, ignoreLocalDone})` | `{ok:true, tasks, earned, total}` / `{ok, kind, discovered, tasks, results, claimedKeys, failedKeys, hardFailures, pending, remainingKeys, stopReason}` | 结果项 `kind:'incomplete'|'rejected'|'needs-verification'|'auth-expired'|'rate-limited'|'failed'` |
| `farm.claimOnboardingTask(keyOrOptions)` | `{ok:true, kind:'claimed'|'already-completed', key, alreadyCompleted, earned, balance, verified}` | `invalid`（未知 key，不发请求）/`incomplete`（200047）/`rejected`/`needs-verification`+`resume`/`auth-expired` |
| `farm.claimPetWorkReward({body?})` | `{ok:true, kind:'ok', data}` | 现状服务端 400/未知 body；`invalid`（body 非对象） |
| `farm.runDaily({force, inviteCode, redemptionCodes, includeFirstLogin, includeCheckIn, includeOnboarding, petWork:{enabled,body}, signal, auth})` | `{ok, skipped, date, accountKey, firstLogin, checkIn, onboarding, petWork, activation, redemptions, summaryBefore, summaryAfter, claimedPoints, pending, errors, authExpired, quotaExhausted, quota}` | 不抛（业务失败写进 `errors`）；`authExpired:true` 时提前结束 |
| `farm.handleQuotaExhausted(input, {switchAccount?, refill?, exclude?})` | `{exhausted, info, switched, switchResult, switchError, refill}` | 非耗尽 `{exhausted:false}` |
| `farm.checkQuota({switchAccount?, refill?, scope?, dailyFloor?, permanentFloor?})` | `{ok, exhausted, summary, info, switched, ...}` | 摘要失败 `{ok:false, kind...}` |
| `farm.completeOrFree({paidCall, messages, prompt, draft, maxSegments, maxChars, signal, ...})` | `{ok, via:'paid'|'free'|null, value, info, switches, attempts}` | 非配额错误原样抛出；`freeChat` 自身失败会抛（带 partialText） |
| `farm.freeCompletion(opts)` | `{ok:true, content, text, usage, pointsConsumed, charged, model, raw}` | `{ok:false, kind, code, status, message, quota?}`（不抛） |
| `farm.freeChat(opts)` | `{ok:true, text, content, pieces, calls, segments, stopReason, model, usage, pointsConsumed, charged, draft, context}` | 抛 `QuotaFarmError`（带 `.partialText/.pieces/.calls`）或 `FreeCompletionValidationError` |
| `createDailyScheduler({run, now, setTimeoutImpl, clearTimeoutImpl, jitterMs, retryMs, maxRetriesPerDay, runOnStart, state, onResult, onError})` | `start()/stop()/status()/tick({force})`；`state` 可持久化 | `run` 需返回 `{ok:false}` 或抛错才算失败；`lastRunDate===今天` 时跳过 |

> 注意：`runDaily` 的 `claimedPoints` 当前只累计**本次签到成功**的 `amount`（首登/引导任务的奖励额服务端不返回明确数值；`complete` 只返回总 `balance`）。Lead `index.mjs` 用它给签到结果加 credit 时，`includeCheckIn:false` 场景下通常为 0，不会虚报。

### 7.3 完整调度示例

```js
const state = loadSavedState() ?? createQuotaFarmState()
const farm = createQuotaFarm({ fetchImpl: fetch, getAuth, headersForGrant, evidenceHeaders, solveVerification, switchAccount, onQuotaExhausted, state })
const scheduler = createDailyScheduler({
  run: () => farm.runDaily({ reason: 'scheduled' }),
  state: loadSchedulerState() ?? createSchedulerState(),
  onResult: saveState, onError: log,
})
scheduler.start() // runOnStart 默认立即补跑一次；之后每个北京时间 0 点 + jitter；失败 5 分钟重试（最多 3 次/天）
```

- 跨日（`beijingDateString` UTC 16:00 切换）→ 新的一天自动执行；同一天成功一次后跳过；`force` 可手动强制。
- 账号切换后：调用 `farm.runDaily({auth: newAuth, force:false})` 会按新账号状态执行（`state.accounts[accountKey]` 独立）；调度器只负责当前 `getAuth` 的账号；多账号批量收菜由调用方遍历/切号触发。
- 持久化：`state` 与 `scheduler.state` 都是普通 JSON 对象（`jsonSafe` 后的 report 缓存，无函数）；存到 `~/.config/magpie/loomy-desktop/` 即可跨重启幂等。

---

## 8. 服务端黑盒假设与真机验证清单

| # | 假设 | 验证方法（低风险，小号/只读优先） | 预期/风险 |
|---|---|---|---|
| 1 | 首登 `alreadyProcessed` 是按账号而非设备 | 同账号换 `spoof` 设备身份后 `POST first-login`；观察是否仍 `alreadyProcessed:true` | 预计仍 true（奖励一次性）；若 false 则可重复领（强发现，但可能触发风控） |
| 2 | 签到/引导任务按账号+日期，不随设备重置 | 同账号换设备后重放 `daily-check-in`（今天）与 `onboarding/tasks` | 预计 `claimed` 幂等 / 任务仍 true |
| 3 | 每日积分重置点严格为北京时间 00:00（`resetsAt` UTC 16:00Z） | 跨 16:00Z 前后读 `points-summary` + 调签到（旧日期/新日期） | 旧日期 409 `DAILY_CHECK_IN_DATE_CHANGED`；新日期可签 |
| 4 | 签到奖励额当前为 5000 | 新账号/未签日签到后读 `amount` 与 `daily` 变化 | 可能随活动变化，不写死 |
| 5 | 未完成 onboarding key 直接 complete 会被服务端拒绝 | 用未完成任务的小号，直接 `POST complete {key}`（不带任何真实行为） | 预计 400 `200047`/`FREE_REWARD_REJECTED`；若成功则是真漏洞（仅测一次，不刷） |
| 6 | `activation` 自邀/同设备/同手机/同 IP 被拒绝 | 新账号（独立身份）用自己邀请码激活一次；记录 `activated` 与首登奖励字段 | 若成功看奖励；若被拒说明服务端关联校验；禁止循环 |
| 7 | 兑换码一次性/不可重复 | 同一真实兑换码两次 `redeem`（间隔数秒） | 第二次应 `redeemed:false`/错误；若重复成功则是漏洞（记录即可） |
| 8 | 免费补全服务端限流阈值 | 在 60 次/分客户端限速内逐步加段数（低风险，0 分） | 观察是否 429/错误；30 并发等会触发风控的行为不做 |
| 9 | 免费补全输出上限/稳定性 | 多次 `maxSegments=8` 看是否出现 `NO_SUGGESTION`/重复/截断 | 用于调 `maxSegments` 默认值 |
| 10 | 402 的真实触发形态 | 用低余额账号（或把每日/永久耗尽后）发 1 次 chat | 看 402 还是 200+`POINTS_*`；插件映射是否命中 |
| 11 | `POINTS_DAILY` 是否团队成员维度 | 团队账号切换成员/账号对照错误 | 只影响建议动作（等重置/切号） |
| 12 | 奖励积分是否有日上限/风控阈值 | 连续多账号领取的失败模式观察（小规模） | 若出现 `RATE_LIMITED`/`FREE_REWARD_REJECTED`，降低频率 |
| 13 | 证据 token 是否可跨账号复用 | 用 A 的 `X-Loomy-Device-Token` 给 B 发奖励 POST | 预计 403/验证失败/风控；不要在生产账号上做 |

> 以上假设均**未在服务端代码层面证实**；任何「重复领取/跨设备重置/自邀成功」都需要真机复测后才可写进结论。

---

## 9. 本轮真机实测记录（Lead，2026-12-22，真实账号）

1. **免费补全** `/api/v1/free/assistant/completion`：HTTP 200、`usage.points_consumed:0`、模型 `spark-x2.6`、余额不变；body 严格 `{mode, draft?, context}`；`continue` 需要 `context`（≥1 条 user；最多 4 条、每条 text≤2000、总≤4000、role 仅 user/assistant、不能有 system；带换行 draft 会 400「免费能力业务参数无效」）；`predict` 需要 context 以 assistant 结尾；多余字段 400；单次 `completion_tokens` 上限实测 15。
2. **分段续写**：首段 `draft="请介绍杭州这座城市。答："` + `context=[{role:"user",text:"请介绍杭州这座城市"}]` → `"杭州地处浙江省北部。"`；之后 `draft=累计文本`（去换行、≤2000、同一 context）每段追加 5-8 字，4 段拼成更长文本，全程 0 积分。
3. **daily-check-in**：`businessDate` 只能是今天；明天/昨天 → 409 `DAILY_CHECK_IN_DATE_CHANGED`；今天重放幂等返回 `claimed`。
4. **first-login**：重放返回 200 `alreadyProcessed:true`，含 `dailyQuota 5000`、`dailyConsumed`、`registerReward/inviteeReward/inviterReward`、`invitationCodes`。
5. **onboarding**：账号的 `onboarding/tasks` 已全部 `true`；`completeTask` 重放 `alreadyCompleted:true`；未知 key 400「未知的 task key」。
6. **pet-work/rewards**：无调用点；POST 空 body 400「积分请求参数无效」，GET 404。
7. **free/pet/{comment,reward}**：`{}`、text、comment 均 400「免费能力业务参数无效」，暂不可用。

既有真机记录（本轮之前）：`loomy-re/evidence/real-account-verification.md`（2026-12-21：points-summary、daily-check-in 幂等、chat 扣分）；`docs/DELIVERY.md:53-60,110-118`（签到/积分/429/图片计费）；`loomy-re/evidence/v0.4.0-live-attempts.md`；`loomy-re/evidence/device-evidence-deep-dive.md:210-290`（silent 证据 4.3-7.7s delivered）。

---

## 10. 客户端源码证据索引

| 内容 | 位置 |
|---|---|
| 积分摘要/统计/记录归一化、PointsService 全流程 | `loomy-re/scratch/points-slice.txt:226-960`；`MYP@367751-398000` |
| PointsClient 各奖励/查询方法 | `points-slice.txt:414-530`；`MYP@376205-378560` |
| RewardVerification（挑战校验、Geetest、verify + 重放、maxAttempts=3） | `points-slice.txt:277-402`；`MYP@367751,371863-374900` |
| 首登结果/签到状态归一化 | `points-slice.txt:680-694`；`MYP@388692,389083` |
| `Jb/qq/200047/businessDateNow` | `points-slice.txt:660`；`MYP@386911-386920` |
| 工作区 fetch（fU、证据头、Origin、Reward-Verification 清理） | `MYP@448983-450716`；`device-evidence-deep-dive.md:146-173` |
| 模型 coreFetch（gU、证据头、清理入站证据） | `MYP@454904-455xxx`（`eI`/`gU`）；`client-surface-audit.md:70-80` |
| 免费输入补全（请求/body 构造/清洗/校验/60 次每分钟/5s 超时） | `2AD@1648236-1649300,1650849-1651900` |
| 引导任务验证（run.completed → taskCompletion → PM/claimVerifiedTask） | `2AD@2287109-2287300`；`OO4@228070-228270` |
| 引导任务完成校验（正则、PPT artifact、selectedSkill、taskCompletion 返回） | `MYP@485029-485401`；`2AD@2287109`；`OO4@228070` |
| set_schedule/install_skill/configure_remote 触发 | `2AD@2300326,2302748,2302940` |
| 插件签到/积分现实现 | `magpie-loomy-desktop/src/points.mjs:39-131,138-213,284-451` |
| 插件工作区客户端（Cookie/头/端点封装） | `magpie-loomy-desktop/src/workspace.mjs:20-26,68-236` |
| 插件常量（fU/gU/奖励错误码/证据 TTL） | `magpie-loomy-desktop/src/constants.mjs:26-90` |
| 插件代理 402 映射 / SSE `points_consumed` / 免费模型与回退 | `magpie-loomy-desktop/src/proxy.mjs:249-314,348-370,657-673,692-724` |
| Lead 接线（createQuotaFarm / FARM_ACTION / AUTO_FARM / usage actions） | `magpie-loomy-desktop/index.mjs:28-41,98-104,170-173,192-205,224-241` |
| Lead 免费通道实现（独立于 quotafarm） | `magpie-loomy-desktop/src/free-channel.mjs:1-225` |
| 本模块实现 | `magpie-loomy-desktop/src/quotafarm.mjs`（exports 见 §11） |
| 本模块测试 | `magpie-loomy-desktop/quotafarm.test.mjs`（78 tests） |

---

## 11. `quotafarm.mjs` 导出 API

**纯函数/helper**
- 常量：`DEFAULT_WORKSPACE_BASE`、`DEFAULT_MODEL_BASE`、`DEFAULT_CLIENT_HEADER`、`FREE_COMPLETION_PATH`、`ONBOARDING_KEYS`、`VERIFIED_ONBOARDING_KEYS`、`REWARD_EVIDENCE_PATHS`、`FREE_COMPLETION_CONSTRAINTS`、`DEFAULT_FREE_CHAT_DRAFT`、`_internal`。
- 时间：`beijingDateString`、`nextBeijingMidnightMs`、`millisUntilNextBeijingMidnight`、`isBeijingDateString`、`defaultSleep`。
- 错误：`QuotaFarmError`、`FreeCompletionValidationError`、`isAuthExpiredCode`。
- 配额：`classifyQuotaExhaustion`、`classifyQuotaResponse`、`isBalanceExhausted`、`quotaInfoFromSummary`、`runWithQuotaFallback`。
- 请求/响应：`normalizeCookie`、`parseRetryAfterMs`、`isRewardEvidencePath`、`buildWorkspaceRequest`、`parseWorkspaceResponse`、`normalizeSummary`、`normalizeDailyCheckIn`、`normalizeOnboardingTasks`、`normalizeRewardChallenge`、`isUsableRewardChallenge`、`normalizeVerificationMaterials`。
- 免费补全：`fitFreeContext`、`sanitizeFreeDraft`、`deriveFreeDraftFromMessages`、`buildFreeCompletionBody`、`buildFreeCompletionRequest`、`sendFreeCompletion`、`freeCompletion`、`freeChat`、`cleanFreeContinuation`、`clientCleanCompletion`。
- 状态/调度：`createQuotaFarmState`、`createSchedulerState`、`accountKeyOf`、`createQuotaFarm`、`createDailyScheduler`。

**`createQuotaFarm(deps)` 实例方法**：`summary`、`claimFirstLogin`、`claimDailyCheckIn`、`claimActivation`、`redeemCode`、`invitations`、`onboardingTasks`、`claimOnboardingTask`、`farmOnboarding`、`claimPetWorkReward`、`teamBalance`、`teamDailyLimit`、`setTeamDailyLimit`、`runDaily`/`harvest`、`handleQuotaExhausted`、`checkQuota`、`completeOrFree`、`freeCompletion`、`freeChat`、`classifyQuotaExhaustion`、`isBalanceExhausted`、`state`（getter）。

**关键 `deps`**：`fetchImpl`、`getAuth`、`workspaceBase`、`modelBase`、`clientHeader`、`headersForGrant(auth,{timeoutMs,signal})`（fU 奖励证据头）、`evidenceHeaders(auth)`（免费补全缓存头）、`solveVerification(challenge,{signal,attempt,reward})`、`switchAccount(info,ctx)`、`onQuotaExhausted(info,ctx)`、`onEvent(event)`、`state`、`now`、`sleep`、`timeoutMs`、`grantTimeoutMs`、`maxVerifyAttempts`、`autoRefillOnQuota`、`tokenHeader`。

**测试**：
```powershell
cd "D:\Download games\我爱搞科研\Loomy\magpie-loomy-desktop"
npx --yes bun test quotafarm.test.mjs   # 78 pass / 0 fail / 762 expect（2026-12-22）
npx --yes bun test                      # 全量 220 pass / 0 fail（2026-12-22）
```
测试全部 mock fetch，不触网、不消耗积分、不读写 `~/.config/magpie`。

---

## 12. 风险、合规与边界

- **服务端黑盒**：没有服务端代码；风控分值、设备证据校验、极验触发、奖励上限、邀请/兑换限制均未知。本文明确区分【客户端证实】/【真机实测】/【黑盒假设】。
- **不要做的事**：不要伪造 `points-summary`/本地余额；不要循环自邀/刷邀请；不要高频重放奖励端点；不要跨账号复用证据 token；不要并发超过 20 的模型请求（真实 30 并发 → 10×429，`docs/REVERSE-ENGINEERING.md:286`）；不要使用不稳定的设备轮换去试探奖励重置。
- **数据安全**：`quotafarm` 不落盘凭据；`state` 可能包含账号 key（userId）、日期、兑换码原文（`redeemedCodes` 以 code 为键）——调用方保存 state 时请注意脱敏/权限（建议仅本地 0600）。日志不要打印 Cookie/Token/邀请码/兑换码。
- **活动差异**：签到奖励 5000、首登 `dailyQuota` 5000 均为 2026-12 当前实测；活动变化时以 `points-summary`/响应为准；`runDaily` 不写死金额。
- **未实现/不做**：不做 Geetest 自动破解（需人工/浏览器验证回调）；不做代理层改造（Lead 已用 `free-channel.mjs` 接入 proxy）；不修改共享文件（`index.mjs`/`store.mjs`/`proxy.mjs`/`evidence.mjs`/`points.mjs`/`machine-id.mjs`/`package.json` 由 Lead 维护）。

## 13. 未验证项（仍待真机）

- 真实 402（积分不足）触发形态与 `POINTS_*` 信封（本轮只做了 mock 与分类器对齐）。
- 首登首次成功（`rewardGranted:true`）与 `rewardProtection.rewardVerification` 的真实触发/验证流程。
- 签到遇到 Geetest 的真实 `solveVerification` 回调（插件已有 `GeetestServer`；本轮只有 mock）。
- `onboarding` 未完成 key 直接 `complete` 的服务端真实拒绝行为（黑盒假设 #5）。
- `activation`/`redeem` 的真实响应与邀请自邀限制（黑盒 #6/#7）。
- 设备身份轮换是否重置任何奖励（黑盒 #1/#2；预期不会）。
- 免费补全的服务端限流与长期稳定性（模型是否偶尔输出 `NO_SUGGESTION`/重复；`maxSegments` 最佳默认值）。
- 团队账号的 `team/points/balance` / `daily-limit` 真实响应（本轮仅按客户端形状实现）。

---

*文档结束。实现见 `magpie-loomy-desktop/src/quotafarm.mjs`；测试见 `magpie-loomy-desktop/quotafarm.test.mjs`；设备/身份伪造见 `docs/SPOOF-IDENTITY.md`。*
