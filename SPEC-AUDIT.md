# Loomy Agent 规范化审计与整改清单（magpie-plugin-dev）

依据技能 `magpie-plugin-dev`（S/M 档混合：静态规范化 + 契约对齐 + 文档重组）执行。
- 审计对象：`providers-aaaa/magpie-loomy-desktop-free` 工作树 `D:\Download games\我爱搞科研\Loomy\magpie-loomy-desktop`（v0.6.2，本地已装 magpie）
- 技能自带检查：`check.mjs` → 19 项通过、0 项失败；但存在 642 处注释、多个死导出/仅内部导出、缺少 `AGENTS.md`、README 311 行（技能要求约 ≤40 行）、产品协议文档不全（`docs/protocol.md` 缺位/分散）。
- 执行方式：全部改动在 worktree `magpie-loomy-desktop/.agents/worktrees/v062-spec`（分支 `spec-v062`）里完成；测试全绿后 `--ff-only` 合并回主树（主树未被请求占用时）；**不推送**除非用户另行要求。

## 铁律逐条对照（当前状态 → 整改）

1. **加载目录不直接改** → 当前正在被 magpie 加载；本轮在 worktree 修改，合并前先确认 magpie 无运行中的 Loomy 请求（本轮仅我们自己的测试请求，先停）。
2. **不碰真实浏览器 profile** → 现有 `browser.mjs`/`evidence-window.mjs` 使用 `browserProfileDir()`（`~/.config/magpie/loomy-desktop/browser-profile`）是插件自己的 profile 目录，非用户日常 profile；浏览器登录已移除，证据/极验页是插件自己的一次性 profile（`loomy-evidence-window-*` 临时目录）。保留状态说明，不新增任何对真实浏览器 profile 的访问。
3. **不在请求路径读写账号库** → `proxy.mjs` 不读写 `plugin-auth.json`；设备证据缓存是`~/.config/magpie/loomy-desktop/device-evidence.json`（证据缓存，非账号库）在请求路径被读取/写入，属于现有设计（证据 token TTL 缓存，技能允许「不在请求路径写本地缓存文件」——需确认/降低：证据采集与 token 缓存由 `evidence.mjs` 写盘，是否必须保留？设备证据 token 要跨请求复用，属必要缓存；保留并在 docs 中说明）。
4. **不加无证据的本地拦截/改写** → 现有自适应限流器（`limiter.mjs`，429/限流信号时冷却+降并发+排队）和 `daily free quota 429 → 400` 改写、`loomy-free` purpose 路由未下线前把模型强制改写为 spark/qwen 等，均有 2026-12-22/24 实测证据（见 `docs/SPOOF-DELIVERY.md`、`docs/bypass-deepseek-free/README.md`、`loomy-re/evidence/free-purpose-retired-2026-12-24.md`），保留并注明依据。无证据的没有新增。
5. **不编造不夸大** → README/CHANGELOG 中旧「免费 purpose 0 积分」已标注过期；`loomy-free-qwen` 已下线说明明确。`package.json` description 仍把已下线的 purpose 写成「loomy-free（assistant.completion → spark-x2.6，0 积分全量 chat）…」→ **需改**，以免误导。
6. **凭据不落盘/推送纪律** → 仓库无 Cookie/token 明文（check-privacy 曾验证）；本轮不推送。
7. **代码与文档极简** → 642 处注释（多数是历史中文块注释）需清理；死导出/仅内部导出需收敛；README 311 行需精简为简明安装/登录/模型/限制（详细协议进 `docs/protocol.md`）。
8. **上游规则优先** → 按全局 AGENTS.md：工具调用带 description、PowerShell 7.6.5、联网只用 AnySearch/Exa。

## 整改清单（待办）

### A. 代码规范化（零注释 / 无死代码）
- [ ] 删除所有业务源码注释（`index.mjs`、`src/*.mjs`）——保留必要的可执行代码不变；批量脚本 AST/正则处理要防止误删字符串里的 `//`（必须 AST 级删除 comments，不碰字符串/正则字面量；可用 acorn 的 `onComment` 区间删除）。
- [ ] 清理死导出/仅内部导出：
  - 仅内部导出（`INTERNAL-ONLY EXPORT`）改为非 export 或按需要保留（如测试用）；判断哪些被测试引用（`*.test.mjs` 直接从 src import 的必须是 export）。可加 `_internal`？技能说 `_internal` 对象常量可导出，但测试直接 import 的命名导出可保留。
  - 删除 `DEAD EXPORT`（无任何 import 引用）：`index.mjs _internal`？注意 `index.test.mjs` 可能用 `_internal`；检查。
- [ ] 处理 `UNUSED IMPORT` / `UNUSED LOCAL`（`proxy.mjs LoomyApiError`、`fetch`；`geetest-server.mjs` 2 个；`points.mjs WORKSPACE_BASE`；`sidecar-client.mjs os`；`quotafarm.mjs force`、`workspace.mjs _evidence`）。
- [ ] `UNDEFINED src/quotafarm.mjs Intl`、`src/util.mjs Intl`：这是 check.mjs 的 GLOBALS 列表缺 `Intl` 的误报还是真实？确认代码用 `Intl.DateTimeFormat`；在 check.mjs 的 GLOBALS 里没 `Intl` → 误报（不改代码，记录；或改用 `toLocaleString` 方式）。**不要为了让检查通过而改正确代码**；记录到 doc。
- [ ] 检查重复实现/死代码（如 `spoof.mjs` 37KB、`quotafarm.mjs` 135KB 中未用的导出）。谨慎：删代码会影响测试；只删明确死导出。
- [ ] `format artifacts: 0` 保持；零注释后重新跑 check。

### B. 包清单 / 入口 / 契约
- [ ] `package.json` description/summary 更新（移除已下线 purpose 的“可用”表述，改为「loomy-free / loomy-free-qwen 虚拟模型（purpose 通道已下线，默认明确报错；可显式回退 legacy）」）。
- [ ] `index.mjs` 仅 `export default` 插件函数；当前 `export function LoomyDesktopAuthPlugin` + `export const _internal`、`FARM_ACTION`、`SPOOF_ROTATE_ACTION`：检查宿主是否会误当插件函数执行。技能 2.1：「宿主会把入口模块里每一个函数类型的导出都当插件函数执行。不要同时导出同名 export function XxxPlugin 和 export default XxxPlugin」。→ 改为 `function LoomyDesktopAuthPlugin` + `export default LoomyDesktopAuthPlugin`，同时 `_internal` 是否需要在 index 导出？测试引用？检查 `index.test.mjs` 导入。
- [ ] `firstLine`（技能 2.1：可选顶层字段）：未设置则不强求。
- [ ] `auth.methods` 方法：`prompts` 的 `validate` 函数签名是否宿主支持；`authorize` 返回 `{type:'failed'}` 是否符合（社区插件同款）。
- [ ] `auth.usage` 的窗口键是否符合技能 2.4 白名单（检查 `points.mjs` 返回的 keys：balance/balanceText/amount/limit/used/display/free/aside/resetsAt/runsOutAt/resetSecs/span/marker/pool/name/unit）。审计并修不合规键。
- [ ] `auth.refresh` 无 refresh 时抛 `Object.assign(new Error, {signIn:'expired'})` 异常（技能 2.2/2.3）；检查 `session.mjs`/`index.mjs` 实现。
- [ ] `auth.same` 是否存在？多账号（两个账号）需要合并判断，按稳定 uid 判断。检查是否已实现。
- [ ] `auth.action` 签名 `async (getAuth, providerInfo, {id, signal})`；返回 `{message≤300字, url?}`；检查 FARM_ACTION/SPOOF_ROTATE_ACTION 和 CHECKIN_ACTION 的处理、`message` 长度截断。加导出账号入口（技能 2.5 每 provider 都要有导出账号入口）？当前没有 → 评估加 `exportAccountsAction` 或说明不适用（账号为 oauth 无 key；技能要求「每个 provider 都要有导出账号入口（复用共享 exportAccountsAction / EXPORT_ACTION）」→ 需要看宿主是否支持；若无共享模块可简化为导出 JSON 文本 action）。
- [ ] `maxConcurrency` 64 在 package.json 与 index auth 里：检查是否一致；技能允许。

### C. 文档结构（技能第 3 节）
- [ ] `README.md` 精简到 ≈≤40（极限可略长但需简明：安装/登录/模型/限制）；把长篇协议/实测细节移到 `docs/protocol.md`。
- [ ] 新增 `docs/protocol.md`：产品协议（端点、请求头、purpose 表、免费通道现状、登录 HMAC、积分/签到、模型目录、错误映射、evidence/device、流式、sidecar、限流）。
- [ ] 保留 `docs/SPOOF-*.md`、`docs/VALIDATION.md`、`docs/bypass-deepseek-free/*` 作为证据/专项文档；README 链接。
- [ ] 新增 `AGENTS.md`（仓库内约定：magpie-plugin-dev 规范、不推凭据、协议变更更新 docs/protocol.md、check/测试命令）。
- [ ] `CHANGELOG.md` 增加本轮条目（0.7.0？），或在末尾加「规范整顿」。
- [ ] `SECURITY.md`、`CONTRIBUTING.md` 存在，保持简洁。
- [ ] 版本号：规范化若改动契约（如导出/README/文档）→ bump 0.7.0？用户说「规范化」，可 bump 0.7.0 并写 CHANGELOG（但在本地，不推送）。
- [ ] 检查 `package.json files`：包含 docs? 当前 files 只有 index/src/scripts/README/LICENSE/CHANGELOG；文档（docs）发布 zip 里是否含 docs？`.github/workflows/release.yml` 打包包含 docs；`files` 字段供 npm 发布（无 npm 发布也无妨，按技能保持 main/src 覆盖已通过 check）。

### D. 测试与验证
- [ ] 所有测试在 worktree 中运行：`npx --yes bun test` 退出码 0（记录 pass/fail/expect）。
- [ ] 在托管 Bun（magpie-bun / bun 1.5.0）下通过：`npx --yes bun test` 即 Bun 1.5.0（同 magpie-bun）。
- [ ] `MAGPIE_ACORN=... node check.mjs .` → 0 fail；comments=0；dead/internal 尽量减少。
- [ ] 隔离 HOME/USERPROFILE/APPDATA 下调用导出的所有钩子冒烟（技能 3.2）：写一个临时脚本设置 env 指向临时目录，import `index.mjs` 默认导出，调用 config/auth（不触网络/不启动浏览器）。需确认直接 import 时不会启动 sidecar/浏览器。
- [ ] 真实轻量验证：合并并重载后经 magpie 网关调用一次 `loomy-desktop/deepseek-v4.1-flash-1214`（记录状态/是否 200）与 `loomy-free-qwen`（应 400 `loomy_free_purpose_retired`）；或 `magpie provider test loomy-desktop`（看是否有该命令）。
- [ ] `check-privacy.mjs` / `check-plugin.mjs . --load` 再跑一次（旧技能脚本在 `~/.dsh/skills/magpie-plugin-creator/scripts/`）。
- [ ] 合并：主树无进行中的 Loomy 请求后 `git merge --ff-only spec-v062`；删 worktree/分支。

## 关键决策/注意
- **不要改行为语义**（免费模型下线显式报错、限流/计费、登录），只做规范化：零注释、死导出、清单、README/docs、AGENTS。行为改动只限「明显违反技能契约」的点（如入口导出、usage 键、description）。
- `Intl` 误报：check.mjs GLOBALS 缺 `Intl`。不篡改 check.mjs 在技能目录（不属于本仓库）；在 Evidence 里注明，或看 `verify.mjs` 是否允许。可改用 `new Intl.DateTimeFormat` 改为等价但能通过检查的写法？不，用 `Intl` 是标准全局，属于检查器缺陷，记录即可（不影响 `check: 19 项通过` 结论）。
- 合并前要确保 magpie 对本地目录无进行中请求；本轮本地插件跑的就是 magpie-bun（运行中），合并后需重载插件（off/on 或重启）再做真实验证。
