# magpie-loomy-desktop-free（Loomy Agent 免费模型版）

**Loomy Agent（讯飞 Loomy 桌面端 2.0.2）的 magpie / OpenCode 供应商插件·免费模型版**，provider id `loomy-desktop`。
（不含免费模型的版本在 `ki11a-Conton/magpie-loomy-desktop`；本仓库为私有仓库 `providers-aaaa/magpie-loomy-desktop-free`，安装需要组织成员身份。）

## 安装

```powershell
magpie plugin add git+ssh://git@github.com/providers-aaaa/magpie-loomy-desktop-free
```

本机没有 GitHub SSH key 时可临时用本地目录：`magpie plugin add "D:\path\to\magpie-loomy-desktop"`。
安装后 `magpie plugin list` 应看到 `Loomy Agent`（provider id `loomy-desktop`），14 个模型（12 个官方 + `loomy-free` / `loomy-free-qwen`）。

## 登录（三选一）

1. **短信验证码登录（免滑块，推荐）**：填手机号（可选同时填 `loomy_web_session`）→ 6 位短信验证码。移植自社区插件 `@magpie-community/opencode-loomy-auth` 的 `account.xfinfr.com` HMAC-SHA1 两步；不经过浏览器/极验滑块，得 14 天 `model-session`（无续期）。
2. **登录令牌粘贴**：在浏览器打开授权页登录后，粘贴 `loomy-desktop://auth/callback?code=…&request_id=…&state=…` 链接。
3. **网页 Cookie 粘贴**：粘贴 `loomy.xunfei.cn` 的 `loomy_web_session` 值或整段 Cookie。

不填 `loomy_web_session` 时模型可用、积分显示走网关余额；填了才有积分/签到能力。原「浏览器登录（自动捕捉）」已移除（插件窗口里极验滑块无法稳定通过）。

## 模型

登录后按顺序拉取 `GET /api/v1/desktop/models`（Bearer）→ 失败回退 `GET /api/v1/models`（`token` + Bearer）→ 再失败用内置兜底目录；目录动态变化，以账号实际拉取为准。
2026-12-22 目录：`spark-x2.6`、`deepseek-v4.1-flash-1214`、`Hy4-Flash`、`GLM-5.3-Flash`、`qwen3.8-flash`、`auto`、3 个图片模型、3 个视频模型 + 虚拟模型 `loomy-free` / `loomy-free-qwen`。

**免费模型现状（2026-12-24）**：Loomy 已下线免费 purpose（`assistant.asr-correct` / `pet.comment` → 400「该功能用途已下线，请升级客户端」；`assistant.completion` → 400「输入补全请使用专用接口」）。显式选 `loomy-free` / `loomy-free-qwen` 默认返回 HTTP 400 `code=loomy_free_purpose_retired`（不静默降级）；设 `LOOMY_DESKTOP_FREE_LEGACY_FALLBACK=1` 才回退 legacy `/api/v1/free/assistant/completion`（spark-x2.6、0 积分、约 15 tokens/段分段续写，响应头 `x-loomy-free-fallback: legacy`）。deepseek-v4.1-flash 未被免费化。免费 purpose 此前实测有每日免费次数（按账号，北京时间 0 点重置）与 90 次/60 秒/账号 短时限流。

## 其它能力

- **积分/签到**：每日 / 永久 / 总积分展示；每北京日自动签到 + 手动签到（Geetest 极验页）。
- **设备/身份伪造（`LOOMY_SPOOF=1`）**：每账号伪设备 ID / UA / 证据浏览器 profile / 证据 token 复用；账号卡片「轮换设备身份」。
- **积分农场（`loomy-farm`）**：首登 / 签到 / onboarding / 宠物奖励一键收菜；`LOOMY_DESKTOP_AUTO_FARM=1` 签到后自动收。
- **反风控**：对齐桌面端请求头/请求体（设备证据、native mark、traceparent、ChatId/TurnId/MsgId）、model-session 续期、自适应限流、请求体上限。
- **提示词清洗**：系统消息第三方品牌/身份句中性化、清零宽字符、chat body 字段白名单。
- **图片/视频**：`/images/generations`、`/images/edits`、`/videos`（创建/查询/取消/内容）；当前两个账号被服务端 406 权限门拦截（「暂不支持图片/视频生成」）。
- **Node sidecar（可选）**：模型请求经本机 Node 24 + undici 7.21 发出，对齐桌面端 TLS/头序；`LOOMY_DESKTOP_MODEL_TRANSPORT=bun|node|auto`。

## 环境变量

| 变量 | 默认 | 说明 |
|---|---|---|
| `LOOMY_SPOOF` / `LOOMY_SPOOF_RESET` | 关 | 启用/重置每账号身份伪造 |
| `LOOMY_DESKTOP_FREE_FALLBACK` | `1` | 402/积分不足回退免费通道 |
| `LOOMY_DESKTOP_FREE_ONLY` | `0` | 全部 chat 走免费 purpose |
| `LOOMY_DESKTOP_FREE_LEGACY_FALLBACK` | `0` | 显式免费模型 purpose 下线后回退 legacy 补全 |
| `LOOMY_DESKTOP_FREE_MAX_SEGMENTS` | `8` | legacy 免费补全最多分段数（上限 256） |
| `LOOMY_DESKTOP_MAX_CONCURRENCY` | `64` | 每账号最大并发 |
| `LOOMY_DESKTOP_AUTO_FARM` | `0` | 签到后自动收菜 |
| `LOOMY_DESKTOP_MODEL_TRANSPORT` | `auto` | 模型请求传输：bun/node/auto |
| `LOOMY_DESKTOP_DATA` | `~/.config/magpie/loomy-desktop` | 插件数据目录 |

## 验证与文档

- 测试：`npx --yes bun test` → 234 pass / 0 fail / 1873 expect / 11 files；`check.mjs` → 19 项通过 / 0 失败（注释 0、格式问题 0、悬空导入 0）。
- 协议细节与取证：[docs/PROTOCOL.md](docs/PROTOCOL.md)；身份伪造：[docs/SPOOF-IDENTITY.md](docs/SPOOF-IDENTITY.md)；配额：[docs/SPOOF-QUOTA.md](docs/SPOOF-QUOTA.md)；交付：[docs/SPOOF-DELIVERY.md](docs/SPOOF-DELIVERY.md)；验证记录：[docs/VALIDATION.md](docs/VALIDATION.md)；deepseek 免费化调查：[docs/bypass-deepseek-free/README.md](docs/bypass-deepseek-free/README.md)。
- 非官方项目：与讯飞/Loomy 官方无关；协议来自对 Loomy 桌面端 2.0.2 的针对性逆向与真实账号验证。使用第三方代理/逆向客户端可能违反服务条款并带来账号风险；本项目按 MIT 许可提供，不附带任何担保。
