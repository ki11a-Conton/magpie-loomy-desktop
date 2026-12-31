# Loomy 2.0.2 领积分活动与接口记录

> 记录时间：2026-12-31。对象：`%USERPROFILE%\Downloads\Loomy-Setup-2.0.2.exe`（Electron 桌面端 2.0.2）与官网 `https://loomy.xunfei.cn`。
> 目的：记录「领积分入口是怎么从客户端/官网代码里找到的」以及每个接口的请求形状，方便后续接插件或排查。
> 证据等级：客户端源码（2.0.2 实解包）、官方文档、公开接口实抓、仓库已有真机实测、官网前端代码中的默认配置。

## 0. 速览

官方文档口径：个人账户可以通过 **签到、新手任务和官方活动** 领取积分；需要补充额度时可在客户端或网页端购买。

桌面端 2.0.2 中能找到的领积分路径：

| 活动 | 入口 | 奖励接口 | 插件当前状态 |
|---|---|---|---|
| 每日签到 | 首页右下角「每日积分签到」卡片 / 头像→积分详情 | `POST points/daily-check-in` | 已实现；自动签到 + 手动「立即签到」（含极验自动求解） |
| 首次登录奖励 | 登录后前台自动触发，无需手动点 | `POST points/first-login` | 已实现；在「一键收菜」和签到后自动收菜里 |
| 新手任务 6 项 | 左下角头像→「新手任务」 | `GET onboarding/tasks`、`POST onboarding/tasks/complete` | 已实现；在「一键收菜」里 |
| 邀请码激活 | 官网积分中心/邀请活动（桌面端只有接口） | `GET invitation-codes`、`GET/POST points/activation` | 库函数已实现，未接卡片动作/UI |
| 积分兑换码 | 官网积分中心→个人积分账户→兑换码 | `POST points/redemption-codes/redeem` | 库函数已实现，未接卡片动作/UI |
| 活动与福利海报 | 左下角头像→「活动与福利」/首页人物菜单→「查看当前活动」 | `GET public/promo-banners` | 插件未读取；线上内容会变 |
| 宠物工作奖励 | 客户端内有调用点，当前不可用 | `POST pet-work/rewards` | 库函数保留骨架，默认不启用 |

## 1. 这些入口是怎么找到的

### 1.1 安装包分层

`Loomy-Setup-2.0.2.exe` 是 NSIS 3 Unicode 安装器，7-Zip 可以看到：

- `$PLUGINSDIR\app-64.7z`（约 421 MB）→ 解出 `resources\app.asar`（约 80 MB）、`resources\loomy-release.json`。
- `resources\loomy-release.json` 给出两个服务面：
  - `workspaceBaseUrl: https://loomy.xunfei.cn`
  - `modelBaseUrl: https://loomyad.xunfei.cn/api/v1`
  - `authProtocol: workspace`

`app.asar` 本次按 Electron asar 格式解析头部后直接解包，共 1081 个文件；`resources\app.asar.unpacked` 里的原生二进制未处理。核心看两处：

- `electron/chunk-*.js`：主进程，工作区接口客户端、积分服务、奖励任务都在这里。
- `dist/assets/*.js`：渲染层，界面文案和入口菜单在这里。

### 1.2 定位过程（关键词 → 文件）

解包后的 JS 中文多为 `\uXXXX` 转义，先把转义还原再搜索中文/接口名。

| 关键词 / 线索 | 命中位置 | 得到的结论 |
|---|---|---|
| `daily-check-in`、`first-login`、`onboarding`、`redemption-codes`、`points/activation` | `electron/chunk-MYPSKMC3.js` 的 `PointsClient` | 积分客户端方法全集：`invitations / activation / dailyCheckIn / firstLogin / verifyReward / redeem / onboarding / completeTask / products / checkout / order / promoBanners` |
| `PointsService` | 同文件 | 奖励调用封装：签到、首登、引导任务、邀请激活、兑换码、`rewardKey` 队列、幂等状态 |
| `promo-banners` | 同文件 `promoBanners()` | `GET public/promo-banners`，无鉴权；桌面端用它渲染「活动与福利」海报 |
| `foregroundFirstLogin` | `electron/chunk-2ADW5JLJ.js` | 登录后前台的 `points.foreground` 会自动触发 `points/first-login`，带 `rewardProtection` 时走奖励安全验证 |
| `vs = {...}` 的 6 个 key | `dist/assets/settings-page-CcjxpazP.js` | 新手任务显示文案与 key 一一对应 |
| `新手任务`、`活动与福利`、`每日积分签到` | `dist/assets/app-5A8HkEoz.js` | 左下角头像菜单有「新手任务」「活动与福利」；海报解析、签到卡片逻辑 |
| `app-points` | `resources/skills/app-points/SKILL.md` | 积分技能只提供 **只读查询**，不能领分 |

### 1.3 线上验证

1. 公开活动配置（2026-12-31 实抓，无 Cookie）：

   ```http
   GET https://loomy.xunfei.cn/api/workspace/public/promo-banners
   ```

   返回 200，`data.list` 只有两条：`每日积分签到`（`actionType: dailyCheckIn`，按钮「立即领取」）和 `跨年特别福利`（`actionType: link`，文案「限时五折，9.9元购5000积分」，跳 `/profile/points`）。响应 `cache-control: no-store`，内容属于运营配置，会随时间变化。

2. 官方文档：<https://loomy.xunfei.cn/docs/user-guide/credits>

   - 个人账户可通过「签到、新手任务和官方活动」领取积分；
   - 每日签到在首页右下角「每日积分签到」卡片点「立即领取」，积分当日有效；
   - 新手任务 6 项，其中发消息、选技能、发 PPT 由服务端根据真实对话确认；设置定时任务、安装广场技能、配置远程控制在客户端完成后同步；
   - 官方活动发放的积分兑换码在积分中心→个人积分账户→兑换码输入兑换。

3. 官网前端代码中的邀请活动文案（`/_next/static/chunks/8841-*.js`）：

   - 邀请奖励配置说明：「每成功邀请 1 人，双方各得 5000 积分，由共用邀请码服务自动发放。」
   - 代码自带默认示例配置「Loomy 秋日集结号」（2026-10-18 ~ 2026-11-19，`enabled:false`），档位与抽奖池仅作结构参考，**当前期次是服务端配置**，不能把默认值当现值。

4. 仓库已有的真机记录（见 `docs/SPOOF-QUOTA.md`、`docs/PROTOCOL.md`）：

   - `daily-check-in` 当天重放幂等 `claimed`；昨天/明天 409 `DAILY_CHECK_IN_DATE_CHANGED`；
   - `first-login` 重放 200 `alreadyProcessed:true`；
   - `onboarding/tasks` 重放 `alreadyCompleted:true`；未知 key 400「未知的 task key」；未完成 400 `200047`；
   - 签到可能 409 `FREE_REWARD_VERIFICATION_REQUIRED`，需要极验 V4 验证；
   - 2026-12-29 真机签到实测 `amount:2000`。

### 1.4 边界说明

- 客户端源码能证明「接口存在、怎么调用、表单怎么校验」；服务端是否发奖、发多少，以真实响应为准。
- 当前线上海报、官方活动期次、邀请奖励档位都是服务端/运营配置，本文写到的金额与档位只是记录当时的配置，不是固定值。
- `promo-banners` 里的「跨年特别福利」是购买优惠，不是免费领积分。

## 2. 通用请求约定

- Base：`https://loomy.xunfei.cn`，路径统一为 `/api/workspace/<path>`。
- 统一响应信封：`{ success: boolean, data?: any, code?: string, error?: string | { message?: string } }`。
- 鉴权：
  - 桌面端工作区请求默认用网站 Cookie：`Cookie: loomy_web_session=<值>`。
  - 积分摘要与手动签到也实测接受 `Authorization: Bearer <model-session access token>`（见 `docs/PROTOCOL.md` §5）。
  - `public/promo-banners` **不需要鉴权**（客户端显式 `credentials:'omit'`）。
- 内容类型：`Accept: application/json`；POST body 为 JSON 时 `Content-Type: application/json`。
- 奖励类 POST 会附设备证据（有则附）：`X-Loomy-Device-Token: <deviceToken>`、`X-Loomy-Risk-Authorized: true`。设备证据获取见 `docs/PROTOCOL.md` §6。
- 奖励安全验证通过后重放原请求时带：`X-Loomy-Reward-Verification: <verificationId>`。
- 签到日期：北京时间（Asia/Shanghai）当天，格式 `YYYY-MM-DD`；源码中用 `Intl.DateTimeFormat('en-CA', {timeZone:'Asia/Shanghai'})`。
- 所有奖励都是服务端幂等/限次；插件不伪造成功，只有服务端明确 `claimed`/`rewardGranted` 等才上报领取。

### 2.1 奖励安全验证（极验 Geetest V4）

奖励 POST 返回 HTTP 409 且 `code === "FREE_REWARD_VERIFICATION_REQUIRED"` 时，响应里会有 `verificationId`、`captchaId`、`expiresAt`（可能在顶层或 `data`；`first-login` 成功响应可能在 `data.rewardProtection.rewardVerification` 里内联携带）。

验证流程：

```text
1) POST 原奖励接口
   ← 409 { code: "FREE_REWARD_VERIFICATION_REQUIRED", verificationId, captchaId, expiresAt }
2) POST /api/workspace/points/reward-verification/verify
   body: { verificationId, lot_number, captcha_output, pass_token, gen_time }
   说明: 该请求不带设备证据头，也不带 X-Loomy-Reward-Verification
3) 带 X-Loomy-Reward-Verification: <verificationId> 重放第 1 步
```

`lot_number / captcha_output / pass_token / gen_time` 来自极验 V4 的 `seccode`。桌面端自行完成滑块；插件的极验求解器见 `src/geetest-solver.mjs` 与 `scripts/geetest_v4_solve.py`（PyPasser）。插件里目前只有「签到」路径接了这个自动求解。

常见错误码：

| code | 含义 |
|---|---|
| `FREE_REWARD_VERIFICATION_REQUIRED` | 需要安全验证（HTTP 409） |
| `FREE_REWARD_VERIFICATION_INVALID` | 验证材料无效/过期 |
| `FREE_REWARD_VERIFICATION_UNAVAILABLE` | 验证服务不可用 |
| `FREE_REWARD_VERIFICATION_CANCELLED` | 取消验证 |
| `FREE_REWARD_REJECTED` | 当前账号不满足领取条件 |
| `DAILY_CHECK_IN_DATE_CHANGED` | 签到日期已变更（只能当天） |
| `DAILY_CHECK_IN_INACTIVE` | 签到未开放 |
| `200047` | 引导任务尚未完成（HTTP 400 业务码） |

## 3. 领积分活动接口

### 3.1 每日签到

| 项 | 内容 |
|---|---|
| 方法路径 | `POST /api/workspace/points/daily-check-in` |
| 鉴权 | Cookie / Bearer 均实测可用；奖励 POST 建议同时带 Origin 和设备证据头 |
| 请求体 | `{"businessDate":"2026-12-31"}`（必须是北京时间当天） |
| 响应 `data` | `{"dailyCheckIn":{"status":"claimed","amount":2000,"businessDate":"2026-12-31","resetsAt":"2026-12-31T16:00:00.000Z"}}` |
| 幂等 | 同一天重放仍返回 `claimed`（同金额），不重复发 |
| 限制 | 日期只能是今天；昨天/明天 409 `DAILY_CHECK_IN_DATE_CHANGED`；可能要求安全验证 |

请求示例：

```http
POST /api/workspace/points/daily-check-in HTTP/1.1
Host: loomy.xunfei.cn
Cookie: loomy_web_session=<value>
Content-Type: application/json

{"businessDate":"2026-12-31"}
```

说明：

- 签到前通常先 `GET /api/workspace/auth/points-summary` 看 `dailyCheckIn.status` 是否为 `available`；`claimed` 表示当天已签。
- 桌面端把 `dailyCheckIn.amount` 展示出来，额度不要写死；仓库 2026-12-27 与 2026-12-29 实测为 2000。
- 签到奖励进入「每日积分」，当日有效；`permanent` 永久积分不随日重置。

### 3.2 首次登录奖励

| 项 | 内容 |
|---|---|
| 方法路径 | `POST /api/workspace/points/first-login` |
| 鉴权 | Cookie + Origin；奖励路径，建议附设备证据头 |
| 请求体 | `{}`（空对象） |
| 响应 `data` | `{ alreadyProcessed, rewardProtection?: { rewardGranted?, rewardVerification? }, dailyQuota?, dailyConsumed?, registerReward?, inviteeReward?, inviterReward?, invitationCodes? }` |
| 触发 | 桌面端登录后前台自动调用；插件在「一键收菜」/签到后自动收菜里调用 |
| 幂等 | 一次性；重放返回 `alreadyProcessed:true`（仓库真机实测） |

说明：

- 如果 `rewardProtection.rewardVerification` 存在，需要先走 2.1 的安全验证流程。
- 响应里的 `registerReward / inviteeReward / inviterReward` 表明首登与邀请关系奖励有关联，但金额/条件由服务端返回，客户端不写死。

### 3.3 新手任务

#### 查询任务状态

| 项 | 内容 |
|---|---|
| 方法路径 | `GET /api/workspace/onboarding/tasks` |
| 鉴权 | Cookie / 账号令牌 |
| 请求体 | 无 |
| 响应 `data` | `{ tasks: { [key]: boolean }, earned: number, total: number }` |

#### 领取任务奖励

| 项 | 内容 |
|---|---|
| 方法路径 | `POST /api/workspace/onboarding/tasks/complete` |
| 鉴权 | Cookie + Origin；奖励路径，建议附设备证据头 |
| 请求体 | `{"key":"first_message"}`（key 只能是下列 6 个之一） |
| 响应 `data` | `{"alreadyCompleted": false, "balance": 10000}`（`balance` 是插件映射的 `earned`，不是单次增量） |
| 幂等/限制 | 已完成重放 `alreadyCompleted:true`；未知 key 400「未知的 task key」；任务未完成 400 code `200047` |

6 个 key 与界面文案：

| key | 界面文案 | 服务端认可的真实行为（源码/文档） |
|---|---|---|
| `first_message` | 发送你的第一条消息 | 完成一次有可见结果的对话 |
| `pick_skill` | 试试选择一个技能 | 对话中实际使用技能 |
| `generate_ppt` | 生成第一份 PPT | 产出 `.pptx` 文件（artifact） |
| `set_schedule` | 设置定时任务 | 成功创建定时任务 |
| `install_skill` | 在技能广场安装一个技能 | 成功安装广场技能 |
| `configure_remote` | 配置远程控制 | 成功配置远程渠道 |

说明：

- 桌面端 `Jb` 白名单即这 6 个 key；`qq = [first_message, pick_skill, generate_ppt]` 三个 key 遇到 `200047` 时会等 3 秒重试一次。
- 客户端会在真实操作完成后自动上报；未到账时可以点「验证并领取」，服务端校验通过才发。
- 奖励为一次性、按账号维度；插件本地用 `onboardingDone[key]` 去重。

### 3.4 邀请码与邀请状态

#### 查看自己的邀请码 / 是否已激活

| 项 | 内容 |
|---|---|
| 方法路径 | `GET /api/workspace/invitation-codes`；`GET /api/workspace/points/activation` |
| 鉴权 | Cookie / 账号令牌 |
| 响应 | 前者 `{ list: [{ inviteCode, usedCount, maxUses, status }] }`；后者 `{ activated, appliedInvitationCode }` |

#### 激活邀请码

| 项 | 内容 |
|---|---|
| 方法路径 | `POST /api/workspace/points/activation` |
| 鉴权 | Cookie + Origin；奖励路径，建议附设备证据头 |
| 请求体 | `{"inviteCode":"XXXXXX"}`（去空白、≤128 字符、无控制字符） |
| 响应 `data` | `{"activated": true, "alreadyActivated": false}` |
| 幂等 | 已激活返回 `alreadyActivated:true` |

说明：桌面端只有接口，没有「输入邀请码」的界面；该活动的主场在官网。官网前端管理员配置文案为「每成功邀请 1 人，双方各得 5000 积分」，档位抽奖/京东卡规则见 §5。

### 3.5 积分兑换码

| 项 | 内容 |
|---|---|
| 方法路径 | `POST /api/workspace/points/redemption-codes/redeem` |
| 鉴权 | Cookie + Origin；奖励路径，建议附设备证据头 |
| 请求体 | `{"code":"XXXX-XXXX"}`（去空白、≤128 字符、无控制字符） |
| 响应 `data` | `{"redeemed": true, "points": 5000, "targetType": "personal", "senderName": "活动"}` |
| 幂等 | 每个码是否只能用一次由服务端决定；插件本地按 code 去重 |

官网说明：积分中心→「个人积分账户」→「兑换码」→「立即兑换」，预计 1 分钟内到账。

### 3.6 宠物工作奖励（当前不可用）

| 项 | 内容 |
|---|---|
| 方法路径 | `POST /api/workspace/pet-work/rewards` |
| 请求体 | 客户端调用点未找到；空对象 `{}` 实测 400「积分请求参数无效」 |
| 状态 | 仓库记录当前不可用；插件 `claimPetWorkReward` 只保留骨架，`runDaily` 需显式 `petWork:{enabled:true,body}` 才执行，默认不启用 |

### 3.7 活动与福利（公开海报）

| 项 | 内容 |
|---|---|
| 方法路径 | `GET /api/workspace/public/promo-banners` |
| 鉴权 | 无（`credentials:'omit'`） |
| 请求体 | 无 |
| 响应 `data` | `{ list: [...] }`，`cache-control: no-store` |

条目字段：

| 字段 | 含义 |
|---|---|
| `id` | 活动 ID（字符串） |
| `title` / `description` | 标题 / 描述 |
| `buttonText` | 按钮文案，例如「立即领取」「立即购买」 |
| `actionType` | `link`（跳链接）、`dismiss`（仅关闭）、`dailyCheckIn`（触发每日签到） |
| `linkUrl` | `link` 类型的目标地址（站内路径或 HTTPS） |
| `displayType` | `center`（居中弹窗）或 `bottomRight`（右下角卡片） |
| `bannerImageUrl` / `contentImageUrl` | 海报图 / 内容图地址 |
| `dailyAutoPopup` | 是否每日自动弹出 |
| `startAt` / `endAt` | 生效起止时间（Unix 秒） |
| `sort` | 展示排序 |

2026-12-31 10:09（北京时间）实抓快照：

| title | buttonText | actionType | displayType | 时间（北京时间） | 去向 |
|---|---|---|---|---|---|
| 每日积分签到 | 立即领取 | `dailyCheckIn` | `bottomRight` | 2026-11-25 16:39 ~ 2028-01-01 16:39 | 触发 `points/daily-check-in` |
| 跨年特别福利 | 立即购买 | `link` | `bottomRight` | 2026-12-29 15:03 ~ 2027-01-09 00:00 | 文案「限时五折，9.9元购5000积分」→ `https://loomy.xunfei.cn/profile/points` |

说明：`promo-banners` 是运营位，不保证都是免费领积分；可能是签到、外链活动或购买优惠。插件当前没有读取它。

## 4. 相关但非领分的接口

| 用途 | 方法路径 | 请求/要点 |
|---|---|---|
| 积分摘要 | `GET /api/workspace/auth/points-summary` | 无 body；返回 `{ permanent, daily, available?, dailyCheckIn:{status, amount, businessDate, resetsAt} }`；Bearer 实测可用 |
| 团队积分余额 | `GET /api/workspace/team/points/balance` | 团队上下文；返回 `teamId/currentBalance/totalEarned/...` |
| 近 7 天用量 | `GET /api/workspace/points/usage?timezone=Asia/Shanghai` | `timezone` 参数必填合法时区 |
| 积分流水 | `GET /api/workspace/points/records?pageNo=1&pageSize=20&direction=debit\|credit&granularity=chat\|msg\|purpose` | 只读；`pageSize` 1-100 |
| 消费归因 | `GET /api/workspace/points/by-chat?chatId=` / `by-turn?turnId=` | 查某次对话/轮次消耗 |
| 购买积分产品 | `GET /api/workspace/points/products` | 只读；由客户端带登录态 |
| 创建支付订单 | `POST /api/workspace/points/checkout` | body `{productId, versionId, paymentMethod:"wechat"\|"alipay"}` |
| 查询订单 | `GET /api/workspace/points/orders/{bizOrderNo}`（带 `/query` 可刷新支付状态） | 充值/支付用，不发积分 |
| 打开积分中心 | `POST /api/workspace/auth/desktop-handoff` | Bearer 桌面会话；返回 `{ticket}`（60s 有效），打开 `https://loomy.xunfei.cn/auth/desktop#ticket=<ticket>` |
| 积分中心网页 | `GET /profile`、`/profile/points`、`/profile/usage` | 个人中心 / 购买积分 / 积分与用量；「积分余额」入口实际会打开这些网页 |
| 团队每日限额 | `GET /api/workspace/team/points/daily-limit`、`PUT` 同路径 | `PUT` body `{enabled, dailyLimitPoints, timezone}`，仅团队管理员 |

## 5. 官网邀请裂变（非桌面安装包内容）

官网前端代码里能读到邀请活动规则与「官网当前展示期」选择器；这些配置在服务端，安装包只管 `points/activation` 激活。

- 基础文案：**每成功邀请 1 人，双方各得 5000 积分**，由共用邀请码服务自动发放。
- 默认示例（「Loomy 秋日集结号」，2026-10-18 ~ 2026-11-19，默认 `enabled:false`，只用于说明结构）：
  - 邀请满 3 人：+1 次抽奖机会；
  - 满 5 人：+2 次抽奖机会 + 10 元京东卡；
  - 满 10 人：+5 次抽奖机会 + 50 元京东卡；
  - 满 20 人且排名前 10：进入资格审核，示例奖品 AirPods 5。
- 抽奖池：5000 积分、10000 积分、10/20/50/100 元京东卡、谢谢参与。
- 当前期次的档位、奖品、库存、排行榜都以官网活动页/服务端为准；以上默认值**不能当作现值**。

管理端（仅记录证据，不是用户接口）另有 `/api/admin/invitations*`、`/api/admin/activities` 等管理接口，需要管理员权限。

## 6. 插件 v0.7.7 实现现状

| 能力 | 代码位置 | 状态 |
|---|---|---|
| 自动签到 | `src/points.mjs` `autoCheckin` → `checkinCore`；`index.mjs` `auth.checkin` | 已接；与手动签到共用 `checkinCore`，账号令牌 Bearer 或网页 Cookie 任一可用；409 自动用 PyPasser 解极验，失败回 `captcha` 提示（不弹窗） |
| 手动签到 | `src/points.mjs` `manualCheckin` → `checkinCore`；卡片 `loomy-checkin` | 已接；Bearer/Cookie + 证据头；409 先自动求解，失败打开本地极验页 |
| 一键收菜 | `index.mjs` 卡片 `loomy-farm` → `src/quotafarm.mjs` `runDaily({force:true})` | 已接；账号令牌 Bearer 或网页 Cookie 任一可用；首登 + 签到 + 6 新手任务；不传 inviteCode/redemptionCodes/petWork，所以不含邀请/兑换码/宠物；需验证时经注入的 `solveVerification` 自动解极验 |
| 签到后自动收菜 | `index.mjs` `LOOMY_DESKTOP_AUTO_FARM=1` | 已接；账号令牌或 Cookie 均可；`runDaily({includeCheckIn:false})`，只补首登 + 任务；`claimedPoints` 按积分增量统计并追加「额外收菜 +N 积分」 |
| 首登 | `quotafarm.mjs` `claimFirstLoginFor` | 已实现；在 `runDaily` 里；支持 `pending/resume` |
| 新手任务 | `quotafarm.mjs` `farmOnboarding` / `claimOnboardingTaskFor` | 已实现；本地 `onboardingDone`；前三个 key 遇 200047 3 秒重试一次 |
| 邀请码激活/查询 | `quotafarm.mjs` `claimActivation` / `invitations` | 库函数已实现，**没有插件入口** |
| 兑换码 | `quotafarm.mjs` `redeemCode` | 库函数已实现，**没有插件入口** |
| 宠物奖励 | `quotafarm.mjs` `claimPetWorkReward` | 库函数保留，默认不启用；当前上游不可用 |
| 每日调度器 | `quotafarm.mjs` `createDailyScheduler` | 已写好但 `index.mjs` 没有启动；目前靠宿主每日 `auth.checkin` 触发 |
| 活动海报/官方活动 | 无 | 插件未读取 `promo-banners`，不会自动点活动或领取海报奖励 |

已知缺口：

1. `runDaily` 不传 `inviteCode`/`redemptionCodes`/`petWork`，邀请码激活、兑换码、宠物奖励只有库函数没有卡片入口。
2. 官网邀请活动、抽奖、京东卡、排行榜、活动海报、跨年购买优惠都没有接自动化。
3. 极验自动求解依赖本机 Python 3 与 `httpx`/`cryptography`/`numpy`/`pillow`（vendored PyPasser），缺失时自动退回人工验证页或 `captcha` 提示。

## 7. 复现步骤

```powershell
# 1. 看安装包内层
7z l "%USERPROFILE%\Downloads\Loomy-Setup-2.0.2.exe" | Select-String "app-64.7z"

# 2. 解出 app-64.7z 与 app.asar
7z x "%USERPROFILE%\Downloads\Loomy-Setup-2.0.2.exe" -o"<dir>" "$PLUGINSDIR\app-64.7z"
7z x "<dir>\$PLUGINSDIR\app-64.7z" -o"<dir>" "resources\app.asar" "resources\loomy-release.json"

# 3. 解 asar（有 Node 时可用）
npx --yes @electron/asar extract "<dir>\resources\app.asar" "<dir>\app"

# 4. 还原 \uXXXX 后搜索
#    grep -R "daily-check-in\|first-login\|onboarding\|promo-banners\|redemption-codes" "<dir>\app\electron"
#    grep -R "新手任务\|活动与福利\|每日积分签到\|验证并领取" "<dir>\app\dist"

# 5. 抓当前公开活动配置
curl "https://loomy.xunfei.cn/api/workspace/public/promo-banners"
```

本次实际是用 7-Zip 列安装包、再用 Node 解析 asar 头部直接解包（`npx` 当时不可用）；上面 `npx @electron/asar` 是等价做法。

## 8. 相关文档

- 协议总表与真机验证：[PROTOCOL.md](./PROTOCOL.md) §5（积分与签到）、§6（设备证据）
- 配额/农场逆向与真机记录：[SPOOF-QUOTA.md](./SPOOF-QUOTA.md)
- 插件实现：[index.mjs](../index.mjs)、[points.mjs](../src/points.mjs)、[quotafarm.mjs](../src/quotafarm.mjs)、[geetest-solver.mjs](../src/geetest-solver.mjs)
- 官方文档：<https://loomy.xunfei.cn/docs/user-guide/credits>
