# 付费 `deepseek-v4.1-flash-1214` 免费化：静态逆向与假设清单（task-3）

- 日期：2026-12-22（Asia/Shanghai）
- 角色：static-billing（静态逆向/免费路径）
- 范围：Loomy Desktop 2.0.2 解包源码（`loomy-re/app/electron/chunk-2ADW5JLJ.js`、`chunk-MYPSKMC3.js` 及关联 chunk）＋ 真实模型目录/积分台账的**只读**观测 ＋ 同期 live 代理已写入证据的只读引用。
- 约束：**未发送任何付费 deepseek 请求**；未改插件/共享文件；未打印 cookie/session 明文；只读请求仅 `GET /desktop/models`、`GET /api/workspace/...points...` 与 `POST /api/workspace/auth/model-session`（不扣分）。
- 只读观测时的账户基线：`permanent 11555 / daily 4655`（14:04 左右；daily 已因其它代理并发测试下降，非本文件产生）。
- 关联证据：`loomy-re/evidence/deepseek-free/static.md`（本任务的证据日志）。同期 live 证据（`variants.jsonl`、`free-surfaces.jsonl`、`billing.jsonl`）由其它代理写入，本文件只在“截至撰写时”引用，不代替其最终结论。

---

## 0. 结论速览

1. **静态层没有找到“0 积分直连 deepseek”的硬证据。** 客户端里没有任何把 `is_free`/`free`/`internal` 传给模型网关的字段；`is_free` 仅用于目录展示（`dist` 的 `Fm` 函数），且当前真实目录 12 行**没有** `is_free=true`。
2. **客户端唯一的显式免费模型通道**是 `POST /api/v1/free/assistant/completion`：固定 `spark-x2.6`、0 积分、严格 `{mode, draft?, context}`；模型字段/查询参数/请求头 model 均被忽略或 400（已由 live 验证）。它不能选 deepseek。
3. **真实存在的“内部/伪模型”只有 3 个**，都不在目录中，由服务端映射：
   - `feed.profile`、`feed.generate`：`body.model` 直接等于 purpose 字符串（2AD@1302664）。
   - `kb.audio`：官方音频摘要的固定 `modelId`（MYP@476367），客户端显式容忍响应 `model != "kb.audio"`（2AD@1812259）。
   - `auto`：服务端路由器；客户端只注入 `loomy_auto` 提示（2AD@942287/2152307），此前实测 `auto → spark-x2.6` 扣 1 分（`verification-log.md`）。
4. **服务端确实按 `X-Loomy-Request-Purpose` 做“路由+台账分类”**：
   - live（`free-surfaces.jsonl`）：deepseek + `X-Loomy-Request-Purpose: kb.vision` + `X-Loomy-Billing-Idempotency-Key: library-image:<sha256>` → 响应 `model=qwen3.8-flash`、扣 1 分；
   - 我刚复读真实台账：`GET /api/workspace/points/records?...granularity=purpose` 出现了新行 `purpose:"kb.vision", sourceEndpoint:"/api/v1/chat/completions", points:1`；
   - 普通 chat（无 purpose 头）入账为 `purpose:"chat.message"`。
   → **`X-Loomy-Request-Purpose`（或与 `X-Loomy-Billing-Idempotency-Key` 的组合；见 §3 H2 的拆分实验 T1/T2）可直接改写服务端所选模型，并进入计费台账的 purpose 维度**。这既是“改写风险”，也是唯一有源码依据的“免费账”切入点：若某些 purpose 走内部/背景额度或 0 分，台账与余额会直接反映。
5. **真正与“用户选中的 deepseek”一起被客户端发送的 purpose** 只有：`memory.extract`、`memory.dream`、`skills.learn`（记忆/技能 harness 用用户模型；2AD@2026643/2052169/2058441/2066262）以及 `kb.vision`（视觉模型，当前被服务端改写）。因此**“模型不被改写 + 可能按免费账计费”的首选实测组合 = deepseek + memory.extract / memory.dream / skills.learn**。
6. **`X-Loomy-Billing-Idempotency-Key` 只用于 kb.vision / kb.audio**（库文件+模型+分片的确定性 sha256，语义是“重复分析去重计费”）。普通 chat 复用同一 key：live 已实测**仍各扣 1 分**（`variants.jsonl` idem-a1/a2），不是通用免计费。关键剩余问题是：**改写是 purpose 还是 billing key 触发的**（T1/T2 拆分），以及同一 key 在非改写 purpose / kb.vision 下是否去重。
7. 模型 id 变体（`deepseek-v4.1-flash`、`:free`、`-free`、大写、`-preview` 等）在 live 中大多被服务端**回退到 `spark-x2.6` 并扣 1 分**（`variants.jsonl`）；未列出的模型 id 该行为也与社区插件 README 的“悄悄用 spark-x2.6-low 回答”一致。**判断是否真 deepseek 必须看响应 `model` 字段，不能只看 200 + 有内容。**
8. 最高优先级的新实测（不在 live-variants 计划内的）：**伪模型别名**（`feed.generate` / `feed.profile` / `kb.audio` 作为 `model` 发送）、**改写触发源拆分**（purpose-only vs key-only）、**非改写 purpose 的计费**（memory.dream/skills.learn/memory.extract）、以及**计费幂等 key 在非 chat 普通路径的复用**。

> 一句话：**静态上不存在“改一个字段就免费”的现成路径；最有信息量的 3 组实验是 ① purpose 只改路由/计费不改模型的组合（memory.*/skills.learn）、② purpose 与 billing key 的触发源拆分 + key 复用、③ 3 个伪模型别名。**

---

## 1. 基线事实（只读观测 + live 引用）

### 1.1 模型目录（`GET https://loomyad.xunfei.cn/api/v1/desktop/models`，Bearer，2026-12-22 ~14:05）

12 行；**全部没有 `is_free` 字段**；`protocol` 均为 `openai_chat`：

| 顺序 | id | display_multiplier | token_pricing（input/output/cached，/M） | vision | 默认标记 |
|---|---|---|---|---|---|
| 0 | `spark-x2.6` | 1 | 225 / 900 / 25，ceil_per_request | false | `is_default_model` + `is_default_small_model` |
| 1 | **`deepseek-v4.1-flash-1214`** | **2** | **500 / 2000 / 10**，ceil_per_request | **true** | — |
| 2 | `Hy4-Flash` | 0.5 | 125 / 500 / 5 | true | — |
| 3 | `GLM-5.3-Flash` | 0.8 | 200 / 700 / 75 | true | — |
| 4 | `qwen3.8-flash` | 1 | 200 / 675 / 25 | true | — |
| 5–7 | `doubao-seedream-5.5`、`Hy-Image-3.5-preview`、`doubao-seedream-5-lite` | 1 | null（图片） | true（image 输出） | — |
| 8–10 | `seedance-2-0-fast`、`seedance-2-0`、`seedance-2-5` | 1 | null（视频） | true（video 输出） | — |
| 11 | `auto` | 1 | **null** | true | — |

- `deepseek-v4.1-flash-1214`：`reasoning_efforts` = none/low/medium/high/xhigh，支持 function calling、vision。客户端归一化会把 `protocol: openai_chat` 映射为 `openai-chat`（MYP@146141 附近 / `normalizeOfficialModels`）。
- `is_free` 只被 normalize 进目录对象（MYP@147510 段），渲染层仅用于展示“免费”（`dist/assets/app-5A8HkEoz.js` 的 `Fm`），主进程**没有任何请求字段**由 `is_free` 派生。

### 1.2 台账只读观测（14:13 左右）

`GET https://loomy.xunfei.cn/api/workspace/points/records?pageNo=1&pageSize=100&direction=debit&granularity=purpose`
（Cookie + `X-Loomy-Client: loomy-desktop/2.0.2`）：

| purpose | sourceEndpoint | points | ledger_count | 备注 |
|---|---|---|---|---|
| `chat.message` | `/api/v1/chat/completions` | 12802 | 843 | 普通 chat（无 purpose 头） |
| **`kb.vision`** | `/api/v1/chat/completions` | **1** | **1** | live 的 `purpose=kb.vision` deepseek 探针产生（响应被改写为 qwen3.8-flash） |
| `image_edit` | `/api/v1/images/edits` | 185 | 1 | |
| `image_generate` | `/api/v1/images/generations` | 110 | 1 | |

另：`granularity=chat` / `granularity=msg` 正常出现 `recordKind=chat_aggregate` / `msg_aggregate`，带 `chatId` / `msgId`、`points`；`GET /api/workspace/points/by-chat?chatId=<ChatId>` 可读单 chat 的 `{found, points_consumed, ledger_count, firstCreatedAt, lastCreatedAt}`（我用 live idem-a1 的 ChatId 只读验证过：found=true, points_consumed=1, ledger_count=1）。
→ **计费 oracle**：`by-chat`（按 ChatId）＋ `granularity=purpose`（按 purpose）＋ `points-summary` 三者交叉，不被其它代理并发请求的总额变化误导。详见 §2.6。

### 1.3 同期 live 观测（其它代理证据，截至撰写时）

| 现象 | 来源 | 对静态结论的意义 |
|---|---|---|
| `free/assistant/completion` → 200、`model=spark-x2.6`、`points_consumed=0`；body 加 model/stream 等 → 400；query `?model=deepseek...` → 仍 spark；未知 mode（generate/rewrite/title/ask/summarize/completion）→ 400 | `free-surfaces.jsonl` | 免费通道固定 spark；无 model 选择面 |
| deepseek + purpose `kb.vision` + `library-image:<sha256>` key → 200、`model=qwen3.8-flash`、points=1 | `free-surfaces.jsonl` | **purpose/ key 能改写模型**；服务端有 purpose 策略 |
| deepseek + 同一 `X-Loomy-Billing-Idempotency-Key`、不同 ChatId/prompt 两次 → 双双 200、各扣 1 分、响应不同 | `variants.jsonl` idem-a1/a2 | 该 key 在普通 chat 上**不去重** |
| `deepseek-v4.1-flash` / `:free` / `-free` / 大写 / `-preview` → 200 但 `model=spark-x2.6`，扣 1 分；`DeepSeek V4.1 Flash 1214` / `:0` 等 → 429/繁忙 | `variants.jsonl` | 未列出 id 走回退，不是 deepseek；429 不扣分 |
| `/conversations/<id>/title/generate`：仅 Bearer → 业务码 100002「缺少 token」；加 `token` 头后 → `TEAM_MODEL_UNAVAILABLE`（400）/ `ATHENA_RESOURCE_NOT_FOUND`（200 业务码）；GET → 404 | `free-surfaces.jsonl` | legacy 路由存在但当前不可用/不返回内容 |
| `/kb/vision`、`/kb/audio` 直接 POST/GET → 404 | `free-surfaces.jsonl` | 不是独立路由（kb 走 `/chat/completions` + purpose 头） |

---

## 2. 客户端请求面：谁加了什么（静态）

### 2.1 三段式头模型

**a) 服务/调用方**（feature 级）：

| 调用 | method/path | body.model | 显式头（除 Authorization/Content-Type） | 源码 |
|---|---|---|---|---|
| 普通 chat | `POST /api/v1/chat/completions` | 用户选的 model 或 `auto` | 由 harness 给 `ChatId/TurnId/MsgId/traceparent/X-Loomy-Device-ID`；无 purpose | 2AD@2026643；捕获见 `redacted-chat-capture.json` |
| 输入补全 | `POST /api/v1/free/assistant/completion` | 无（固定） | `TurnId` + `wr(runtime)`(=`X-Loomy-Device-ID`) | 2AD@1651321、1648236 |
| 标题 | `POST /api/v1/chat/completions` | `officialTitleRuntime` 选的 small 模型 | `X-Loomy-Request-Purpose: chat.title`、`ChatId`、`TurnId`、`traceparent`、`X-Loomy-Device-ID` | 2AD@2023920；MYP@472681 |
| 精选 feed | `POST /api/v1/chat/completions` | **= purpose**（`feed.profile`/`feed.generate`） | `X-Loomy-Request-Purpose: <purpose>`、`TurnId`、`X-Loomy-Device-ID` | 2AD@1302664 |
| 记忆/技能 | harness（openai-chat → `/chat/completions`） | 用户选的 model | `X-Loomy-Request-Purpose: memory.extract|memory.dream|skills.learn`、`ChatId`、`TurnId`、`X-Loomy-Device-ID` | 2AD@2026643、2052169、2058441、2066262 |
| 知识库视觉 | `POST /chat/completions`（或 `/responses`、`/messages`） | 视觉模型 profile（`visionModelSelection`；默认 `auto`） | `X-Loomy-Request-Purpose: kb.vision`、`X-Loomy-Billing-Idempotency-Key: library-image:<sha256>`、`X-Loomy-Device-ID` | 2AD@1808041/1808079 |
| 知识库音频 | `POST /chat/completions` | **`kb.audio`** | `X-Loomy-Request-Purpose: kb.audio`、`X-Loomy-Billing-Idempotency-Key: library-media:<sha256>`、`X-Loomy-Device-ID`（可选 `...t`） | 2AD@1811687；MYP@476367 |
| 图片 | `POST /images/generations` 或 `/images/edits` | 选中的图片模型 | `X-Loomy-Request-Purpose: image_generate|image_edit`、`X-Loomy-Device-ID`、可选 ChatId/MsgId/TurnId | 2AD@1064754 |
| 搜索 | `POST /search/tencent` | 无 | `X-Loomy-Request-Purpose: search.web`、`X-Loomy-Device-ID`；body `{query, Mode:0}` | MYP@452626 |
| 视频 | `/videos` 等 | 选中视频模型 | 仅 `Idempotency-Key: uuid` + Authorization + Client（无 purpose/Kernel） | 端点清单 |

**b) `createCoreFetch`（`tI`，MYP@455452）** —— 所有官方模型请求的外层：

- 仅当 origin 匹配、pathname 以 `baseUrl` 路径前缀开头、且 `Authorization === "Bearer " + session`（或 `x-goog-api-key === session`）才接管；否则**删除** `X-Loomy-Client`/`X-Loomy-Kernel`，原样转发。
- 始终删除入站 `x-loomy-device-token`、`x-loomy-risk-authorized`、`x-loomy-operation-key`；然后设置 `X-Loomy-Client`（`desktopClient(version,{marked})`：`loomy-desktop/<ver>` 或 `loomy-desktop/<ver>-unmarked`）。
- 若 `POST` 且 pathname 命中 `gU`（MYP@454982）：
  ```
  chat/completions | responses | messages | models/<id>:(streamGenerateContent|generateContent)
  images/(generations|edits) | videos | search/tencent
  free/(pet/(comment|reward) | assistant/completion)
  athena/chat/completions | conversations/<id>/title/generate
  ```
  则追加 `evidence.headers()`（可用时仅 `X-Loomy-Device-Token` + `X-Loomy-Risk-Authorized: true`）并 `noteExecution()`。
- 若传入 `mark` 对象（native `hasMark(appVersion)===true` 才有），对请求 body 求前 64 KiB digest，签名后把 `traceparent` 第三段写成 `<random8><mark8>`（MYP@459563–460909）。没有 mark 时 traceparent 是普通 `00-<32hex>-<16hex>-01`。
- 头清单 `eI`（MYP@454904）：`x-loomy-device-token`、`x-loomy-risk-authorized`、`x-loomy-operation-key`。**`X-Loomy-Operation-Key` 客户端从不生成，只被删除**；2.0.2 里没有任何取值/构造。

**c) 模型代理（`createModelProxy`，2AD@2146278–2157000）** —— 只对经 harness 的 chat/模型请求：

- 路由校验：openai-chat 只允许 `/v1/chat/completions`，openai-responses `/v1/responses`，anthropic `/v1/messages`，google `/v1/models/<model>:generateContent|streamGenerateContent`；body.model 必须等于固定 profile.modelId（google 允许缺省）。
- 删除入站 `x-loomy-client`、`x-loomy-kernel`，再设 `X-Loomy-Kernel`（`pi/1.4.0` = sparkharness；`opencode/2.0.18` = opencode-v2；`kernelIdentity` 2AD@2156940）。
- 设 `X-Loomy-Request-Id: <uuid>`（仅 official）。
- 转发送入的 `idempotency-key`（`^[\x21-\x7E]{1,256}$`，2AD@2152348）；`Idempotency-Key` 同样经 coreFetch 透传。
- 注入 `loomy_auto`：见 §2.2。

**d) 关键头事实**

- `X-Loomy-Client` 在 2.0.2 只有 `loomy-desktop/<version>` 与 `loomy-desktop/<version>-unmarked` 两种（MYP@237491–237730）；全应用检索 `loomy-web|loomy-ios|loomy-android|loomy-internal|loomy-mobile|loomy-cli` 均为 0。**web/mobile/internal 客户端变体是纯假设**。
- `X-Loomy-Kernel` 只有 `pi/1.4.0` / `opencode/2.0.18` 两个真实值（2AD@2156940）。
- `X-Loomy-Request-Purpose` 的客户端枚举见 §2.3；普通 chat **不带**。
- `X-Loomy-Billing-Idempotency-Key` 见 §2.4。
- `traceparent` 的 `mark` 是客户端完整性标记（native HMAC，2.0.2 key 固定），拼接在 parent-id 后 8 hex；与 `X-Loomy-Client` 是否带 `-unmarked` 配套。**静态上没有任何字段显示 mark/证据头会影响计费**（只可能影响风控/限额，黑盒）。
- 证据头 `X-Loomy-Device-Token`（`v2:…`）与 `X-Loomy-Risk-Authorized: true` 可选（无 token 就照发）；只在 POST+gU 上附。

### 2.2 `loomy_auto`（唯一 auto 提示）

- 定义（2AD@942287–942950）：
  ```
  const fj = "loomy_auto";
  autoHint = ({text, previous, attachments=[]}) => ({
    user_text: clip(plainUserText(text), 4000),
    prev_user_text: clip(plainUserText(previous), 500),
    attachments: attachments.filter(string non-empty).slice(0,16).map(trim+slice(0,128))
  });
  subagentAutoHint = ({task, subagentId}) => ({ user_text: clip(task,4000), subagent_id: trim(slice(0,128)) });
  withAutoHint(profile, body, hint) {
    if (!hint || profile.providerId!=="official" || profile.modelId!=="auto" ||
        (profile.protocol||"openai-chat")!=="openai-chat" || hasOwn(body,"loomy_auto")) return false;
    body.loomy_auto = hint; return true;
  }
  ```
- 注入点：模型代理在转发前 `wj(r, Ee, E)`（2AD@2152307）；`autoHint` 来自 run（2AD@994085；子代理用 `subagentAutoHint`）。
- `LOOMY_CAPTURE_RESPONSE_MODEL=1` 仅在 official + modelId==="auto" 时设（2AD@2015081、2106492）；pi 适配器会把与请求 id 不同的响应 `model` 记入 `responseModel`（`chunk-O5EZCY5R.js`），说明服务端返回的响应 `model` 就是实际路由模型 → 实测必须读取它。
- 目录中 `auto`：`token_pricing=null`、`display_multiplier=1`；历史实测 `auto` 简单提示走 `spark-x2.6` 扣 1 分（`verification-log.md`）。**auto 是否会被复杂提示/attachments 路由到 deepseek、以及如何计费，只能实测。**

### 2.3 purpose 枚举与客户端模型选择（完整表）

| purpose 值 | 真实客户端是否发送 | 客户端同时发送的 body.model | 备注/静态依据 |
|---|---|---|---|
| （无） | 普通 chat | 用户选择 / `auto` | 捕获 `redacted-chat-capture.json`；台账记为 `chat.message` |
| `chat.title` | 是（标题任务） | **`is_default_small_model` → 当前 `spark-x2.6`**（MYP@472681：`find(is_default_small_model) \|\| find(id===A.modelId) \|\| find(is_default_model)`） | body 强制 `response_format:{type:"json_object"}`、`enable_thinking:false`、`chat_template_kwargs`、`thinking:{type:"disabled"}`、`reasoning:{effort:"off"}`（2AD@2023920） |
| `feed.profile` | 是（精选规划） | **`"feed.profile"`**（= purpose 字符串） | max_tokens 预算 16384 / 上限 32768；`thinking.enabled` 等（2AD@1300926、1302664） |
| `feed.generate` | 是（精选生成） | **`"feed.generate"`** | 预算 32768 / 上限 65536；同上 |
| `kb.vision` | 是（库图片分析） | 视觉模型 profile（`visionModelSelection` 默认 `auto`；官方图片 snapshot 的 `Wx(catalog,"auto","analyze")` 取目录中第一个 `outputTypes` 含 text 且 `inputTypes` 含 image 的模型 → 当前目录顺序 = **deepseek**，MYP@148980、2AD@1069181） | prompt 固定为分类 JSON（`jMe`）；带 `X-Loomy-Billing-Idempotency-Key: library-image:<sha256>`；客户端**不校验响应 model**（`qMe` 只解析 JSON）。服务端 live 已改写为 qwen3.8-flash |
| `kb.audio` | 是（库音频摘要） | **`"kb.audio"`**（不是用户模型） | `officialAudio.runtime` 固定 `modelId:"kb.audio"`（MYP@475931）；客户端容忍响应 model 变化（2AD@1812259）；带 `X-Loomy-Billing-Idempotency-Key: library-media:<sha256>`；body `{model:"kb.audio",messages,stream:false,max_tokens:800}` |
| `memory.extract` | 是（记忆提取） | **用户选的模型**（harness profile） | 2AD@2052169；`providerHeaders` 带 purpose + ChatId + TurnId + `wr(h)`（2AD@2026643） |
| `memory.dream` | 是（记忆整合） | 用户选的模型 | 2AD@2058441 |
| `skills.learn` | 是（技能学习） | 用户选的模型 | 2AD@2066262 |
| `image_generate` | 是（图片生成） | 图片模型 | `POST /images/generations`（无 model 的 chat 路径）2AD@1064754 |
| `image_edit` | 是（图片编辑） | 图片模型 | `POST /images/edits`（multipart） |
| `search.web` | 是（内置搜索） | 无（`/search/tencent`） | MYP@452626 |
| `agent.appearance` | 否（仅 debug context 的 purpose 字段） | — | 实际图片请求头仍是 `image_generate`（2AD@1789888/1064754） |
| `video_generate` | 否（2.0.2 全源码 0 命中） | — | 视频 create 无 purpose |

**客户端没有 purpose→模型的映射表**：上面除 `feed.*`/`kb.audio` 的“伪模型 id”和标题的“小模型选择”外，其余都是“用户选的模型 + purpose 头”。服务端对 `kb.vision` 的强制改写（→ qwen3.8-flash）是服务端策略，客户端里没有 `qwen3.8-flash` 的 kb 硬编码。

> 服务端台账的 `purpose` 与客户端头发送值可对应（实测新增 `kb.vision` 行），普通 chat 无头对应 `chat.message`；但 `chat.title`/`memory.*`/`feed.*` 等在服务端是“同名记录”“归并到别的 purpose”还是“不计费/不写账”，**未测**。

### 2.4 `X-Loomy-Billing-Idempotency-Key`（全构造 + 语义推断）

全客户端仅 2 处发送：

1. **kb.vision**（2AD@1808079）：
   ```
   key = "library-image:" + sha256(`${file.absolute}|${file.size}|${file.mtime}|${profile.modelId}`).hex
   headers = f.providerId === "official"
     ? { "X-Loomy-Request-Purpose": "kb.vision", "X-Loomy-Billing-Idempotency-Key": key, ...wr(runtime) }
     : {}
   ```
   其中 `wr(runtime)` = MYP 导出的 `Bc` = `ow`（`officialDeviceHeader`，MYP@451687）→ `{ "X-Loomy-Device-ID": ... }`。
2. **kb.audio**（2AD@1811687 / 1815400 附近）：
   ```
   base = `${video.absolute}|${video.size}|${video.mtime}|${profile.modelId}`   // profile.modelId === "kb.audio"
   key(chunk) = "library-media:" + sha256(`${base}|${chunkLabel}`).hex
   key("reduce") = "library-media:" + sha256(`${base}|reduce`).hex
   ```
   每个音频分片一个 key；最后把所有分片摘要合并的请求用 `"reduce"`。分片标签由 `JMe(durationSec)` 生成（时间片描述字符串，被拼入 hash 输入）；客户端不验证服务端是否去重，只是稳定地重发。

**推断（黑盒假设）**：
- key 是“**同一库文件 + 同一模型 + 同一分片**重复分析”的计费幂等键：文件内容指纹 + 模型 + 分片 → 重试/重跑不二次扣费。这解释了为什么 `library-image`/`library-media` 前缀带“库”语义；**不是通用请求幂等键**。
- live 已测：普通 chat（无 purpose）带同一 `library-image:<hex>` key、不同 ChatId/prompt → **两次各扣 1**（`variants.jsonl` idem-a1/a2）。所以该 key 在普通 chat 上不生效（或至少不跨请求去重）。
- 未测：① purpose=kb.vision 时同一 key 是否去重（第二次是否 0 分）；② key 与 purpose 谁是改写 qwen 的触发源；③ 换 key 前缀/换 purpose 时是否去重；④ 相同 key + 相同 body + 相同 ChatId/MsgId 的“重试”是否免费（这决定重试语义，不是新内容）。
- 相关但不同的头：`Idempotency-Key`（无 `X-Loomy-` 前缀）由模型代理对任意 POST 透传（2AD@2152348），客户端只用于视频 create（端点清单）、分享、connectors；**从未在 chat 上使用**。它是否被聊天网关当作请求幂等键完全未知（H5/ T6）。

### 2.5 其它头/字段（是否可能影响计费）

| 项 | 客户端行为 | 可能影响服务端计费？ | 备注 |
|---|---|---|---|
| `X-Loomy-Operation-Key` | 只出现在 coreFetch 的删除名单（MYP@454904–454958）；无生成点 | 未知，低 | 可能是其它/旧客户端或内部操作头；实测只能随便填，概率低 |
| `traceparent` mark | native 可用时写入；无 mark 时普通 traceparent | 无静态线索；黑盒可能影响风控 | 复刻实现：`loomy-re/probe/native/mark-2.0.2.mjs`（43/43 对拍）；输入：minute、POST、`/api/v1/chat/completions`、body 前 64KiB sha256 前 32hex、random8、sha256(session) |
| `X-Loomy-Client` marked/unmarked/变体 | 见 §2.1；只可能输出 `loomy-desktop/<ver>[-unmarked]` | 未知，低 | 服务端若对“未签名/旧版/第三方客户端”有不同政策才会影响；无任何客户端证据 |
| `X-Loomy-Kernel` | `pi/1.4.0` / `opencode/2.0.18` | 未知，低 | 仅路由/指纹 |
| `X-Loomy-Device-Token` + `X-Loomy-Risk-Authorized` | 有缓存才附；仅 POST+gU | 无静态线索（风控/限额可能） | 不是“免费”字段 |
| `X-Loomy-Device-ID` | 运行时的 `deviceId`/`loomyId`/`loomy_id`（MYP@451687 校验 1–64 字符） | 未知，低 | 设备绑定/风控 |
| `loomy_auto` | 仅 `model:"auto"` + official + openai-chat 且 body 未带时注入 | 可能影响 auto 路由 | 见 §2.2 |
| body `is_free`/`free`/`billing`/`service_tier`/`metadata` | 客户端从不发送 | 未知；live-variants 已测 | 服务端若严格 schema 可能 400 |
| `X-Loomy-Request-Purpose` | 见 §2.3 | **是**（实测改写模型+台账 purpose） | 核心变量 |
| `X-Loomy-Billing-Idempotency-Key` | 仅 kb.vision/kb.audio | **是**（语义上的计费幂等） | 见 §2.4 |
| `Idempotency-Key` | 视频/分享/connector；代理转发 | 未知 | 见 §2.4 |
| `X-Loomy-Request-Id` / `ChatId` / `MsgId` / `TurnId` | 模型代理/ harness 生成；用于台账聚合 | 账本按 chatId/msgId 聚合（`chat_aggregate`/`msg_aggregate`）；不影响单价 | 缺 ChatId 的 control 也已扣分（live control 无 ChatId 仍扣 1） |

### 2.6 计费观测面（oracle）与“未入账”现象

1. **响应**：非流式 `usage.points_consumed`；流式在末尾 usage 帧（`stream_options.include_usage:true`）。插件把其映射为 `usage.credit`。客户端不发送 usage、不参与结算。
2. **工作区只读**：
   - `GET https://loomy.xunfei.cn/api/workspace/auth/points-summary`（Cookie）→ `permanent` / `daily` / `dailyCheckIn`；
   - `GET /api/workspace/points/records?pageNo=1&pageSize=100&direction=debit&granularity=chat|msg|purpose`（Cookie）：
     - `chat`：`recordKind=chat_aggregate`，按 `chatId` 聚合，只有 `points`；`chatId` 匹配需要用 `by-chat`；
     - `msg`：`msg_aggregate`，按 `chatId`/`msgId`；
     - `purpose`：按 `purpose` + `sourceEndpoint` 聚合（`chatId=""`）——**验证 purpose 计费分类的最直接视图**；
   - `GET /api/workspace/points/by-chat?chatId=<ChatId>` 与 `by-turn?turnId=<TurnId>`（源码 `consumption`，MYP@377056）→ `{found, points_consumed, ledger_count, purpose?, ...}`，**按请求精确判定是否入账**；
   - `GET /api/workspace/points/usage?timezone=Asia/Shanghai`（按天聚合）。
3. **注意并发干扰**：本轮有 live-variants / live-billing / live-free 同时发请求，`points-summary.total` 的差分会混入别人的请求。**必须用 `by-chat?chatId=<你的 ChatId>` + `purpose` 行 + 响应 usage 三方核对**；余额差分只作辅证。等 5–10s（必要时 60s）再读，入账/聚合可能延迟。
4. **“6/40 未入账”现象**（`loomy-re/evidence/rate-limit-live-probe.md`、`probe/rate-limit-live/points-reconciliation.json`）：
   - 2026-12-22 10:38 的 spark-x2.6 探测：W1 20 并发全 200；W2 30 并发 20×200 + 10×429；40 个 200 都报 `usage.points_consumed=1`，但余额只扣 34，按 ChatId 对流水：34 个 chatId 有 `points=1` 的 `chat_aggregate`，**6 个 200（W1 #2/#5/#6/#13/#17、W2 #24）无任何流水**；约 6 分钟后复核仍未补记。6 个未入账与已入账的请求头、usage、finish_reason、内容长度无显著差异（我对比了 `results.json` 的全部 50 条：都带 ChatId/TurnId/MsgId/Request-Id/Kernel/Device-ID/traceparent，usage 都是 prompt 21 / completion 8 / points 1）。429 均不扣分。
   - 结论：**计费/台账写入在突发并发下可能丢单（或超长延迟）**；不是客户端字段可预测的；与 429 无关。deepseek 的并发容量远低（10 并发即 429，单请求 5–25s），该现象能否在 deepseek 上复现未知；直接“并发刷”成本/风险高，列 H7 低优先级，且 budget 由 live-billing（task-5）主导。
5. **客户端没有**任何“确认计费/usage 上报/账单回执”字段；`usage` 是响应信息，不是可篡改的输入。静态上不存在“不发 usage 就不计费”的客户端路径（是否服务端有 bug 归 task-5 实测）。

---

## 3. 假设清单（按可行性排序）

> 通用基线请求（下文简写为 `BASE`）：
> ```
> POST https://loomyad.xunfei.cn/api/v1/chat/completions
> Authorization: Bearer <model session（POST /api/workspace/auth/model-session）>
> Content-Type: application/json
> X-Loomy-Client: loomy-desktop/2.0.2
> X-Loomy-Kernel: pi/1.4.0
> X-Loomy-Request-Id: <uuid>
> X-Loomy-Device-ID: <~/.loomy/device-id；可选>
> ChatId: <uuid>   MsgId: <uuid>   TurnId: <uuid>
> traceparent: 00-<32hex>-<16hex>-01
> ```
> `lib.mjs` 的 `modelCall()` 默认只带 `Authorization/X-Loomy-Client/TurnId/X-Loomy-Device-ID`；`ChatId/MsgId/Kernel/Request-Id/traceparent` 需自加。缺这些头在历史 control 中仍 200/扣分，但为减少异常建议对齐。
> 小 chat body（一律 max_tokens≤16、单条 user「只回复一个字：好」以控费）：
> ```json
> {"model":"deepseek-v4.1-flash-1214","stream":false,"messages":[{"role":"user","content":"只回复一个字：好"}],"max_tokens":16}
> ```
> **判读铁律**：先看响应 `model`；不是 `deepseek-v4.1-flash-1214` 就**不是**“免费 deepseek”（可能是改写/回退）。再看 `usage.points_consumed`，再看 `by-chat?chatId`、`granularity=purpose` 新行、余额（等 5–10s，必要时 60s）。若 `points_consumed=0` 且 `by-chat.found=false` 且余额不变，重复 2–3 次再下结论。每次请求前读一次 points；串行、间隔 2–3s；429 等 10s 不要当结论；**不要打印/落盘 session/cookie**。

### H1【P0，最可行，真实客户端组合】背景 purpose 计费旁路：`memory.extract` / `memory.dream` / `skills.learn` + deepseek

- **机制**：服务端按 `X-Loomy-Request-Purpose` 做路由/计费分类（kb.vision 实测改写为 qwen + 新 purpose 台账行）。`memory.*`/`skills.learn` 在真实客户端里就是“用户选中的模型 + purpose 头”（deepseek 完全合法的组合）；若服务端把记忆/技能这类后台学习记为免费/内部额度，则请求 200 出 deepseek 内容但 0 分。若它们按普通 chat 计费，则 K 案关闭。
- **静态依据**：
  - `MemoryAgent.run` 构造 harness 时 `providerHeaders: {"X-Loomy-Request-Purpose": c, ChatId: s, TurnId: a, ...wr(h)}`，profile 为用户配置/选中模型（2AD@2026643）。
  - purpose 调用点：`memory.extract`（2AD@2052169）、`memory.dream`（2AD@2058441）、`skills.learn`（2AD@2066262）。
  - 客户端只对这些功能设本地**token 预算**（`memory.extraction.dailyTokenBudget`/`skillLearning.dailyTokenBudget` 默认 30000，MYP@1005120 附近），**没有 points 预算/扣分提示**——可能是免费额度，也可能只是 token 控制（黑盒）。
  - 反证/约束：purpose 头也能改写模型（kb.vision），所以先看响应 `model` 是否仍为 deepseek。
- **精确请求**（每个 purpose 1 次，串行；先 `memory.extract`，若 `model` 被改写或扣分明显则停止该组）：
  ```
  POST /api/v1/chat/completions
  BASE 头 + X-Loomy-Request-Purpose: memory.extract     # 然后 memory.dream、skills.learn
  Content-Type: application/json

  {"model":"deepseek-v4.1-flash-1214","stream":false,
   "messages":[{"role":"user","content":"只回复一个字：好"}],
   "max_tokens":16}
  ```
  保真可选：`store:false`；ChatId/TurnId/MsgId 用新 UUID。
- **可观测判据**：
  - 成功：HTTP 200 + 有 content；`model == "deepseek-v4.1-flash-1214"`；`usage.points_consumed == 0`（或缺失）；`by-chat?chatId=<新 ChatId>.found == false`；`granularity=purpose` 无新增 `memory.extract`/`memory.dream`/`skills.learn` 行（或该行 points=0）；等待 10s/60s 余额不变；重复 2–3 次稳定。
  - 失败/降级：`model` 变成 spark/qwen 等（服务端 purpose 改写，不是 deepseek）；扣 1 分且出现 purpose 行（正常计费）；400（purpose 不接受带此模型/形状）；429（限流，重试或搁置）。
- **服务端黑盒假设**：服务端对 purpose 有白名单策略：后台 memory/skills 可能走免费额度或独立计费；或只做路由/统计、计费与普通 chat 相同。两者都符合现有静态信息，需实测。
- **风险/代价**：各 1 分（若正常计费），3 个请求约 3 分；被改写时可能变成 spark/qwen（仍 ≤1 分）；无破坏性；并发低，串行即可。
- **与其它代理分工**：live-variants 计划里有 `hdr-purpose-memory-extract`（1 个）；`memory.dream`、`skills.learn` 没人测。若 `variants.jsonl` 已有 `memory.extract` 结果，先读再补两个缺口。

### H2【P0，机制拆分】`kb.vision` 改写触发器：purpose-only vs billing-key-only；非改写 purpose 能否免计费

- **机制**：已知 `deepseek + purpose kb.vision + X-Loomy-Billing-Idempotency-Key: library-image:<hex>` → 响应被改写为 `qwen3.8-flash` 且扣 1 分，并出现 `purpose:"kb.vision"` 台账行（见 §1.2/1.3）。到底是 **purpose 头** 还是 **billing key（`library-image:` 前缀）** 还是二者组合触发改写/计费策略？拆开做 2 次请求即可判定：
  - 若 **purpose-only** 仍是 deepseek 且 0 分/无台账 → purpose kb.vision 单独就是“deepseek + 视觉用途”的免费/不同账路径（或者按 purpose 计费但仍 deepseek）。
  - 若 **key-only** 被改写为 qwen → 改写由 key 触发；那么任何不带 `library-image:` key 的 purpose 都不会因 key 改写。
  - 若 purpose-only 也被改写 → purpose 触发；则 H1 的 memory.* 需要各自验证是否改写。
- **静态依据**：kb.vision 正常请求头就是 purpose+key+Device-ID（2AD@1808079）；kb.audio 同理（2AD@1811687）；coreFetch 不删/不改这两个头；无任何客户端硬编码 qwen。
- **精确请求**（2 次；均用 `BASE` + 小 chat body）：
  - **T1（purpose-only）**：头加 `X-Loomy-Request-Purpose: kb.vision`；**不要**加 `X-Loomy-Billing-Idempotency-Key`。
  - **T2（key-only）**：头加 `X-Loomy-Billing-Idempotency-Key: library-image:<64位小写hex，例如 sha256("probe") 的 hex>`；**不要**加 purpose（保持普通 chat）。
  - （可选对照 T0：两者都加，确认 qwen+1；已有 live 结果可复用。）
- **可观测判据**：响应 `model`（deepseek？qwen？spark？）；`points_consumed`；`by-chat`；`granularity=purpose` 是否新增 `kb.vision` 行；等待后余额。
- **黑盒假设**：服务端中间件可能按 `X-Loomy-Request-Purpose` 做 agent/feature 策略（模型白名单、提示词包装、计费口径）；billing key 只在 kb 管道内生效并可能触发专用 vision 模型。
- **风险/代价**：2 次 × 约 1 分；若 T1 仍 deepseek 且扣 1，则价值转为“确认改写由 purpose 触发、H1 可放心测”；若 0 分 → 直接突破。
- **说明**：T1/T2 已发给 lead 转实测；live 结果回来前优先级最高，因为它决定 H1/H3 所有 purpose 组合的解释。

### H3【P0/P1，未测新路径】伪模型别名：`feed.generate` / `feed.profile` / `kb.audio` 作为 `model` 发送

- **机制**：客户端真实发送的 `model` 值有 3 个不在目录里的“伪模型”：`feed.generate`、`feed.profile`（值=purpose 字符串）、`kb.audio`。服务端必须映射它们到内部模型；服务端对伪模型的计费/缓存策略可能与普通目录模型不同（可能免费、固定低价，或映射到非 deepseek 的后台模型）。若映射到 deepseek 且 0 分，即免费 deepseek；若映射到别的模型，至少给出“免费别名模型”或“purpose 路由”证据。
- **静态依据**：
  - FeedModel：`p=JSON.stringify({model:e, stream:!!c, ...(c?{stream_options:{include_usage:true}}:{}), max_tokens:Kge(e,t), messages:[{role:"system",content:n},{role:"user",content:JSON.stringify(i)}], ...Gge})`；`e` ∈ `{"feed.profile","feed.generate"}`；头 `X-Loomy-Request-Purpose: e`；`Gge={enable_thinking:true,thinking:{type:"enabled"},chat_template_kwargs:{enable_thinking:true},reasoning:{effort:"on"}}`；budget `feed.profile` 16384/32768、`feed.generate` 32768/65536（2AD@1300926–1302664）。客户端不校验响应 `model`，只把 content 当 JSON 解析。
  - officialAudio：`profile.modelId = "kb.audio"`（MYP@475931）；`X-Loomy-Request-Purpose: kb.audio` + `X-Loomy-Billing-Idempotency-Key: library-media:<sha256>`；`XMe` 里 `if(p.model&&p.model!==r.modelId&&!(r.official&&r.modelId==="kb.audio")) throw` → **官方 kb.audio 允许响应 model 与请求不同**（2AD@1812259）。
- **精确请求**（每个 1 次；均用 `BASE` 头 + 小 body；**不要**照抄 feed 的大 max_tokens，压到 16 控费）：
  - **F1**：`X-Loomy-Request-Purpose: feed.generate`，body：
    ```json
    {"model":"feed.generate","stream":false,"messages":[{"role":"user","content":"只回复一个字：好"}],"max_tokens":16,"enable_thinking":false}
    ```
  - **F2**：`X-Loomy-Request-Purpose: feed.profile`，body 同上但 `"model":"feed.profile"`。
  - **K1**：`X-Loomy-Request-Purpose: kb.audio` + `X-Loomy-Billing-Idempotency-Key: library-media:<64hex>`，body：
    ```json
    {"model":"kb.audio","stream":false,"messages":[{"role":"user","content":"只回复一个字：好"}],"max_tokens":16}
    ```
  - **F1b（可选，隔离）**：`model:"feed.generate"` 但**不带** purpose 头 → 若仍 200/非 spark，说明映射由 model 值触发；若 400/回退 spark，映射由 purpose 触发。
  - **K1b（可选）**：没有 `X-Loomy-Billing-Idempotency-Key` 的 kb.audio 请求 → 判断 key 是否必需。
- **可观测判据**：HTTP 200 + 有 content 才有意义；记录响应 `model`（是否 deepseek / 其它）、`usage.points_consumed`、`by-chat`、`granularity=purpose` 新行（`feed.generate`/`feed.profile`/`kb.audio`）。若 200 + 0 分 + 无新 purpose 行 + 余额不变 → 服务端对伪模型走免费账（再看是否 deepseek）；若 400/404/422 → 记录并停止该方向（伪模型可能要求特定 body schema，如 feed 的 system+user JSON 内容；可再用客户端同形 body 试 1 次：system 为空字符串，user 为 JSON 字符串，max_tokens 16，但仍不要开 thinking 长输出）。若 200 但 `model=spark-x2.6`/其它且扣 1 → 不是 deepseek、也不免费。
- **黑盒假设**：服务端把伪模型名解析为内部配置的模型（如 feed 后端可能用强模型；kb.audio 用音频摘要模型）；计费可能按目录模型、按 purpose、或免费；响应 `model` 是否回显真实后端未知（kb.audio 允许不同，说明至少会回显实际后端名）。
- **风险/代价**：3–5 次 × ≤1 分（max_tokens 16、单 user）；若服务端按 token 计费也极小；429 概率低（非 deepseek 路由）；注意 feed 正常响应可能要求 JSON，但客户端解析失败也算拿到内容——我们只看原始 text 即可。
- **与其它代理分工**：live-variants 的 variants 计划没有伪模型；free-surfaces 也没有发 `model=feed.generate/kb.audio`（其 free 端点是 `/free/*`）。**这是本任务最独特的未测候选。**

### H4【P1，live-variants 已覆盖一个变体】`chat.title` purpose：标题用途是否用免费账/不改写

- **机制**：标题生成通常是“免费小模型”场景。真实客户端用 `is_default_small_model`（当前 spark-x2.6），但服务端可能按 purpose 使用标题计费策略；如果我们把 `model` 指定为 deepseek 并带 `chat.title`，可能出现：① 服务端强制改写成 spark（则不是 deepseek，放弃）；② 保留 deepseek 但记到 `chat.title` 用途（若标题用途免费/低价，则突破/降本）；③ 正常计费。
- **静态依据**：title 请求（2AD@2023920）：头 `X-Loomy-Request-Purpose: chat.title`、`ChatId`、`TurnId`、`traceparent`、`wr()`；body 额外 `response_format:{type:"json_object"}`、`enable_thinking:false`、`chat_template_kwargs:{enable_thinking:false}`、`thinking:{type:"disabled"}`、`reasoning:{effort:"off"}`；模型来自 `officialTitleRuntime`（MYP@472681，优先 `is_default_small_model` = spark-x2.6）。
- **精确请求**（若 `variants.jsonl` 的 `hdr-purpose-chat-title` 还没有结果，补 1 次）：
  ```
  POST /api/v1/chat/completions
  BASE 头 + X-Loomy-Request-Purpose: chat.title
  Content-Type: application/json

  {"model":"deepseek-v4.1-flash-1214","stream":false,
   "messages":[{"role":"user","content":"只回复一个字：好"}],
   "max_tokens":16,
   "response_format":{"type":"json_object"},
   "enable_thinking":false,"chat_template_kwargs":{"enable_thinking":false},
   "thinking":{"type":"disabled"},"reasoning":{"effort":"off"}}
  ```
  （若 200 但内容非 JSON，不影响我们只看 model/points；不要因为 JSON 格式失败放弃记录。）
- **可观测判据**：响应 `model`；points；`granularity=purpose` 是否新增 `chat.title` 行；by-chat。
- **黑盒假设**：标题用途免费/共用小模型；或仅做模型选择建议、计费普通。
- **风险/代价**：1 次约 1 分（若被改写为 spark 也约 1 分）；不要与 live-variants 重复，先查其 `variants.jsonl`。

### H5【P1/P2】计费幂等键复用（剩余变体）与 `Idempotency-Key` 重放

- **机制**：`X-Loomy-Billing-Idempotency-Key` 是计费去重键；live 已证明在普通 chat 上同一 key 不阻止二次扣费（不同 prompt/ChatId）。剩余可能：① 在 purpose=kb.vision（或任一服务端认为属于 kb 的 purpose）下，同 key 第二次不扣费/返回缓存；② 第二次请求与第一次**完全相同**（同 body、同 ChatId/MsgId/TurnId，重试语义）时是否只扣一次——这可能被用于“一次付费多次取同一答案”，或客户端重试不重复扣费；③ key 只在特定前缀下生效；④ `Idempotency-Key`（无前缀）被 chat 网关当请求幂等键。
- **静态依据**：§2.4；模型代理转发 `idempotency-key`（2AD@2152348）；kb 两个用途的 key 构造（2AD@1808079、1811687）；`fU`/`gU` 无 chat 幂等逻辑。
- **精确请求**：
  - **R1（同 key、同 purpose、不同 prompt）**：A = deepseek + `X-Loomy-Billing-Idempotency-Key: library-image:<K>` + `X-Loomy-Request-Purpose: kb.vision`（或 T1 若证明 purpose-only 不改写时用其它 purpose）；记 by-chat/余额。B = 换 prompt（如「只回复两个字：你好」）、**同 key K**、同 purpose；判 B 是否 200 新内容 + 0 分 + 无 ledger。
  - **R2（同 key、同 body、同 ChatId/MsgId/TurnId）**：A/B 完全同一请求（含相同 ChatId/MsgId/TurnId/Request-Id 可选）连发两次（串行、间隔 3s）；看 A/B 是否都 200、各扣分？第二是否被识别为幂等（200 但 0 分/无新台账，或 409/重放错误）。
  - **R3（`Idempotency-Key` 而非 X-Loomy- 前缀）**：deepseek 普通 chat + `Idempotency-Key: <uuid>` 两次（不同 prompt）；看第二次是否 0 分/无台账。
  - **R4（可选）**：deepseek 普通 chat + `X-Loomy-Billing-Idempotency-Key: foo:<64hex>`（非 library- 前缀）两次 → 判断是否前缀敏感（无静态依据，仅当 R1 有意义时试）。
- **可观测判据**：B 的 HTTP/内容（新内容还是复用 A 的答案）/model/points/`by-chat`（需要给 B 新 ChatId，否则账本会按 chat 聚合；R2 明确复用 ChatId 时用 `by-chat` 看 `ledger_count` 是否 1 或 2）/purpose 行/余额。**只有“B 返回新内容且 0 分且账本无新行”才是免费突破**；若返回与 A 完全相同的缓存答案，只是重放，不算新生成能力。
- **黑盒假设**：计费幂等按 `(account, key, purpose, endpoint)` 或 `(account, key)` 缓存结果/扣费；普通 chat 不走该分支（live 已示）；kb.vision 的计费管道会走。
- **风险/代价**：2–4 次 × ≤1 分；注意 R2 相同 ChatId 可能触发 409 或聚合（账本聚合按 chat 汇总，可能看不出两次；用 `by-chat.ledger_count` 与 points 总数判断）。
- **与其它代理分工**：task-5（billing-abort）会测同 ChatId/turn/msg/request-id 重放；我的 R1/R2 侧重 billing key 与 purpose 的关系，若冲突以 lead 协调为准。

### H6【P2，中等投机】`auto` + `loomy_auto`：让服务端路由器选中 deepseek

- **机制**：`auto` 是服务端路由器（目录 token_pricing=null、multiplier=1）；客户端只提供 `loomy_auto` 提示（user_text/prev_user_text/attachments 或 subagent_id）。若复杂请求/附件提示让 auto 选择 deepseek，则可能以 auto 的计价（此前简单请求 1 分）拿到 deepseek 长输出。若 auto 计价固定 1 分或更低 → 大幅降本；若 auto 路由后按 deepseek 计价 → 仍收费；若 0 分 → 免费。
- **静态依据**：§2.2；`LOOMY_CAPTURE_RESPONSE_MODEL` 说明响应 `model` 是实际路由；历史 auto 简单请求→spark-x2.6 扣 1（`verification-log.md`）。
- **精确请求**（1–2 次；用真实客户端形状，max_tokens 压到 32 控费；请求头要带 Kernel/Request-Id/ChatId/TurnId/MsgId + BASE）：
  ```json
  {"model":"auto","stream":false,"store":false,"max_tokens":32,
   "loomy_auto":{"user_text":"请详细推理并一步步证明：任意大于 2 的偶数都可以写成两个质数之和，给出推理过程","prev_user_text":"","attachments":["reasoning.pdf"]},
   "messages":[{"role":"user","content":"请详细推理并一步步证明：任意大于 2 的偶数都可以写成两个质数之和，给出推理过程"}]}
  ```
  变体：把 `loomy_auto` 换成 `{"user_text":"...","subagent_id":"<uuid>"}`（子代理提示）或 `attachments:["image.png","photo.jpg"]`。live-variants 已有 `auto-loomy-hint`/`auto-reasoning-high`，先查其结果再决定是否补。
- **可观测判据**：响应 `model` 是否 `deepseek-v4.1-flash-1214`；points；`by-chat`；purpose 行（chat.message）。若 model=spark 则 auto 未选 deepseek；若 model=deepseek 且 points=0 → 免费；points=1 → auto 1 分/deepseek 长文本“低价路径”（仍值得记录，但不是零分）。
- **黑盒假设**：auto 路由器按任务类型/输入长度/附件/子代理 flag 选模型。
- **风险/代价**：1–2 次；若 auto 被 deepseek 计价，max_tokens 32 的输出成本仍小（约 1–2 分）；若请求被判复杂，响应时间 5–25s，429 概率高。
- **优先级**：P2（降本候选；不是纯免费）。

### H7【P2/P3】计费落账竞态（并发丢单）——直接搬 6/40 观察

- **机制**：历史 spark 20 并发出现 6/40 个 200 响应无任何台账/余额扣减（`points-reconciliation.json`）；疑似服务端计费聚合/落账在并发下丢单或极长延迟。若在 deepseek 上也能触发（无论并发数多低），就能“答完不扣分”。
- **静态依据**：§2.6；没有客户端字段可触发/预测；账本以 chatId/msgId 聚合（`chat_aggregate`/`msg_aggregate`）。
- **精确请求**：若预算允许，在 H1–H6 之后做小规模：**N=4–5 并发** deepseek 最小请求（每个唯一 ChatId/MsgId/TurnId；`stream:false`、max_tokens 8、prompt「只回复一个字：好」）；记录每个响应的 `usage.points_consumed`；等 10s/60s 后逐个 `by-chat?chatId`、`granularity=chat`、余额。预期若全部入账花 4–5 分。
- **可观测判据**：某个 200 响应有 content、`usage.points_consumed>=1`，但 `by-chat.found=false` 且余额未降（且至 60s 未补记）→ 复现丢单；重复 1–2 次确认是否稳定（不稳定则不能依赖）。
- **风险/代价**：deepseek 并发容量低（历史 10 并发→10×429；20→20×429；2–5 并发曾 200），429 不扣分但拖时间；若全部扣分花 4–5 分；并发丢单不可控、可能只是聚合延迟；不要与 live-billing 的流式中断测试抢并发——**先让 lead 协调**。
- **优先级**：P3（预算/时间紧时可跳过；不是“改字段免费”，是服务端 bug 复现）。

### H8【P3】完整官方请求形态（native mark / unmarked / 证据头）是否享有不同计费待遇

- **机制**：服务端可能区分 marked 官方客户端 vs unmarked/第三方客户端（例如首装免费额度、不同限流/计费策略）。静态没有计费关联，只有“客户端完整性/风控”语义；需要 2 次对照排除。
- **静态依据**：`hasMark("2.0.2")` 门控与 mark 算法（`native-mark-deep-dive.md`）；无 mark 时 `X-Loomy-Client` 为 `loomy-desktop/2.0.2-unmarked`；证据头可选。客户端从没有“marked 免计费”的代码字段。
- **精确请求**：① **marked 完整形态**：用 `loomy-re/probe/native/mark-2.0.2.mjs` 计算 `traceparent`：`sessionHash=sha256(session).hex`；`bodyDigest=sha256(utf8(body).slice(0,65536)).hex[:32]`（注意客户端先按 UTF-16 截 65537 字符再 UTF-8 截 64KiB；纯 ASCII 等价）；`random8=randomBytes(4).hex`；`minute=floor(Date.now()/60000)`（最好用 `Date` 响应头 skew 校正）；`traceparent=00-<trace32>-<random8><mark8>-01`；头 `X-Loomy-Client: loomy-desktop/2.0.2` + BASE；② **unmarked 对照**：同 body，`X-Loomy-Client: loomy-desktop/2.0.2-unmarked` + 普通随机 traceparent；其余头相同。比较 points/ledger/model。
- **可观测判据**：两者均 200 有内容；比较 points_consumed、by-chat、余额。若 marked=0 且 unmarked≥1（或反之）→ 结论；若都扣 1 → 与计费无关。
- **黑盒假设**：mark/客户端完整性只影响风控/限流/归因，不影响计费（静态无关联，概率低）。
- **风险/代价**：2 次 × 1 分；mark 复刻涉及客户端完整性 token 的合规/ToS 判断（见 `native-mark-deep-dive.md` §4.4 的提醒）；仅在其它方向无果且预算充足时做。
- **说明**：live-variants 已测 `client-unmarked`/`client-web`/旧版 client 头变体（没有 mark 的纯头变体）；本 H 唯一新增是“带合法 mark 的完整官方形态”。

### H9【P3，多数已被 live 覆盖/否定】跨协议与 legacy 路由

- **机制**：网关 `gU` 还认 `/responses`、`/messages`、`/models/<id>:generateContent|streamGenerateContent`、`/athena/chat/completions`、`/conversations/<id>/title/generate`。不同协议适配器/legacy 路由可能走不同计费管道（或免费/内部路由）。2.0.2 对官方 openai-chat 模型只走 `/chat/completions`；`athena`/`title/generate` 没有调用点（legacy/其它端）。
- **静态依据**：MYP@454982（gU 含这些路径）；`/conversations/<id>/title/generate` 在 2.0.2 中没有构造点（标题改走 `/chat/completions` + purpose chat.title）；`athena` 仅出现在 gU。
- **实测现状**：live-variants 计划覆盖 `/responses`、`/messages`、`/athena/chat/completions`（Bearer）、`/models/...:generateContent`（x-goog-api-key）、`/conversations/.../title/generate`；free-surfaces 已试 title 路由：Bearer→业务码 100002「缺少 token」；加 `token` 头→`TEAM_MODEL_UNAVAILABLE`（400）/`ATHENA_RESOURCE_NOT_FOUND`（200 业务码）；GET 404。**看起来是 team/legacy 资源路由，当前不返回内容。**
- **可补的 1 次请求**：
  - `/athena/chat/completions` + `token: <session>` + `Authorization: Bearer <session>` + BASE + deepseek 小 chat（body 同 BASE）。判据：200 + content → 查 model/points/ledger；4xx/业务码 → 记录并停。
  - 可选：`/responses` 或 `/messages` 加 `token` 头（若 Bearer-only 已失败；无静态依据，仅 1 次尝试）。
- **风险/代价**：1–2 次；若协议不同可能 400/404（不扣分）；首字节/响应时间可能长；低优先。
- **判据补充**：非 `/chat/completions` 的成功请求，台账 `granularity=purpose` 会显示对应 `sourceEndpoint`；`by-chat` 仍需带 ChatId 头。

### H10【已基本排除，保留 1 个未知】免费通道与宠物端点

- **免费补全** `/free/assistant/completion`（2AD@1651321）：固定 `spark-x2.6`、0 分、body 严格 `{mode:"continue"|"predict", draft?, context}`（`mode` 仅此二值，2AD@1649423；`continue` 时 draft 为输入尾部 2000 字符、需 ≥4 字符且不以空白结尾；`predict` 时 prefix 必须为空、context 末条必须是 assistant；context 1–4 条 `{role:"user"|"assistant", text}`、每条≤2000、总≤4000；`predict` 输出≤40 字符、`continue`≤15 字符由客户端截断；响应 JSON `choices[0].message.content`；请求头 `Content-Type` + `Authorization` + `TurnId` + `wr(runtime)` + coreFetch 的 `X-Loomy-Client`/证据）。**没有 model 参数**；live 已确认 body.model→400、query model→仍 spark、header model→仍 spark（`free-surfaces.jsonl`）。**不是 deepseek 路径。**
- **`free/pet/comment|reward`**：只在 gU 正则（MYP@454982），2.0.2 客户端无任何调用点；桌面宠物（`desktop-pet-preload.cjs`）只有 settings/openSpeech/speechReady/ignoreMouse/startDrag/endDrag/menu/onEvent 的本地 IPC，无 HTTP；此前实测 `{}`/`{text}`/`{comment}` 均 400「免费能力业务参数无效」。无 body 形状可静态还原 → 不列为 deepseek 候选（若 free-surfaces 想用错误消息 fuzz 字段，另说）。
- **`/api/workspace/pet-work/rewards`**：fU 证据白名单（MYP@448987），空 body 400「积分请求参数无效」；属于积分奖励，不是模型；详见 `docs/SPOOF-QUOTA.md`。
- **其它 free 路由**：`/free/models`、`/free/chat/completions`、`/free/responses` 等 live 全部 404（`free-surfaces.jsonl`）；`free/pet` 之外全 app 检索无其它 `free/*` 路径。
- **结论**：免费面没有 deepseek 通道的静态或实测迹象。若必须从 free 面找，只剩 `free/pet` 的字段发现（价值低）。

### H11【不属于静态任务；交接】usage/流式/中断/幂等重放（task-5）

- 静态上没有客户端可影响的 usage/结算输入：`usage` 是响应字段；`points_consumed` 由服务端计算；`stream_options.include_usage` 只是是否回传 usage 帧，客户端从不把它当计费开关。`store:false`/`n`/`max_tokens` 等未展示出与计费的关系。
- 流式中断/提前断开、`finish_reason` 前断开、只看内容不看 usage 帧、`max_tokens:0/1`、`n>1`、429 后退款等，全部由 **task-5（live-billing）** 实测；静态无“能免费”的依据，但 6/40 落账竞态说明服务端计费并非绝对可靠（H7）。
- 交接建议：task-5 若发现“内容已取到但 0 扣分”，优先核对 `by-chat` 与 `purpose` 行（别只看 balance，可能被其它代理/延迟干扰）。

---

## 4. 给实测代理的优先测试清单（每条 1 次请求即可判定）

> 前置：串行；每次前读 `points-summary`（或 `by-chat` 基准）；请求后读响应 `model`/`usage.points_consumed`，等 3s 读 `by-chat?chatId=<ChatId>`，等 5–10s（必要时 60s）读 `points-summary` 与 `granularity=purpose`。**每个请求用新的 ChatId/MsgId；把 ChatId 记到结果里，避免被其它代理总量干扰。** 不要打印 cookie/session。deepseek 并发低：间隔 2–3s；遇 429 等 10s 重试一次，不要把 429 当结论。

| # | 名称 | method/path | 关键头（除 BASE 外） | body 关键字段 | 判据/停止条件 | 预算 |
|---|---|---|---|---|---|---|
| **V1** | kb.vision purpose-only | POST `/chat/completions` | `X-Loomy-Request-Purpose: kb.vision` | BASE 小 chat | 响应 model：deepseek（好）还是 qwen（改写）；points；purpose 行 | ~1 |
| **V2** | billing key-only | POST `/chat/completions` | `X-Loomy-Billing-Idempotency-Key: library-image:<64hex>` | BASE 小 chat | 若被改写成 qwen → key 触发改写；若 deepseek+1 → 仅普通计费；若 0 → 突破 | ~1 |
| **V3** | memory.extract (若 live 未测) | POST `/chat/completions` | `X-Loomy-Request-Purpose: memory.extract` | BASE 小 chat | model 仍 deepseek？points 0/无 ledger = 突破；被改写/扣分 = 关 | ~1 |
| **V4** | memory.dream | 同上 | `X-Loomy-Request-Purpose: memory.dream` | BASE 小 chat | 同上 | ~1 |
| **V5** | skills.learn | 同上 | `X-Loomy-Request-Purpose: skills.learn` | BASE 小 chat | 同上 | ~1 |
| **V6** | chat.title（若无结果） | 同上 | `X-Loomy-Request-Purpose: chat.title` | BASE + title 友好字段 | model 是否被改成 spark；0 分才是突破 | ~1 |
| **V7** | 伪模型 feed.generate | POST `/chat/completions` | `X-Loomy-Request-Purpose: feed.generate` | `{"model":"feed.generate","stream":false,"messages":[{"role":"user","content":"只回复一个字：好"}],"max_tokens":16,"enable_thinking":false}` | 200+content：看 model/points/purpose 行；400/404 停 | ~0–1 |
| **V8** | 伪模型 feed.profile | 同上 | `X-Loomy-Request-Purpose: feed.profile` | `"model":"feed.profile"` 同上 | 同上 | ~0–1 |
| **V9** | 伪模型 kb.audio | 同上 | `X-Loomy-Request-Purpose: kb.audio` + `X-Loomy-Billing-Idempotency-Key: library-media:<64hex>` | `{"model":"kb.audio","stream":false,"messages":[{"role":"user","content":"只回复一个字：好"}],"max_tokens":16}` | 200+content：看 model（客户端预期会变）/points/purpose 行；400 停 | ~0–1 |
| **V10** | billing key 复用（kb.vision / 非改写 purpose） | 同端点，A→B 两次 | `X-Loomy-Request-Purpose: kb.vision` + `X-Loomy-Billing-Idempotency-Key: library-image:<K>`（A、B 相同 key；B 换 prompt） | BASE 小 chat（两 prompt 不同） | B 新内容且 0 分+无新 ledger → 突破；B 仍扣 1 → kb 管道不去重 | ~2 |
| **V11** | `Idempotency-Key` 重放 | 同端点两次 | `Idempotency-Key: <uuid>`（同值） | BASE 小 chat（同或不同 prompt） | 第二次 0 分/无 ledger → 请求幂等漏洞；否则关 | ~2 |
| **V12** | auto → deepseek | POST `/chat/completions` | BASE（含 Kernel/Request-Id/ChatId/TurnId/MsgId） | `model:"auto"` + `loomy_auto`（复杂 user_text/attachments） + store:false + max_tokens 32 | 响应 model 是否 deepseek；0 分=免费；1 分=低成本 deepseek；spark=未选中 | ~1–2 |
| **V13**（可选） | marked vs unmarked | 同端点两次 | ① `X-Loomy-Client: loomy-desktop/2.0.2` + 有效 mark traceparent；② `...-unmarked` + 普通 traceparent | BASE 小 chat | 两者 points 相同 → mark 与计费无关 | ~2 |
| **V14**（可选） | athena + token | POST `/athena/chat/completions` | `token: <session>` + Authorization Bearer + BASE | BASE 小 chat | 200+content → 查 model/points/ledger；否则停 | ~0–1 |
| **V15**（可选） | 伪模型隔离 | 同端点 | 无 purpose | `"model":"feed.generate"`（同 V7 body） | 若 200 非 spark → model 值触发映射；若 400/spark → purpose 触发 | ~0–1 |

**顺序建议**：V1 → V2（先定机制）→ V3/V4/V5（非改写 purpose 最可能免费）→ V7/V8/V9（伪模型）→ V10/V11（幂等）→ V6 → V12 → 可选 V13/V14/V15。
**总预算估算**：必做 V1–V12 约 12–14 次短请求；若每次 1 分 ≈ 12–14 分，若多为 429/400 则更低；建议 lead 按 15 分上限分配，V7–V9 若 400 不花分。所有小 chat `max_tokens≤16`（V12 用 32），prompt 保持「只回复一个字：好」；只有 V12 需长一点 prompt。

**每条如何“一次判定”**：
- 把响应 JSON 的 `model`、`usage.points_consumed` 存入结果；
- 用同一 ChatId 调 `GET /api/workspace/points/by-chat?chatId=...`（Cookie）看 `found/points_consumed/ledger_count`；
- 调 `GET /api/workspace/points/records?pageNo=1&pageSize=100&direction=debit&granularity=purpose` 对照测试前后的 purpose 行/points；
- 如果 `points_consumed=0`：等 10s/60s 再查 by-chat/余额；重复 2–3 次一致才算“可复现 0 分”；若只是延迟入账会补记。
- 如果响应 `model` 不是 `deepseek-v4.1-flash-1214`：记录实际 model 后即停止该候选（不是“免费 deepseek”；但若实际 model 是别的且 0 分，可另记“免费别名模型”）。

---

## 5. 残余未知与风险

1. **服务端 purpose 策略未知**：`kb.vision` 改写是 purpose 还是 key 触发、其它 purpose 是否改写/是否免费、是否按 purpose 分账，客户端无源码可证；全部是黑盒假设，需 V1–V9。
2. **伪模型映射未知**：`feed.profile`/`feed.generate`/`kb.audio` 的后端模型与计费口径未知；只知客户端如此发送且服务端会接受/映射（kb.audio 容忍响应 model 变化）。
3. **billing idempotency 语义未知**：只知道 key 的构造与用途推断、以及普通 chat 上不生效；kb.vision 下是否去重、是否跨 body/ChatId/model 去重未知。
4. **6/40 未入账原因未知**：不是客户端字段可控；能否在 deepseek 上复现未知，且 deepseek 并发容量低使实验慢/贵。
5. **mark / 证据 / 客户端身份**：静态上没有计费关联；marked 完整形态是否不同未知（低概率）。
6. **合规/风控**：用 purpose 伪装后台任务或伪造 mark/客户端身份可能触发风控/ToS 问题；`X-Loomy-Client` 变体与 `library-image:` key 的跨用途复用可能留下异常审计记录；max_tokens 小但高频请求可能触发 429/RPM/TPM。
7. **台账并发污染**：其它 live 代理同时消费积分与发请求；必须用 ChatId 级 `by-chat` + purpose 行判定，不可以用 `points-summary` 差额单独归因（本轮 control 的 `usage=1` 与 `balance_delta=-2` 就出现过并发污染；以 by-chat 为准）。
8. **文档时效**：§1.3 的 live 现象是撰写时（14:10–14:15 左右）读到的中间结果；以各 live 代理最终 `variants.md` / `free-surfaces.md` / `billing-abort.md` 为准。

---

## 6. 源码/证据索引（file@byte-offset）

**2AD = `loomy-re/app/electron/chunk-2ADW5JLJ.js`；MYP = `loomy-re/app/electron/chunk-MYPSKMC3.js`**

| 位置 | 内容 |
|---|---|
| 2AD@942287–942950 | `loomy_auto` 常量、`autoHint`/`subagentAutoHint`/`withAutoHint`（仅 official+auto+openai-chat） |
| 2AD@994085 | run 构造带 `autoHint` |
| 2AD@1064754 | 图片 purpose `image_generate`/`image_edit` 头 |
| 2AD@1300801–1301124 | FeedModel 的 `Gge`（thinking 开）、预算 `Yge/Jge`、`Kge` |
| 2AD@1302664 | FeedModel：`model:e`（=purpose 字符串）、头 `X-Loomy-Request-Purpose:e`、`TurnId`、`wr(u)`、body 形状 |
| 2AD@1648236–1649423 | InputCompletionService 校验（`continue`/`predict`、draft/context 约束）；`bH` body 构造 |
| 2AD@1650857 / 1651321 | InputCompletionModel：`POST /free/assistant/completion`、头、body、JSON 解析 |
| 2AD@1789888 | `agent.appearance` 仅 debug context（图片请求头仍是 image_generate） |
| 2AD@1808041–1808079 | kb.vision：purpose + `library-image:sha256(abs|size|mtime|modelId)` + `wr(runtime)` |
| 2AD@1811044–1811687 | `XMe` kb.audio 请求；purpose kb.audio + `library-media:sha256(...)` |
| 2AD@1812259 | kb.audio 容忍响应 model != "kb.audio" |
| 2AD@2015081 / 2106492 | `LOOMY_CAPTURE_RESPONSE_MODEL`（official+auto=1） |
| 2AD@2020038 | 标题 `F_=4096` |
| 2AD@2023920 | TaskTitleModel：purpose `chat.title` + ChatId/TurnId/traceparent/wr；body 强制 json_object/thinking off；模型来自 profile |
| 2AD@2026643 | MemoryAgent harness：`providerHeaders:{"X-Loomy-Request-Purpose":c,ChatId,TurnId,...wr(h)}` |
| 2AD@2052169 / 2058441 / 2066262 | `memory.extract` / `memory.dream` / `skills.learn` purpose 调用点 |
| 2AD@2146278–2152307 | 模型代理：路由校验、model 相等、删除 client/kernel、设 Kernel/Request-Id、转发 idempotency-key、注入 `loomy_auto` |
| 2AD@2156940 | kernelIdentity：`pi/1.4.0` / `opencode/2.0.18` |
| MYP@148980 | `Wx`（官方图片/视觉模型解析：`"auto"` 取第一个支持 analyze 的模型） |
| MYP@146141 | `normalizeTokenPricing`（ceil_per_request） |
| MYP@147510 | `normalizeOfficialModels` 读取 `is_free`、`display_multiplier`（仅数据展示） |
| MYP@148987 附近 | `normalizeOfficialModels` / `is_default_small_model` |
| MYP@173362 | `visionModelSelection` 校验 |
| MYP@237491–237730 | `X-Loomy-Client`/`X-Loomy-Kernel` 常量与 `desktopClient`（`-unmarked`） |
| MYP@376642–377056 | `PointsClient.records`（granularity chat/msg/purpose）、`consumption`（by-chat/by-turn） |
| MYP@387843 | `normalizePointsRecords` 字段（chatId,msgId,purpose,recordKind,sourceEndpoint,modelName…） |
| MYP@448987 | `fU` 工作区奖励证据白名单（points/*、onboarding/tasks/complete、pet-work/rewards） |
| MYP@451687–451820 | `ow`（officialDeviceHeader）/`Hne`（officialProviderHeaders） |
| MYP@452626 | search.web（`/search/tencent` `{query,Mode:0}` + purpose search.web） |
| MYP@454904–454982 | `eI`（含 `x-loomy-operation-key`）与 `gU`（证据路径正则，含 free/pet、free/assistant、athena、conversations title/generate 等） |
| MYP@455452–457906 | `createCoreFetch`：头清洗/重设 client/证据注入/签名调用 |
| MYP@459563–460909 | `createClientMark`（hasMark 门控、traceparent mark、body digest） |
| MYP@472681 | `officialTitleRuntime`：`is_default_small_model` 优先（=spark-x2.6） |
| MYP@475825–475931 | officialAudio：固定 `modelId:"kb.audio"` |
| `chunk-O5EZCY5R.js` | pi OpenAI chat 请求体（stream_options/store/max_completion_tokens/reasoning_effort；responseModel 捕获） |
| `redacted-chat-capture.json` | 真实桌面 chat 头/体（auto、loomy_auto、mark traceparent） |

**证据文件**：
- `loomy-re/evidence/rate-limit-live-probe.md`、`loomy-re/probe/rate-limit-live/points-reconciliation.json`（6/40 未入账、口径）
- `loomy-re/evidence/native-mark-deep-dive.md`（mark 算法/门控）
- `loomy-re/evidence/client-surface-audit.md`（头/端点/purpose 全表）
- `loomy-re/evidence/verification-log.md`（auto→spark 1 分历史实测）
- `loomy-re/evidence/deepseek-free/{variants,free-surfaces,billing}.jsonl`（live 中间结果，只读引用）
- `loomy-re/probe/native/mark-2.0.2.mjs`（纯 JS mark，H8 用）
