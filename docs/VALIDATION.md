# 验证记录（2026-12-21）

> 验证环境：Windows、magpie 0.1.6652、Bun 1.5.0、Chrome 159；真实 Loomy 桌面端 2.0.2 账号（该账号已登录桌面端；手机号/ID 不在仓库中出现）。
> 上游接口、模型与规则会变化；以下结果只代表 2026-12-21 的实测。

## 1. 自动化测试

```powershell
bun test
# 54 pass / 0 fail / 305 expect() calls，2 个测试文件（index.test.mjs + limiter.test.mjs）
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
  需用户点一次同意；本次未代点并已取消（完整采集与静默续期尚未真机验证）。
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
`hasMark=false`、`mark()` 返回空。插件不伪造 mark，只发普通 traceparent。设备 token 只存在 Loomy 进程内存，`~/.loomy` 里无可复用落盘缓存。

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

## 6. 未验证 / 已知限制

- 真实 429 的触发阈值与形态；真实图片/视频生成；未签到当天的真实签到与真实极验；设备证据同意后的完整采集/静默续期；
- traceparent native mark；设备 token 复用；工作区接口（auth/me、model-session、/desktop/models、points）的真实请求头抓包；
- 浏览器登录方式 A/B 的完整真实交互（CDP 启动/读 Cookie/setCookie、状态页、回调等待与取消已单独验证）；
- Anthropic `/messages` 协议转译、`/images/edits`；极验/风控长期行为与封号风险。
