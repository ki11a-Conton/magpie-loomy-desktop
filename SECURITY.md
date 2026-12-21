# Security Policy

## 报告问题

- 请通过本仓库的 **GitHub Security Advisories**（Security → Report a vulnerability）私下报告安全问题；普通 bug 可开 issue。
- 报告里**不要**包含：`loomy_web_session` Cookie、Authorization token、`X-Loomy-Device-Token`、手机号、用户 ID、完整抓包文件。
  可提供：脱敏后的错误信息、插件日志（`X-Loomy-*` 头请打码）、复现步骤、magpie 版本与系统版本。
- 这是非官方项目，没有安全响应 SLA；会尽力在合理时间内确认与修复。

## 数据与凭据

- 插件把登录态保存在 magpie 自己的账号库（`plugin-auth.json`）：`loomy_web_session`、模型 `session`、userId/phone/设备 ID。
- 浏览器 profile 与设备证据缓存默认在 `~/.config/magpie/loomy-desktop/`；可通过 `LOOMY_DESKTOP_DATA` 改位置。
- 插件只向 `https://loomy.xunfei.cn`、`https://loomyad.xunfei.cn`（以及设备证据页的官方/腾讯图灵盾资源、极验 Geetest 资源）发请求；
  不向第三方上报对话内容或凭据；不记录请求正文到日志。
- 插件不会读取 `~/.loomy` 下除 `device-id` 之外的客户端数据；不会自动读取桌面端 Cookie。
- 请自行妥善保管本机与账号；不要把 `plugin-auth.json`、`device-evidence.json`、浏览器 profile 提交到公开仓库。

## 依赖与权限

- 运行时不依赖 npm 包；只用 magpie 宿主提供的 `fetch`、`node:*` 内置模块与 `bun test`（开发）。
- 浏览器自动化用本机 Chrome/Edge 的 CDP（`--remote-debugging-port=0`），使用独立 profile，不使用你的日常浏览器 profile。
- 设备证据与 Geetest 会打开浏览器页面并需要你手动操作；插件不会代你点击「我同意」。
