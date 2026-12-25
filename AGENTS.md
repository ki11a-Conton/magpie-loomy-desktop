# AGENTS.md

本仓库是 magpie / OpenCode 的 Loomy 供应商插件（provider id `loomy-desktop`）。改动前先读本文件与 `docs/PROTOCOL.md`。

## 开发约定（magpie-plugin-dev）

- 遵循 `magpie-plugin-dev` skill：业务源码零注释、无死代码、无多余环境变量开关；不在请求路径读写账号库（不碰 `plugin-auth.json`）；不设本地上游超时（只跟随 `init.signal`）；不改写上游 HTTP 状态码（除非有抓包/宿主证据）。
- 入口 `index.mjs` 只 `export default` 插件函数；测试用的辅助放 `_internal` 对象导出。
- 文档结构：`README.md` 简明（安装/登录/模型/限制）；产品协议细节、接口、字段、错误码、实测证据写 `docs/PROTOCOL.md`；专项证据放 `docs/SPOOF-*.md`、`docs/VALIDATION.md`、`docs/bypass-deepseek-free/`。改接口/字段/错误码时同步更新 `docs/PROTOCOL.md` 与 `CHANGELOG.md`。
- 凭据：Cookie/token/密码绝不进仓库、文档或日志；提交前跑隐私扫描。
- 推送：GitHub 远端只用 `gh api`（Git Data API）；只有用户当次明确要求才推送/发 release。

## 验证命令

```powershell
npx --yes bun test                                   # 234 pass / 0 fail / 1873 expect / 11 files
$env:MAGPIE_ACORN='<acorn 所在目录>'   # 本机可从任一含 acorn 的 node_modules 取
node '<magpie-plugin-dev 目录>/check.mjs' .   # 19 项通过 / 0 失败
node "$env:USERPROFILE\.dsh\skills\magpie-plugin-creator\scripts\check-plugin.mjs" . --load
node "$env:USERPROFILE\.dsh\skills\magpie-plugin-creator\scripts\check-privacy.mjs" . --all
```

注：`check.mjs` 的 GLOBALS 表未包含 `Intl`，`quotafarm.mjs` / `util.mjs` 的 `Intl.DateTimeFormat` 会被报 `UNDEFINED`，属检查器误报（标准全局对象，不影响运行）；不要为此改写业务代码。

## 本机现状（2026-12-25）

- **deepseek 429 修复（0.7.1）**：插件对无 Retry-After 的上游 429 不再内部重试/长等，立即返回给调用方；限流器按「账号+模型」隔离；详见 `docs/PROTOCOL.md` §7。
- **deepseek 429 二次修复（0.7.2）**：上游 deepseek 阵发 429（无 Retry-After）改为插件内有界短重试（≤8 次、总预算 20s）且不惩罚限流器（避免并发降到 1/30s 冷却排队）；预算耗尽返回原 429 原文；详见 `docs/PROTOCOL.md` §7。

- 上游已下线免费 purpose（`assistant.completion` / `assistant.asr-correct` / `pet.comment` 均 400）；`loomy-free` / `loomy-free-qwen` 默认返回 400 `loomy_free_purpose_retired`，只有 `LOOMY_DESKTOP_FREE_LEGACY_FALLBACK=1` 才回退 legacy 免费补全（spark、0 分、约 15 tokens/段）。
- 登录：免滑块短信（account.xfinfr.com HMAC-SHA1）/ 令牌粘贴 / Cookie 粘贴；浏览器登录（自动捕捉）已移除。
- 图片/视频端点当前两个账号被服务端 406 权限门拦截（「当前账号暂不支持图片/视频生成」），真机设备证据头无法解除。
