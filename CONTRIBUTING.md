# Contributing

欢迎 issue / PR。请先读 [README](README.md) 与 [docs/PROTOCOL.md](docs/PROTOCOL.md)。

## 开发

- 环境：Node ≥ 22.19（或 Bun 1.5+）；运行 `bun test` 不需要安装任何依赖。
- 所有 `src/*.mjs` 为纯 ESM，无运行时依赖；测试在 `index.test.mjs` 与 `limiter.test.mjs`。
- 改动后请运行：

```powershell
bun test
```

（本机有 magpie 插件检查器时，可再运行 `check-plugin.mjs . --load` 与 `check-privacy.mjs . --all`；它们不在仓库内。）

## 约定

- 不提交任何真实凭据、Cookie、token、手机号、用户 ID、账号截图或原始抓包；测试与文档里用占位值。
- 测试隔离：不要读写真实 `~/.config/magpie/loomy-desktop` 或真实 `~/.loomy`；用 `LOOMY_DESKTOP_DATA` 指向临时目录，并关闭自动副作用
  （`LOOMY_DESKTOP_AUTO_EVIDENCE=0`、`LOOMY_DESKTOP_AUTO_OPEN_VERIFY=0`）。
- 协议相关改动请附：上游真实响应形态（脱敏）/ 抓包证据 / 复现步骤；能补单元测试就补。
- 不加入：批量注册、绕过配额、自动化风控规避、伪造设备证据/风险头、共享账号池等滥用功能。
- 保持无第三方运行时依赖；如确需新增依赖，请先开 issue 讨论。
- 版本：修 bug 发 patch、加功能发 minor；tag 用 `v<version>`，与 `package.json` 一致。

## 提交信息

建议 Conventional Commits（`feat:`, `fix:`, `docs:`, `test:`, `chore:`）。PR 请说明动机、改动点与验证结果。
