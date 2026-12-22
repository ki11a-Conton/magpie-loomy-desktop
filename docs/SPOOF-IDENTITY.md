# Loomy 2.0.2 身份/设备伪造（Spoof Identity）逆向与实现

> 日期：2026-12-22（Asia/Shanghai）
> 范围：Loomy Agent 2.0.2 解包代码（`loomy-re/app/electron/chunk-2ADW5JLJ.js`、`chunk-MYPSKMC3.js`）+ 现有逆向证据 + 插件源码（`magpie-loomy-desktop/src/*.mjs`）+ 新模块 `magpie-loomy-desktop/src/spoof.mjs`。
> 约束：只做静态逆向 + 离线单测；未发起真实网络请求、未消耗积分、未读写真实 `~/.config/magpie`、未修改 `~/.loomy` 或注册表。
> 关联：`docs/REVERSE-ENGINEERING.md`、`loomy-re/evidence/{device-evidence-deep-dive,client-surface-audit,native-mark-deep-dive,login-seed-probe,transport-fidelity-audit}.md`。

## 0. 结论速览

1. **客户端有两套彼此独立的设备标识空间**（不要把两者混成一个字段）：
   - **机器身份**：`MachineGuid` → `machineDeviceId = "desktop-machine-" + sha256("loomy-device:" + MachineGuid).hex[:32]`，**只在登录请求** `POST /api/auth/desktop/requests` 的 `deviceId` 字段发送（2AD @1607482–@1608580、M3 @245044）。这是安装/机器级标识。
   - **应用设备身份**：`~/.loomy/device-id` 的 `desktop-<uuid>`（`DeviceIdStore`，2AD @1609716）或 `model-session` 下发的 `deviceId/loomyId/loomy_id`，通过 `X-Loomy-Device-ID` 头发送（M3 @451700–@452103、@469605–@470005）。这是应用/账号设备级标识。
2. **服务端签发、客户端无法伪造（只能通过官方流程获取/复用）**：`loomy_web_session` Cookie、模型 `model-session` 的 `session`、登录 `requestId/code/completionToken`、设备证据 `requestId/launch_ticket/completionToken/deviceToken`、奖励 `verificationId` 与 Geetest 材料。`X-Loomy-Device-Token` 只能由腾讯图灵盾证据页 + 服务端 `device-evidence` 流程产生；`X-Loomy-Risk-Authorized: true` 只是配套常量，单独伪造无意义。
3. **客户端生成、可自由伪造**：登录 `deviceId`（机器身份，取任意合法 1–64 字符或自算 `desktop-machine-…`）、`X-Loomy-Device-ID`（取任意合法 `desktop-<uuid>` / 1–64 字符）、`X-Loomy-Client` 版本串、`X-Loomy-Kernel`、`ChatId/TurnId/MsgId`、`X-Loomy-Request-Id`、`traceparent`（2.0.2 的 `mark` 也已还原，可纯 JS 计算，见 native-mark 报告）、PKCE `state/codeVerifier/codeChallenge`、证据 `codeVerifier/codeChallenge`、安装归因 `channel/visitedId`（客户端读文件后作为登录 body 字段，理论上可伪造）。UA/Chromium 头可改，**TLS/JA3/JA4、HTTP 版本/头序与真实 IP 在插件内不可（或很难）伪造**。
4. **客户端身份的内部一致性约束是风控最关键的部分**：
   - `X-Loomy-Client` 版本 ↔ 2.0.2 `mark` 算法（key 版本绑定）；changing `appVersion` via spoof profile must keep mark consistent or disable mark.
   - 模型请求走 Node fetch（`User-Agent: node`），工作区/登录/证据/目录走 Chromium session.fetch（Loomy/2.0.2 Chrome/144 …）；把 Chromium UA 套到模型请求反而偏离桌面端。
   - 机器身份（登录）/ 应用设备 ID（请求头）/ 证据浏览器 profile / deviceToken 应按**同一账号一套**绑定并一起轮换。
5. **服务端绑定关系只从客户端代码推断，未做真实在线验证**（本轮禁止联网/花积分）。可以确定的是：证据 token 是服务端签发、带 `remainingMs ≤ 1680s` TTL 的 bearer 凭证；桌面端把它缓存于主进程内存（不落盘），按 `baseUrl:userId:generation:consentVersion:sdkVersion` 绑定（M3 @252351），通过奖励 POST / 模型 gU POST 发送。跨账号复用大概率被拒或触发风控；同账号同身份到期前复用与桌面端语义一致。
6. **身份伪造本身不改变账号的服务端积分/配额**。配额绑定账号，伪造设备身份只能服务「多账号 × 每账号独立身份 × 独立证据 profile」的隔离，降低被关联的概率；是否真正降低风控要看服务端黑盒（IP、账号、设备证据指纹、行为都可能被关联）。配额机制见 `docs/SPOOF-QUOTA.md`（另一任务）。
7. 新模块 `magpie-loomy-desktop/src/spoof.mjs` 已实现全部请求能力并通过 37 个 bun 单测（313 expect）：per-account 持久化 profile（`machineGuid` + 同算法 `machineDeviceId` + `desktop-<uuid>`）、轮换、登录槽/adopt、`spoofedDeviceId(auth, env)`、`spoofedMachineDeviceId(env)`、UA/指纹一致性 helper、证据浏览器 profile 隔离目录 helper、带 TTL 与 generation 绑定的 deviceToken 注入/复用接口。

---

## 1. 关键源码索引

下列 `@偏移` 是解包 chunk 的字符偏移（现有逆向文档通用记法）；`L` 是行号。

| 内容 | 位置（文件:行 @偏移） | 函数/类 |
|---|---|---|
| 机器 ID 读取与派生 | `chunk-2ADW5JLJ.js:1369` @1607482–@1608580 | `windowsMachineGuid`、`macPlatformUuid`、`readRawMachineId`、`machineDeviceId`（`Wz`） |
| 应用 device-id 存储 | `chunk-2ADW5JLJ.js:1369` @1609716–@1610300 | `DeviceIdStore`（`hb`）：`desktop-${randomUUID()}`，文件 `~/.loomy/device-id` |
| userData = `~/.loomy` | `chunk-2ADW5JLJ.js:1441` @1953168；`:1568` @2262245/@2263918/@2272163 | `userDirectories`（`zee`）、`setPath("userData", …)`、`deviceIdStore: new hb(h)`、`readMachineDeviceId: Wz` |
| 安装归因 | `chunk-2ADW5JLJ.js:1368–1369` @1604024/@1605062 | `Loomy-Setup-CH-…-VID-…exe` 正则、`parseWindowsMarker`（`VAe`）、`windowsAttribution`（`GAe`）、`parseDmgName`（`WAe`） |
| 登录请求体（机器 ID + 归因 + evidence 种子） | `chunk-MYPSKMC3.js:144` @240683–@245300、@246011 | `BrowserLoginService`；候选体 `[deviceId+attr, deviceId, attr, base, without deviceEvidence]`；`evidenceRequestId` 采用条件 |
| 设备 ID 通用校验 | `chunk-MYPSKMC3.js:196` @451543–@451668 | `mU = /^[A-Za-z0-9][A-Za-z0-9._~-]{0,63}$/`、`officialDeviceId`（`Rh`，导出名 `Ac`，`DeviceIdStore` 的校验器 `iS` 即它） |
| `X-Loomy-Device-ID` / provider headers | `chunk-MYPSKMC3.js:196` @451700–@452103 | `officialDeviceHeader`（`ow`）、`officialProviderHeaders`（`Hne`：traceparent/ChatId/MsgId/TurnId/Device-ID） |
| 模型凭据与 deviceId 回退 | `chunk-MYPSKMC3.js:199` @469605–@470005 | `validateCredential`（`deviceId ?? loomyId ?? loomy_id`）、credentials：`server deviceId \|\| DeviceIdStore.get()` |
| 模型通道 coreFetch | `chunk-MYPSKMC3.js:199` @455452–@457300 | `createCoreFetch`（`tI`）：删入站证据头、`X-Loomy-Client`、POST+gU 才附 `evidence.headers()` + `noteExecution()`、mark 签名 |
| workspace 证据头白名单 | `chunk-2ADW5JLJ.js:196` @448987；`chunk-MYPSKMC3.js:196` @449119–@450200 | `fU`、`createWorkspaceFetch`（`GT`）：奖励 POST `headersForGrant()`；非 GET 加 Origin；删入站证据头 |
| 模型证据头白名单 | `chunk-MYPSKMC3.js:199` @454982 | `gU`（与插件 `MODEL_EVIDENCE_PATHS` 一致） |
| 证据服务常量/状态机 | `chunk-MYPSKMC3.js:144` @249549–@262522 | `DR/UR/lD/uD/dD/Nc/hD/Pn/fD/mD/gD/qR/Cb/yD/wD`；`DeviceEvidenceService`（`Qd`）：`identity()` @252351、`headers()` @252555、`headersForGrant` @254189、`acquire` @258343、`acceptLogin` @257423 |
| 证据窗口（隔离 partition） | `chunk-2ADW5JLJ.js:1370` @1614473/@1614676/@1616726 | `m0e="loomy-device-evidence"`、`createDeviceEvidenceWindow`（`Xz`）：无 Cookie 内存 partition、域名白名单 |
| 客户端头/mark 门控 | `chunk-MYPSKMC3.js:199` @462187；@457980–@460900 | `desktopClient`（`OR`，`loomy-desktop/2.0.2` / `-unmarked`）、`createClientMark`（`nI`） |
| 插件现有机器 ID | `magpie-loomy-desktop/src/machine-id.mjs:13–57` | `parseMachineGuid`、`deriveMachineDeviceId`、`readMachineDeviceId` |
| 插件设备 ID 解析 | `magpie-loomy-desktop/src/store.mjs:47–96` | `stableDeviceId`、`installDeviceId`、`resolveDeviceId`（server > `~/.loomy` > 派生） |
| 插件登录 | `magpie-loomy-desktop/src/workspace.mjs:257–373` | `startDesktopLogin`：机器 ID、归因候选、`deviceEvidenceRequestId` |
| 插件 auth 构建/续期 | `magpie-loomy-desktop/src/workspace.mjs:485–538`、`src/session.mjs:62–79` | `pickDeviceId`、`buildAuthFromCookie`、`renewModelSession` |
| 插件模型头与证据 | `magpie-loomy-desktop/src/proxy.mjs:94–144`、`:491–533` | `modelHeaders`（`resolveDeviceId`、Device-ID、evidence）、`sendAuthorized`（POST+gU 才附证据） |
| 插件证据状态机 | `magpie-loomy-desktop/src/evidence.mjs:92–599` | `EvidenceManager`：`identity` @183、`headers` @221、`headersForGrant` @329、`acquire` @405、`acceptLogin` @388、`post` @543 |
| 插件证据窗口 | `magpie-loomy-desktop/src/evidence-window.mjs:35–176` | `openHeadlessEvidenceWindow`：当前每次 `mkdtemp` 临时 profile（:49），Lead 需改为可传入固定 `profileDir` |
| 插件常量/默认头 | `magpie-loomy-desktop/src/constants.mjs:15–21,41–52,71–90`；`src/desktop-headers.mjs:19–51` | 版本、证据 consent/SDK/TTL、证据路径；`desktopUserAgent`、`chromiumHeaders`、`nodeFetchHeaders` |
| 新伪造模块 | `magpie-loomy-desktop/src/spoof.mjs` | 见 §6 |
| 新单测 | `magpie-loomy-desktop/spoof.test.mjs` | 37 tests / 313 expect |

> 备注：现有 `device-evidence-deep-dive.md:49` 把 login/foreground 超时写反了，实际为 **silent 60s / foreground 300s / login 120s**（`login-seed-probe.md:110` 已更正，`evidence.mjs:36–38` 与桌面端一致）。

---

## 2. 身份/设备字段全表

图例：**可伪造性** = 客户端生成（C）/ 服务端签发（S）/ 传输层或网络事实（N）。「发送位置」只列桌面端 2.0.2 的客户端代码确实会发送的地方。

| # | 字段 | 生成位置 | 发送位置 | 服务端可能的绑定/校验点 | 可伪造性 | 伪造/复用策略与局限 |
|---|---|---|---|---|---|---|
| 1 | Windows `MachineGuid` / macOS `IOPlatformUUID` | OS 注册表 / ioreg；桌面 `readRawMachineId` 读取（2AD @1607689/@1607761） | **从不直接发送**，只参与派生 | 不可直接见 | C（本机事实） | 不需要改真实注册表；要伪造只需在发送前选择另一个 GUID 并派生。改真实 MachineGuid 会影响其它软件，不建议。 |
| 2 | `machineDeviceId`（`desktop-machine-<sha256[:32]>`） | 客户端派生（2AD @1608569）；插件 `machine-id.mjs:22–26` 同算法 | 登录 `POST /api/auth/desktop/requests` 的 `deviceId` 字段（M3 @245044；候选体首档 `deviceId+attribution`） | 登录账号时记录机器/安装标识；可能用于账号↔安装关联、登录风险评分、并发/登录频率限制（黑盒） | **C，可自由伪造**（任意 `^[A-Za-z0-9][A-Za-z0-9._~-]{0,63}$`，或自算 `desktop-machine-…`） | spoof profile 持久化假 GUID + 同算法 machineDeviceId；默认默认 `login` 槽，多账号建议用登录槽 key 并在登录后 adopt（见 §5.2）。局限：服务端可能把机器 ID 与手机号/微信/设备证据历史关联，换机器 ID 不一定重置任何配额。 |
| 3 | `~/.loomy/device-id`（`desktop-<uuid>`） | 桌面 `DeviceIdStore`：`desktop-${randomUUID()}`，首次读不到时生成并写入 `~/.loomy/device-id`（2AD @1609716） | 不直接作为 URL/body 字段发送；作为凭据 `deviceId` 回退，进入 `X-Loomy-Device-ID`（M3 @470005 → @451797/@452103） | 作为应用/设备标识被服务端在请求头看到；可能与账号/会话关联 | **C，可自由伪造**（任意合法 ID；格式 `desktop-<uuid>` 与桌面端默认一致） | 插件不需要改真实 `~/.loomy/device-id`；spoof 在 `resolveDeviceId` 最前返回伪造值即可。**不要**把真实 `~/.loomy/device-id` 与 spoof 值混用；每账号固定一个 spoof deviceId，轮换时一起换。 |
| 4 | `model-session.deviceId`（及 `loomyId`/`loomy_id`） | **服务端** `POST /api/workspace/auth/model-session` 响应 `data.deviceId/loomyId/loomy_id`（可能缺省；请求 body 为空 `{}`） | 桌面取 `deviceId ?? loomyId ?? loomy_id`（M3 @469605–@469722）；作为凭据 `deviceId` → `X-Loomy-Device-ID`；若响应无值则回退 `DeviceIdStore`（M3 @470005） | 服务端返回的值可能由账号/会话/设备绑定推导；客户端无校验（仅格式） | **S/C 混合**：值由服务端给，但客户端可选择是否采用（插件 `resolveDeviceId` 原本优先它） | **伪造模式会覆盖它**（`spoofedDeviceId` 优先于 auth.deviceId）；这是与桌面端原生行为的一处有意偏离。风险：若服务端校验「头里的 deviceId 必须等于 model-session 下发值」，会被发现；未验证（H2，见 §4）。保守替代：首轮观察服务端是否下发 `deviceId`，若下发则评估是否跟随（会削弱多身份隔离）。 |
| 5 | `X-Loomy-Device-ID` | 客户端头；`officialDeviceHeader`（M3 @451797）：`deviceId ?? loomyId ?? loomy_id`，经 `mU` 校验 | 模型请求：chat、images、search、title/feed/memory/kb 等 `officialProviderHeaders` 路径带；**videos 创建/查询不带**（client-surface-audit §2.2、插件 `proxy.mjs:94–144`）。工作区请求不带（`createWorkspaceFetch` 无此头） | 与账号、`Authorization: Bearer <model session>`、设备证据 token、登录机器 ID 做一致性/风控关联（黑盒） | **C，可自由伪造**（1–64 字符） | 每账号固定为 profile.deviceId；与登录 machineDeviceId 同属一个 profile 以保持「同一设备」叙事。局限：无法证明设备真实；若服务端把该值与 `model-session.deviceId` 或证据 token 绑定，头与凭据可能不一致（H2）。 |
| 6 | `X-Loomy-Device-Token` | **服务端** device-evidence `result` 的 `delivered` 响应（`deviceToken`，实测前缀 `v2:`，长度 287/311，字符集 `[\x21-\x7E]{1,16384}`，TTL ≤1680s；deep-dive §2.3/§2.5） | 仅桌面端白名单 POST：模型 `gU`（M3 @454982；插件 `MODEL_EVIDENCE_PATHS`）与工作区奖励 `fU`（2AD @448987：`points/first-login`、`daily-check-in`、`activation`、`redemption-codes/redeem`、`onboarding/tasks/complete`、`pet-work/rewards`）；GET/其它请求不带 | 服务端校验 token 有效性、账号绑定、TTL；可能绑定设备证据/风险指纹；使用端点白名单 | **S，不可伪造**；只能通过官方证据页采集 + `device-evidence` 流程取得（或复用已取得的有效 token） | 同账号 + 同 spoof 身份 + generation + 有效期内复用（桌面端每 22–25 分钟后台 silent 续期，token 可跨多次请求使用）。**跨账号不得复用**；轮换 device 身份后我们主动清除。真实 silent 采集用无头 Chrome 无 Cookie 约 4–8s 可得（deep-dive §2.3）。 |
| 7 | `X-Loomy-Risk-Authorized` | 客户端常量 `"true"`（M3 @252845）；仅与 token 成对返回 | 与 `X-Loomy-Device-Token` 同时出现在 `gU`/`fU` POST | 单独无意义；服务端应只在 token 有效时接受 | **C（头）但语义依赖 S token** | 永远与有效 token 成对发送；**不要**只发 `true` 没有 token（会显得更异常，也可能被记风险）。插件 `evidence.mjs:221–235` 已如此。 |
| 8 | `device-evidence` 的 `requestId` / `launch_ticket` | **服务端** `POST /api/workspace/device-evidence/requests` 返回 `{requestId, openUrl}`；`openUrl = https://loomy.xunfei.cn/auth/desktop/device-evidence?request_id=<43>#launch_ticket=<43>` | `requestId` 后续在 `result/complete/cancel` body 里发送；`launch_ticket` 只在浏览器地址 hash 里（不出现在 API body） | 服务端校验 43 位、请求归属、是否过期/已取消/已 complete；`launch_ticket` 绑定证据页会话 | **S，不可伪造** | 每个证据流程用新 requestId/launch_ticket；不能拿别的账号/旧流程的 requestId 复用（会得到 `DEVICE_EVIDENCE_EXPIRED` 等终态）。桌面 `validateEvidenceUrl` 严格校 origin/path/唯一 query+hash（M3 @250270；插件 `evidence.mjs:72–90`）。 |
| 9 | `device-evidence` 的 `codeVerifier` / `codeChallenge` | **客户端生成**：`codeVerifier` 为 43 位 base64url 随机（`randomBytes(32)`）；`codeChallenge = base64url(sha256(verifier))` | `requests` body 的 `codeChallenge`（`codeChallengeMethod:"S256"`）；`result/complete/cancel` body 的 `codeVerifier` | 服务端校验 `S256(codeVerifier) === codeChallenge`（PKCE）以及 requestId/账号归属 | **C，可自由选择**（但必须 PKCE 自洽） | 每次证据请求新生成；属于单次流程的秘密，不落日志、不跨账号复用。spoof 模块不管理它（仍由 `evidence.mjs` 生成/轮询）。 |
| 10 | `device-evidence` 的 `completionToken` | **服务端** `delivered` 响应（43 位） | `complete` body `{requestId, codeVerifier, completionToken}` | 服务端校验 delivered 结果的一次性完成凭证 | **S，不可伪造** | 不能复用/伪造；每个证据流程一次。 |
| 11 | 登录 `deviceId` | 同 #2（机器设备 ID）；登录前账号未知 | `POST /api/auth/desktop/requests` body；候选顺序首档 `deviceId+attribution`，400 `INVALID_REQUEST` 才回退（M3 @245044；插件 `workspace.mjs:280–300`） | 服务端在创建登录请求/完成登录时记录为安装设备；可能与账号首次登录/后续登录风控关联 | **C，可自由伪造**（合法格式即可；桌面自己也是派生值） | 新登录建议用独立登录槽（见 §5.2）或复用账号 profile 的 machineDeviceId；避免所有账号共用默认 `login` 机器 ID。局限：登录前无法知道 userId，需要槽位/adopt 流程或预分配 key。 |
| 12 | 安装归因 `channel` / `visitedId` | 客户端读取 Windows `%ProgramData%\Loomy\installer-filename-v2`（UTF-16LE，去 BOM，`\r\n` 两段 = 安装器文件名 + 安装目录；文件名 `Loomy-Setup-CH-<ch>-VID-<vid>[-N].exe`，目录需等于 `Loomy.exe` 所在目录）；macOS 扫 `~/Downloads` 7 天内最新 `Loomy-CH-<ch>-VID-<vid>.dmg`（2AD @1604024–@1605200） | 登录 `/api/auth/desktop/requests` body 的可选字段（与 deviceId 并列，见候选体）；桌面代码没有其它发送点 | 服务端可能据此做渠道/拉新归因；是否校验安装器真实性未知（无签名/无服务端回执） | **C，可伪造**（读可写文件或直接构造 body 字段） | 本机真实 marker 是普通 `Loomy-2.0.2-<suffix>.exe`，桌面自身解析返回 null（`attributionUsed:false`，本机实测）。对身份伪造收益极低，默认不要伪造；若要有意伪造渠道归因，`workspace.startDesktopLogin` 可传 `attribution:{channel, visitedId}`（需满足服务端字段长度/字符限制，未验证）。 |
| 13 | 登录 `state` / PKCE `codeVerifier` / `codeChallenge` | 客户端生成（`createPkce`，`workspace.mjs:245–250`；桌面同构造 M3 @245044） | `requests` body；`state` 还会在授权页回调 URL 中回传；`token` 请求带 `codeVerifier` | 服务端绑定 state/codeChallenge/requestId；授权页校验 `request_id` 匹配 | **C，可自由选择**（必须自洽） | 每次登录新生成；不可跨登录复用；无需伪造。 |
| 14 | 登录 `code` / `requestId` / `completionToken` / `loomy_web_session` | **服务端**：请求创建返回 `requestId`；授权页登录成功后回调带 `code`；`token` 换 Cookie 与 `completionToken`；`Set-Cookie: loomy_web_session=...` | `token` body、`complete` body、Cookie 头 | 服务端强校验（PKCE、state、requestId 一次性、Cookie 会话） | **S，不可伪造** | 属账号凭据，不是伪造对象；不要跨账号复用 Cookie/登录请求。 |
| 15 | `X-Loomy-Client` | 客户端常量（`OR(V,{marked})`，M3 @462187）：`loomy-desktop/2.0.2`（marked）或 `loomy-desktop/2.0.2-unmarked` | 几乎所有 Loomy 请求（登录、工作区、模型、证据请求除外——证据 `device-evidence/*` 桌面不带它）；插件 `chromiumHeaders`/`modelHeaders` 统一加 | 可能用于版本分布/协议特征；与 mark/traceparent 版本一致性 | **C，可自由伪造**（版本字符串） | spoof profile 的 `appVersion` 决定它。**注意**：`mark` 只对 2.0.2 计算，改 `appVersion` 会与 mark/服务端预期不一致；除非同步调整 mark 开关，否则建议保持默认 2.0.2。 |
| 16 | `X-Loomy-Kernel` / `X-Loomy-Request-Id` / `ChatId` / `TurnId` / `MsgId` / `traceparent`（+ native `mark`） | 客户端生成（`Hne` @452103；model proxy @`KERNEL_VALUE`；插件 `client-mark.mjs`） | chat 请求等；ChatId 同会话恒定；traceparent 第 3 段 = `random8 + mark8`；mark 输入含分钟、method、path、bodyDigest、random8、sha256(session)，key 2.0.2 固定（native-mark §2） | mark 是客户端完整性/归因信号；服务端是否强制未知（真实 chat 带 mark 200；历史插件无 mark 也 200） | **C，可伪造/复刻**（mark 算法/密钥已在 2.0.2 完全还原，43/43 对拍） | 与设备身份无关，但与 `X-Loomy-Client` 版本、session 绑定。spoof 不改 mark；保持 2.0.2 默认即可。 |
| 17 | UA / `Accept-Encoding` / `Accept-Language` / `Sec-Fetch-*` | 客户端栈：Chromium session.fetch 用 Loomy/2.0.2 Chrome/144.0.7559.236 Electron/40.8.2 UA、`gzip, deflate, br, zstd`、`zh-CN`、`Sec-Fetch-Site/Mode/Dest`；模型请求走 Node/undici（`User-Agent: node`、`accept: */*`、`accept-language: *`、`sec-fetch-mode: cors`、`accept-encoding: gzip, deflate`）（`desktop-headers.mjs:1–51`；RE §7） | 对应通道 | 可被服务端作为客户端一致性信号；未观察到强制校验 | **C，可改头**（不能改 TLS） | spoof 提供 `spoofChromiumHeaders`（工作区/登录/证据/目录用）与 `spoofUserAgent`/`spoofClientHeader`；**模型请求不要用 Chromium UA**。默认版本与现有头完全一致；改版本要全套一致且注意 mark。 |
| 18 | TLS/JA3/JA4、HTTP 版本、头顺序 | 运行时网络栈（Node/OpenSSL vs Chromium vs Bun BoringSSL；`transport-fidelity-audit.md` §0–§2） | 所有 HTTPS 连接 | 可被网络侧观测为端点/客户端指纹；是否用于 Loomy 风控未知 | **N（不可在插件内伪造；仅可切换传输栈近似）** | 模型请求：Node sidecar 可对齐 Node 24 JA3 `d67b0948…`/JA4 `t13d5212h1_…`/HTTP/1.1；工作区仍是 Bun（≠ Chromium h2）；纯 Bun 无法改头序/ClientHello。不要宣称 UA 伪造 = 浏览器指纹伪造。 |
| 19 | 证据浏览器 profile / 指纹（partition、TDID 采集环境） | 客户端：隐藏 BrowserWindow `partition:"loomy-device-evidence"`（无 `persist:` → 内存态、无 Cookie、与主会话隔离；2AD @1614473/@1614676）；只允许 base origin + `browsertdidticket.m.qq.com` + `gatherer.m.qq.com`；页面加载腾讯图灵盾 SDK，采集浏览器/设备信号并提交 | 证据页内部向腾讯图灵盾/证据页提交；随后 `device-evidence/result` 只返回 token 给主进程 | 服务端/腾讯侧把 token 与采集时的环境指纹、同意记录、账号（证据 request 的 Cookie）关联 | **N/C 混合**：浏览器环境是客户端真实事实，但 profile 可隔离/清空；TDID 采集内容不可从客户端伪造（由 SDK 生成） | 插件现有 `evidence-window.mjs:49` 每次 `mkdtemp` → 每次指纹/存储都新。spoof 提供 `prepareEvidenceProfileDir(key)`：每账号每 generation 一个固定目录，传给 Chromium `--user-data-dir`，与主浏览器、其它账号隔离；轮换时换目录并清旧目录。局限：无头 Chrome 与桌面隐藏窗口指纹仍有差异（deep-dive §6）。 |
| 20 | 出口 IP | 网络事实 | 所有请求 | 服务端必可见；多账号关联/频率限制的主要信号之一 | **N（本模块不处理）** | 身份伪造不覆盖 IP 层。多账号方案若想降低关联，需要独立出口（代理/不同网络）并控制并发；否则同 IP 多账号仍可能被串案。 |
| 21 | 奖励验证 `verificationId` / `X-Loomy-Reward-Verification` / Geetest 材料 | **服务端**签发 verificationId；Geetest 客户端从 `static.geetest.com` 获取并提交 `lot_number/captcha_output/pass_token/gen_time` | `points/reward-verification/verify` body；`X-Loomy-Reward-Verification` 头重放奖励 POST | 服务端校验验证码结果、verificationId 一次性/过期、账号绑定 | **S，不可伪造**（Geetest 需真实交互） | 属配额任务范围（`docs/SPOOF-QUOTA.md`）。spoof 只负责让奖励 POST 同时带上有效设备证据 token。 |

### 2.1 服务端签发 vs 客户端可伪造（速查）

| 类别 | 字段 |
|---|---|
| **服务端签发，不可伪造** | `loomy_web_session`；`model-session.session`；登录 `requestId`/`code`/`completionToken`；`device-evidence` 的 `requestId`/`launch_ticket`/`completionToken`/`deviceToken`；`model-session.deviceId`（值由服务端给）；`verificationId`、Geetest 材料；`x-trace-id` 等响应侧值 |
| **客户端生成，可伪造/可自选** | `MachineGuid` 派生的 `machineDeviceId`（登录 `deviceId`）；`~/.loomy/device-id` / `X-Loomy-Device-ID`；`X-Loomy-Client` 版本；`X-Loomy-Kernel`；`X-Loomy-Request-Id`；`ChatId/TurnId/MsgId`；`traceparent` 与 2.0.2 `mark`（可计算）；PKCE `state/codeVerifier/codeChallenge`；证据 `codeVerifier/codeChallenge`；`X-Loomy-Risk-Authorized` 常量；安装归因 `channel/visitedId`（客户端读文件后可选发送）；UA 与 Chromium 头；浏览器 profile 选择 |
| **传输层/网络事实，插件内不可伪造** | TLS ClientHello（JA3/JA4）、ALPN/HTTP 版本与帧指纹、头顺序/大小写（Bun fetch 自动排序）、本机真实 IP |

> 关键提醒：`X-Loomy-Device-Token`、`X-Loomy-Risk-Authorized`、登录/证据流程里的 `requestId/codeVerifier/launch_ticket` 常被误解为「客户端字段」；实际除 `codeVerifier/codeChallenge` 外都源自服务端。伪造它们不会通过服务端校验，只会制造异常请求。

---

## 3. 关键机制详解（含服务端绑定假设）

### 3.1 机器身份：登录 `deviceId`（2AD @1607482–@1608580；M3 @245044）

```text
Windows: reg.exe query HKLM\SOFTWARE\Microsoft\Cryptography /v MachineGuid /reg:64
         → MachineGuid\s+REG_SZ\s+([0-9a-f-]{36})
macOS:   ioreg -rd1 -c IOPlatformExpertDevice → "IOPlatformUUID" = "<uuid>"
machineDeviceId = "desktop-machine-" + sha256("loomy-device:" + guid).hex.slice(0,32)
```

- 桌面端 `machineDeviceId`（`Wz`）与插件 `machine-id.mjs` 算法一致；插件实现会先把 GUID `.trim().toLowerCase()`（2.0.2 桌面端对 `trim()` 后的原始串做 hash，不额外 lowercase；Windows MachineGuid 常规为小写，所以实际等价。若你的机器 GUID 含大写，插件派生会与桌面端不同——spoof 用自选小写 GUID，天然避开此差异）。
- `LOOMY_MACHINE_ID_DISABLED === "true"` 时桌面端直接返回 `""`；插件 `machine-id.mjs:38` 同样处理。
- 登录请求会依次尝试 `[deviceId+attribution, deviceId, attribution+base, base(含 deviceEvidence), 去掉 deviceEvidence]`（M3 @245044；插件 `workspace.mjs:289–300` 顺序略有差异但同样覆盖这些组合），只有 400 `INVALID_REQUEST` 才回退。因此伪造的 `deviceId` 若不合服务端口味，最坏会掉到不带 `deviceId` 的请求（= 丢失机器身份伪造）。spoof 生成的值必然匹配桌面端自己的正则，通常会被接受。
- 登录 `requests` 响应中的 `deviceEvidence.requestId` 等于登录 `requestId` 时才被采用（M3 @246011；插件 `workspace.mjs:356–363`）；它只是「登录种子」的引用，不等于已经拿到 token。

**服务端可能的绑定（假设）**：登录时记录的 `deviceId`（机器级）可能与该账号的「安装设备」绑定，并用于：登录风控、账号设备列表/异常登录提示、按设备限频、以及与 `X-Loomy-Device-ID`/证据 token 的交叉比对。客户端代码里**看不到**服务端如何使用它。**局限**：无论怎么换 machineDeviceId，账号本身（Cookie/手机号）不变，账号侧配额/限频未必重置；若服务端按手机号或账号图谱归并，换机器 ID 无效。

### 3.2 应用设备身份：`device-id` 与 `X-Loomy-Device-ID`（2AD @1609716；M3 @451700–@452103、@469605–@470005）

- `DeviceIdStore`：文件 `~/.loomy/device-id`，内容 `desktop-<uuid>\n`；读到的值用 `iS`（即 M3 的 `Rh`/`mU`，`^[A-Za-z0-9][A-Za-z0-9._~-]{0,63}$`）校验，不合法/读不到就重新生成并原子写入（临时文件 + rename，0600）。当前本机真实值：`desktop-d677a48a-95ca-443c-8e88-ddd79f251bac`（44 字符）。
- `~/.loomy` 是 Electron `userData`：`userDirectories`（2AD @1953168）给出 `path.join(home, ".loomy")`，`setPath("userData", …)`（@2262245），`DeviceIdStore` 以 `getPath("userData")` 为目录（@2272139）。
- 凭据解析（M3 @469605–@470005）：
  ```text
  model-session 响应 → validateCredential:
    deviceId = response.deviceId ?? response.loomyId ?? response.loomy_id  (Rh 校验)
  credentials():
    deviceId = credential.deviceId || Rh(await deviceIdStore.get())
  ```
  即**服务端下发优先，本地 `~/.loomy/device-id` 兜底**；`DeviceIdStore.get()` 在文件缺失时会兜底生成，所以桌面端通常总有 deviceId（provider header 仅在该值通过 `mU` 正则时添加）。
- provider headers（M3 @451700–@452103）：`X-Loomy-Device-ID` 仅当 `deviceId ?? loomyId ?? loomy_id` 通过正则时添加；chat/images/search/title/feed/memory/kb 等走 provider headers 的路径带，**videos 创建/查询不带**（client-surface-audit §2.2；插件 `proxy.mjs:113–136` 已按此实现）。
- 捕获的真实 chat 请求头里：`X-Loomy-Device-ID: desktop-d677a48a-95ca-443c-8e88-ddd79f251bac`（= `~/.loomy/device-id`；RE §7/§10）。

**与插件现有实现的差异**：插件 `store.resolveDeviceId` 优先级是 `auth.deviceId`（`model-session` 下发）> `~/.loomy/device-id` > `stableDeviceId(userId)`（`sha256("loomy-desktop-device:"+id)` 截取成 `desktop-xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx` 形态，**不是随机 UUID**）。spoof 启用时必须放在这三者之前，否则会被真实 `~/.loomy/device-id` 或服务端下发的 deviceId 覆盖。

**服务端可能的绑定（假设）**：`X-Loomy-Device-ID` 可能用于账号↔设备关联、设备级限频、与登录机器 ID/证据 token 的一致性检查。**局限**：服务端若把注册/登录时的机器 ID 绑到账号，仅改请求头里的 deviceId 可能造成「登录设备与请求设备不一致」；最稳的做法是登录（machineDeviceId）与账号 profile（deviceId）来自同一 spoof profile（见 §5.2）。

### 3.3 设备证据流程与 token

- 常量（M3 @249549）：`consentVersion = tencent-h5-20261125-v2`；SDK 白名单 `2.10.0-201000-700609B5173DE3D4-20261125143138`、`2.5.2-200502-CD3FB30D7BE45EF4-20251215174550`；`requestId/launch_ticket/codeVerifier/completionToken` 均 43 位 `[\w-]`；`deviceToken` 1–16384 可打印 ASCII。
- 客户端缓存 identity（M3 @252351）：`${baseUrl}:${userId}:${generation}:${DR}:${UR}`。**不含 deviceId**——意味着桌面端本身不把证据 token 与 `X-Loomy-Device-ID` 在客户端层绑定；但服务端在签发时知道本次证据请求的账号（Cookie）与证据页提交的 TDID 环境，可能自行绑定。桌面端 token 只在主进程内存，不落盘。
- 流程：`requests {silent:true}` → `openUrl`（浏览器打开证据页，自动/交互同意后提交）→ 每 2s `result {requestId, codeVerifier}` → `delivered {deviceToken, completionToken, consentVersion, sdkVersion, remainingMs}` → `complete`。`remainingMs ≤ 1680s`；同一 token 反复续期不能延长旧 deadline（`ages`，deep-dive §1.4）。登录种子（`device-evidence.requestId === 登录 requestId`）走 `acceptLogin`：不新发 `requests`、不开浏览器，直接用登录 PKCE `verifier` 轮询 `result`，login 模式超时 120s（M3 @257423；插件 `evidence.mjs:388–397`）。
- 真实 silent 实验（deep-dive §2.3/§2.4）：`requests {silent:true}` + 无头 Chrome 打开 `openUrl`、**不注入任何 Cookie、不点击**，约 4.3–7.7s `delivered`；token 前缀 `v2:`，长度 287/311，`remainingMs ≈ 1673–1676s`。证据页自己提交设备资料，目标账号由证据请求的 Cookie/`launch_ticket` 决定。
- 登录种子探针（login-seed-probe §0/§4/§6）：未完成登录/未经过授权页 `open` 的登录 requestId 去轮询 `result` → 409 `DEVICE_EVIDENCE_EXPIRED`（不是 `waiting`）；授权页在 `phase="authorized"` 时通过网页侧 `/api/auth/desktop/device-evidence/{open,finish,status}` 驱动腾讯图灵盾采集，未勾选同意则 `finish skipped`。所以「登录后自动拿到 token」只在授权页确实采集时成立，不能当主路径。
- 发送范围：`createWorkspaceFetch`（M3 @449119）只对 `fU` 奖励 POST 调 `headersForGrant()` 并带两证据头（同时保留 `X-Loomy-Reward-Verification`）；`createCoreFetch`（M3 @455452）只对 POST 且命中 `gU`（M3 @454982）带 `evidence.headers()`（缓存、不等待）并 `noteExecution()`（触发后台 silent 续期）；非白名单请求删除证据头。插件 `proxy.mjs:491–515`、`evidence.mjs:329–343` 已按此实现。

**服务端可能的绑定（假设）**：
- token 与**账号**绑定（高置信）：`device-evidence` 请求携带账号 Cookie，奖励 POST 也带同一账号 Cookie；跨账号提交大概率直接失败或触发风控。
- token 与**采集时环境**（腾讯 TDID 指纹/浏览器 profile）绑定（中-高）：签发时记录；使用时的请求来自 Bun/Node，没有浏览器指纹，所以服务端大概率只校验 token 本身（签名/过期/账号），而不是在使用时重新验证指纹。但 token 的**风险评分**可能与采集环境质量相关（无头 Chrome vs 桌面隐藏窗口；deep-dive §6）。
- token 与 `X-Loomy-Device-ID` 的绑定（未知）：桌面端客户端不绑定，但服务端可能按账号+设备历史检查。
- token 有效期：TTL ≤ 1680s，桌面端 `deadline = min(now + remainingMs - elapsed - 1s, ages 旧 deadline)`；同 token 续期不延长。过期后必须重新走 silent 采集。

### 3.4 登录/授权页与安装归因

- 桌面登录顺序（M3 @245044–@246011；插件 `workspace.mjs:257–373`）：`requests`（机器 deviceId + 可选归因 + `deviceEvidence:{version:1}`）→ 打开 `authorizeUrl` → 用户在网页登录/授权 → 回调 `loomy-desktop://auth/callback?...` → `token` 换 Cookie（及可选 43 位 `completionToken`）→ 若 token 带 `completionToken` 则 `complete`（插件 `workspace.mjs:434–482`）→ 若 `deviceEvidenceRequestId` 存在则后台 `acceptLogin` 轮询。
- `/api/auth/desktop/complete` 探针（login-seed-probe §5）：服务端参数层只校验 `requestId` 为 43 位 base64url；伪造 43 位 requestId → 409 `DESKTOP_LOGIN_EXPIRED`；长度/字符非法 → 400 `INVALID_REQUEST`；`codeVerifier`/`completionToken` 形状由客户端检查。不存在「伪造 complete 拿到登录」的路径。
- 安装归因（2AD @1604024–@1605200；插件 `attribution.mjs`）：Windows marker `%ProgramData%\Loomy\installer-filename-v2`；文件名正则 `^Loomy-Setup-CH-([A-Za-z0-9_]{1,128})-VID-([A-Za-z0-9_-]{1,128})(?:[ _-]?\(\d+\))?\.exe$`（忽略大小写）；安装目录必须等于 `Loomy.exe` 目录；macOS `~/Downloads` 最新 7 天内 `Loomy-CH-<ch>-VID-<vid>.dmg`。普通直装 marker 无 CH/VID → 桌面/插件都返回 null（本机实测 `attributionUsed:false`）。
- **推断**：安装归因是渠道/拉新字段，服务端是否校验 marker 来源无法从客户端得知；伪造它几乎不改变配额/身份隔离，默认关闭。

### 3.5 头、UA 与传输层

- 工作区/登录/设备证据/模型目录：Electron `session.fetch`（Chromium 栈）→ UA `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Loomy/2.0.2 Chrome/144.0.7559.236 Electron/40.8.2 Safari/537.36`，`Accept-Encoding: gzip, deflate, br, zstd`，`Accept-Language: zh-CN`，`Sec-Fetch-Site: none / Mode: no-cors / Dest: empty`（`desktop-headers.mjs:1–39`；RE §7）。`X-Loomy-Client: loomy-desktop/2.0.2`（marked，M3 @462187）。
- 模型请求（chat/images/videos）：主进程 Node fetch（undici）→ `user-agent: node`，`accept: */*`，`accept-language: *`，`sec-fetch-mode: cors`，`accept-encoding: gzip, deflate`；`X-Loomy-Kernel: pi/1.4.0`、`X-Loomy-Request-Id: <uuid>`、`traceparent`（含 mark）、`ChatId/TurnId/MsgId`、`X-Loomy-Device-ID`（chat/images/search 等）、证据头（仅 POST+gU）（RE §7；client-surface-audit §2.2；插件 `proxy.mjs:94–144`）。
- 真实抓包（RE §10）：chat 带 `X-Loomy-Device-ID`、`X-Loomy-Device-Token`、`X-Loomy-Risk-Authorized: true`、`X-Loomy-Kernel`、`X-Loomy-Request-Id`、traceparent；不带 `token` 头（插件当前 `proxy.mjs:111–112` 也仅发 `Authorization: Bearer`，不属身份面）。
- 传输层：模型请求可用 Node sidecar 对齐 JA3 `d67b0948…`/JA4 `t13d5212h1_…`/HTTP/1.1；工作区 Bun fetch ≠ Chromium h2，纯 Bun 不能改 ClientHello 或头序（`transport-fidelity-audit.md` §0–§1）。**UA 伪造无法改变 TLS 指纹**。
- 证据浏览器：`createDeviceEvidenceWindow`（2AD @1614473/@1614676）新建 `BrowserWindow({ show:false, webPreferences:{ partition:"loomy-device-evidence", sandbox:true, contextIsolation:true, nodeIntegration:false, devTools:false, backgroundThrottling:false } })`（无 `persist:` → 内存态、应用退出清空、与主会话 Cookie 隔离）；网络白名单 `base origin + https://browsertdidticket.m.qq.com + https://gatherer.m.qq.com`（+data/blob）；窗口 30s 超时、禁止 window.open/webview/权限/下载。插件 `evidence-window.mjs` 近似实现：无头 Chrome、不注入 Cookie、当前每次 `mkdtemp`（:49）——spoof 模块提供固定 per-profile 目录 helper，Lead 改为传入 `--user-data-dir`。

---

## 4. 服务端绑定假设与验证清单（黑盒，全部未验证）

| 假设 | 内容 | 置信度 | 对伪造的含义 | 如何低成本验证（供 Lead 决策） |
|---|---|---|---|---|
| H1 | 登录机器 `deviceId` 被记录为该账号的安装设备，用于风控/设备列表 | 中 | 换 machineDeviceId 可能改变账号的「设备画像」，但不改变账号配额 | 新登录请求本身可带不同 deviceId（免费）；观察是否出现设备/风控提示；需真实登录，未做 |
| H2 | 服务端校验 `X-Loomy-Device-ID` 必须等于 `model-session` 下发值，或与证据 token 一致 | 低-中 | 若成立，spoof 强制覆盖 deviceId 会被标记；需在启用 spoof 前评估 | 真实账号用同一 session 发两次 chat（一次原值、一次假值）对比是否 200/扣分；会花积分，本轮未做；先看 `model-session` 响应是否带 `deviceId` |
| H3 | `deviceToken` 绑定签发时的账号 | 高 | **禁止跨账号复用 token**；同账号同身份可复用至 TTL | 用 A 账号 token 调 B 账号奖励 POST（会触发风控/浪费奖励机会，不建议做） |
| H4 | `deviceToken` 与采集时浏览器/TDID 环境绑定（评分层面） | 中-高 | 新身份要用新证据 profile 重新采集；token 只在签发身份内复用 | 对比无头 vs 隐藏窗口采集的 token 在后续请求中的拒绝率/验证触发率；未做 |
| H5 | `deviceToken` 在**使用时**校验 `X-Loomy-Device-ID` 一致性 | 未知 | 轮换 deviceId 后旧 token 应作废（spoof 默认清除） | 同账号同 token 换 deviceId 头重放签到/奖励（会消耗每日机会，谨慎） |
| H6 | `X-Loomy-Client` 版本需与 `mark`/traceparent 版本配套校验 | 低-中 | 不要把 `appVersion` 改成 2.0.3 却仍发 2.0.2 mark；默认保持 2.0.2 | 历史真实证据：无 mark 的插件 chat 也 200，说明 mark 非硬门槛；但一致性未知 |
| H7 | 安装归因 `channel/visitedId` 会被校验是否来自真实安装器 | 未知 | 伪造归因收益低，默认不做 | 发送任意 channel/visitedId 看登录是否被接受；未做 |
| H8 | 多账号/多身份通过 IP、设备指纹、行为、账号图谱关联并限额/封禁 | 中-高（行业常态） | 仅换 deviceId/machineId 不保证不被关联；需要独立出口 IP + 独立证据 profile + 低并发 + 不同行为 | 需长期 A/B 实测；本任务范围外 |
| H9 | 配额/限频主要绑定账号（而非设备） | 高 | 身份轮换≠配额重置；多账号才是「配额农场」的前提 | 配额任务（`docs/SPOOF-QUOTA.md`）验证 |

> 本轮任务边界：不做真实网络请求、不花积分、不动 `~/.config/magpie`；因此以上全部为「黑盒待验证」而非结论。

---

## 5. 多身份方案

### 5.1 身份维度与隔离层级

| 层 | 内容 | 由谁管理 | 轮换后影响 |
|---|---|---|---|
| A. 机器身份 | `machineGuid` → `machineDeviceId`（登录 `deviceId`） | spoof profile（`login` 槽或账号 profile） | 后续登录/重登时机器标识变化；已登录的 Cookie/session 不变 |
| B. 应用设备身份 | `deviceId`（`desktop-<uuid>`，`X-Loomy-Device-ID`） | 同一 profile | 之后所有带 Device-ID 的请求换值；与旧证据 token 的一致性我们主动作废 |
| C. 指纹/版本 | `appVersion`/`chromiumVersion`/`electronVersion`/`platform`/`acceptLanguage`（→ UA、`X-Loomy-Client` 头） | 同一 profile | 全通道头一致变化；**不改 TLS**；默认用 2.0.2 常量，非必要不改 |
| D. 证据浏览器环境 | 无头/隐藏 Chromium 的 profile 目录（`--user-data-dir`） + 无 Cookie + 证据页 TDID 采集 | profile + generation 对应目录 | 换目录 = 新浏览器存储/指纹；旧 token 清除，需重新采集 |
| E. 证据 token | deviceToken + expiresAt + consentVersion + sdkVersion | profile.deviceToken（可通过 injection 持久化） | 轮换自动清空；仅同账号同 generation 可读 |
| F. 账号凭据 | Cookie / model-session / 登录 code | 插件账号库（不在 spoof 范围） | 身份伪造不触碰；绝不跨账号共用 |
| G. 网络出口 | IP | 外部（代理/网络） | spoof 不处理；多账号关联的最大残余信号 |

### 5.2 推荐流程

**流程 1（推荐，新账号登录：每账号一套完整身份）**
1. `const loginKey = newSpoofLoginKey()`（生成 `login-<uuid>`，不落盘）。
2. 登录前：`const deviceId = spoofedMachineDeviceId(env, { loginKey })`（或 `spoofLoginMachineDeviceId({ loginKey, env })`），把该值作为 `startDesktopLogin({ deviceId, ... })` 的机器设备 ID。若无法改 `startDesktopLogin` 调用，则用 `readMachineDeviceId` 里的 `spoofedMachineDeviceId(env)` 默认 `login` 槽（多账号共享同一机器身份，隔离弱一些）。
3. 登录/换取 Cookie 成功、拿到 `auth.userId` 后：`adoptSpoofIdentity(loginKey, auth.userId, { env, consumeSource: true })` —— 把登录槽的 `machineGuid/machineDeviceId/deviceId` 复制成账号 profile（token 不复制），并删除登录槽。这样该账号的「登录机器身份」与「请求头设备身份」来自同一 profile。
4. 发请求：`store.resolveDeviceId` 里 `spoofedDeviceId(auth, env)` 返回账号 profile 的 `deviceId`；证据采集用 `prepareEvidenceProfileDir(auth.userId, { env })` 作为浏览器 `--user-data-dir`；奖励/模型 POST 用 `getSpoofEvidenceHeaders(auth, { env })` 或 EvidenceManager 正常 silent 流程。
5. 若已拿到/想复用 token：`injectSpoofDeviceToken(auth.userId, { deviceToken, remainingMs }, { env })`（TTL ≤1680s，绑定当前 generation/deviceId）。

**流程 2（已知账号重登/多 slot）**
- 知道账号 key 时，直接用 `loginKey = auth.userId`（或 `auth.spoofKey` 槽名）调用 `spoofLoginMachineDeviceId({ loginKey: key })`，不新建槽；之后 `resolveSpoofDeviceId(auth)` 用同一个 key（若用槽名，需在 auth 上带 `spoofKey`），保证登录与请求一致。

**流程 3（Cookie 粘贴，无登录请求）**
- 机器身份不参与这次登录；只需账号 profile（首次 `spoofedDeviceId(auth, env)` 自动创建）与证据 profile 目录。适合已有官方网页登录态的用户。

**轮换**（`rotateSpoofIdentity(userId)`）：
- `machineGuid/machineDeviceId/deviceId` 全部换新、`generation+1`、`rotationCount+1`、`rotatedAt` 更新、`createdAt` 保留；
- 自动清除 `deviceToken`、删除旧 generation 的证据浏览器目录、保留新目录名（首次 `prepareEvidenceProfileDir` 时创建）；
- 调用方应同时 `evidence.invalidate({ refresh: true })` 清空 EvidenceManager 内存缓存（spoof 无法直接改 `evidence.mjs`，由 Lead 接线）；
- 是否需要在轮换后重新登录以让服务端更新账号↔机器绑定：未知（H1）；本模块只保证客户端侧一致。

**不建议**：
- 同一账号在同一时刻混用真实 `~/.loomy/device-id` 与 spoof deviceId（头不一致）；
- 多个账号共用默认 `login` 槽做新登录（machineDeviceId 会相同；请用流程 1 的登录槽+adopt，或流程 2 的账号 key）；
- 轮换 deviceId 后继续用旧 token（本模块已自动失效）；
- 让 UA 版本与 `X-Loomy-Client`/mark 版本互相矛盾。

### 5.3 证据 token 复用边界（明确规则）

| 场景 | 是否可复用 | 依据 / 说明 |
|---|---|---|
| 同账号 + 同 spoof profile + 同 generation + `now < expiresAt`，多次请求 | **可**（与桌面端一致：token 缓存到 deadline，期间复用于 gU/fU POST） | 桌面 `headers()` 只检查 identity/deadline；token 是 bearer 凭证而非一次性 |
| 同账号，但已 `rotateSpoofIdentity` | **不**（本模块自动清空；`getSpoofDeviceToken` 返回 null） | token 记录绑定旧 `generation` + 旧 `deviceId`；服务端是否仍接受未知（H5），按最保守处理 |
| 跨账号（A 的 token 给 B 用） | **禁止** | 服务端签发时绑定 A 的账号 Cookie；B 提交大概率失败/触发风控（H3）。spoof 文件按 key 哈希隔离，B 读不到 A 的 token |
| 登录种子 `acceptLogin` 的 `requestId` + `codeVerifier` | 只能用于**同一次登录**的 `result` 轮询；不重新 `requests`、不开浏览器 | login-seed-probe §3/§4：未经过授权页 open 的种子直接 409 `DEVICE_EVIDENCE_EXPIRED`；用别的 requestId/verifier 不匹配 |
| `requestId`/`launch_ticket`/`completionToken` | 一次性，按证据流程 | 终态（completed/skipped/failed/cancelled/expired）后不可复用；`launch_ticket` 只出现在 openUrl hash |
| 过期的 deviceToken（`now ≥ expiresAt` 或 `remainingMs > 1680s` 被篡改） | 不可（`getSpoofDeviceToken` 返回 null） | 与桌面端 TTL 上限一致 |
| 同一 token 想「续期」 | 不允许延长旧 deadline | 桌面端 `ages` 记录 `sha256(token)` 的旧 deadline，重复 delivered 同 token 不能延寿（deep-dive §1.4） |

> 安全建议：spoof profile 文件含 `machineGuid` 与（若注入）明文 `deviceToken`，权限 0600；不要打日志。若不想落盘 token，可只用 EvidenceManager 的 silent 流程不调用 `injectSpoofDeviceToken`（或注入后尽快 `clearSpoofDeviceToken`）。

---

## 6. `spoof.mjs` 实现与 API

文件：`magpie-loomy-desktop/src/spoof.mjs`（零第三方依赖；只 `node:crypto`/`node:fs`/`node:os`/`node:path` + `./constants.mjs`；同步文件 IO，单进程内无并发竞态；不发起网络请求）。

### 6.1 落盘布局

```text
<spoof root>                      # 默认 <LOOMY_DESKTOP_DATA 或 ~/.config/magpie/loomy-desktop>/spoof
  profiles/<sha256(profileId)>.json   # 每账号/登录槽一个 profile，0600；原子写（tmp+rename）
  evidence-browser/<sha256(key)[:16]>-g<generation>/   # 证据浏览器 --user-data-dir
```

profile JSON 示例：

```json
{
  "version": 1,
  "profileId": "user-123",
  "machineGuid": "6f1c2c7e-6a0b-4b3f-9f4a-0d5c7e2a9b11",
  "machineDeviceId": "desktop-machine-<32 hex>",
  "deviceId": "desktop-<uuid>",
  "platform": "win32",
  "appVersion": "2.0.2",
  "chromiumVersion": "144.0.7559.236",
  "electronVersion": "40.8.2",
  "acceptLanguage": "zh-CN",
  "generation": 1,
  "rotationCount": 0,
  "createdAt": "2026-12-22T05:00:00.000Z",
  "updatedAt": "2026-12-22T05:00:00.000Z",
  "rotatedAt": null,
  "deviceToken": null
}
```

`deviceToken`（注入后）：`{ deviceToken, expiresAt, consentVersion, sdkVersion, deviceId, generation, injectedAt }`。

### 6.2 环境变量

| 变量 | 默认 | 说明 |
|---|---|---|
| `LOOMY_SPOOF` | 未设置（关） | `1/true/yes/on` 启用；关闭时所有「接线用」getter/prepare/evidence-tag 返回空值/null，不创建任何文件；显式生命周期 API（ensure/read/rotate/inject…）仍可用 |
| `LOOMY_SPOOF_RESET` | 未设置 | `1/true/yes/on/all/*` → 清空全部 profiles + evidence-browser；其它非空值 → 当作 profileId 只清该身份；每 `(root, value)` 每进程只执行一次（`_internal.resetEnvResetState()` 可重新武装） |
| `LOOMY_SPOOF_DIR` | `$LOOMY_DESKTOP_DATA/spoof` 或 `~/.config/magpie/loomy-desktop/spoof` | spoof 根目录；测试用临时目录 |
| `LOOMY_SPOOF_LOGIN_KEY` | `login` | 默认登录槽 key（`spoofedMachineDeviceId(env)` / `spoofLoginMachineDeviceId()` 使用） |
| `LOOMY_SPOOF_APP_VERSION` | `2.0.2` | 覆盖 profile 的 appVersion（→ `X-Loomy-Client`）；非法值回退默认 |
| `LOOMY_SPOOF_CHROMIUM_VERSION` | `144.0.7559.236` | 覆盖 UA 里的 Chrome 版本 |
| `LOOMY_SPOOF_ELECTRON_VERSION` | `40.8.2` | 覆盖 UA 里的 Electron 版本 |
| `LOOMY_SPOOF_PLATFORM` | `process.platform` | `win32`/`darwin`/`linux`；决定 UA 平台段 |
| `LOOMY_SPOOF_LANG` | `zh-CN` | Chromium 头的 `Accept-Language` |
| `LOOMY_MACHINE_ID_DISABLED` | 未设置 | `true` 时 `spoofLoginMachineDeviceId`/`spoofedMachineDeviceId` 返回 `''`（与桌面端语义一致） |
| `LOOMY_DESKTOP_DATA` | — | 与 `store.pluginDataDir` 一致；spoof 默认放在其 `spoof/` 子目录 |

`LOOMY_SPOOF=0` 时回退路径：`spoofedDeviceId` → `''`（`store.resolveDeviceId` 继续原优先级）；`spoofedMachineDeviceId` → `''`（`machine-id.readMachineDeviceId` 继续读真实 MachineGuid）；`prepareEvidenceProfileDir` → `''`（Lead 回退现有临时 profile）；证据头 → `{}`；指纹 helper → `null/''/{}`。

### 6.3 导出 API 清单

**开关 / 常量 / 错误**
- `isSpoofEnabled(env = process.env)`、别名 `spoofEnabled`
- `SPOOF_PROFILE_VERSION`、`SPOOF_LOGIN_KEY`、`SPOOF_ENV_FLAG`、`SPOOF_RESET_FLAG`、`SPOOF_DIR_FLAG`、`SPOOF_LOGIN_KEY_FLAG`
- `SpoofError`（`code`：`SPOOF_PROFILE_ID_REQUIRED`、`SPOOF_INVALID_MACHINE_GUID`、`SPOOF_INVALID_DEVICE_ID`、`SPOOF_PERSIST_FAILED`、`SPOOF_TOKEN_INVALID`、`SPOOF_TOKEN_TTL_REQUIRED`、`SPOOF_TOKEN_EXPIRED`、`SPOOF_TOKEN_CONSENT_INVALID`、`SPOOF_TOKEN_SDK_INVALID`）

**身份生命周期（显式，不受开关限制）**
- `createSpoofProfile(profileId, options?)` → 纯创建 profile（不写盘）；`options.machineGuid/deviceId` 可覆盖
- `validateSpoofProfile(profile, expectedProfileId?)` → `{ ok, errors[] }`
- `readSpoofProfile(profileId, options?)` → profile | null（损坏/篡改/不匹配返回 null；应用 env reset）
- `ensureSpoofProfile(profileId, options?)` → profile（读或创建并持久化）
- `activeSpoofProfile(profileIdOrAuth, options?)` → 受开关控制：开启时 ensure，关闭返回 null
- `rotateSpoofIdentity(profileId, options?)` → 新 profile（gen+1、清 token、清旧证据目录）
- `adoptSpoofIdentity(sourceProfileId, targetProfileId, options?)` → 登录槽 → 账号复制身份；target 已存在则不覆盖；`consumeSource:true` 删除 source
- `listSpoofIdentities(options?)` → 摘要数组（`profileId, deviceId, machineDeviceId, generation, platform, appVersion, createdAt, rotatedAt, hasDeviceToken, tokenExpiresAt`）
- `deleteSpoofIdentity(profileId, options?)`、`resetSpoofStore(options?)` → `{ root, removedProfiles }`

**派生 / 生成**
- `deriveMachineDeviceId(machineGuid)` → `desktop-machine-<32 hex>` 或 `''`（与 `machine-id.mjs` 完全一致）
- `generateSpoofMachineGuid()` → UUID v4 小写；`generateSpoofDeviceId()` → `desktop-<uuid>`；`newSpoofLoginKey()` → `login-<uuid>`

**接线入口（受 `LOOMY_SPOOF` 控制，关闭返回 `''`/原对象）**
- `spoofedDeviceId(auth, env = process.env, options?)` → **Lead 约定①**：`store.resolveDeviceId(auth)` 的首个判断
- `spoofedMachineDeviceId(env = process.env, options?)` → **Lead 约定②**：`readMachineDeviceId()` 的首个判断；`options.loginKey` 可指定登录槽
- `resolveSpoofDeviceId(auth, options?)`（opts 形式，含 `spoofKey > userId > accountId`）
- `applySpoofToAuth(auth, options?)` → 返回覆盖 `deviceId` 的 auth 副本
- `spoofDeviceId(target, options?)`、`spoofMachineDeviceId(target, options?)`、`spoofLoginMachineDeviceId(options?)`
- `profileKeyOf(target)` → `spoofKey > userId > accountId > profileId`
- `spoofGeneration(target, options?)`、`spoofIdentityTag(target, options?)` → `spoof:<profileId>:g<generation>:<deviceId>`（供 EvidenceManager identity 绑定）

**指纹一致性**
- `userAgentForProfile(profile)`、`clientHeaderForProfile(profile)`、`fingerprintForProfile(profile)`（纯函数）
- `spoofFingerprint(target, options?)` → 快照或 null
- `spoofUserAgent(target, options?)`、`spoofClientHeader(target, options?)`、`spoofChromiumHeaders(target, extra = {}, options?)`（关闭返回 `{}`）
- 默认 profile 的 UA 与 `desktop-headers.desktopUserAgent()` 逐字节一致（单测已断言）；`X-Loomy-Client` 与 `CLIENT_HEADER` 一致

**证据浏览器隔离**
- `evidenceProfileDir(target, options?)` → 纯路径（按已有 profile 的 generation；没有 profile 时 `-g0`；不创建目录、不落盘 profile）
- `prepareEvidenceProfileDir(target, options?)` → 受开关控制：ensure profile + `mkdir -p` 专用目录，返回路径；关闭返回 `''`
- `cleanEvidenceProfileDirs(target, options?)` → 删除该 key 的全部 generation 目录，返回数量

**deviceToken 注入/复用**
- `injectSpoofDeviceToken(profileId, tokenInput, options?)`：
  - `tokenInput`：字符串或 `{ deviceToken|token, remainingMs?|ttlMs?|expiresAt?, consentVersion?, sdkVersion? }`；**必须给 TTL 之一**；TTL 上限 `EVIDENCE_MAX_TTL_MS=1680000`；consentVersion 必须为 `tencent-h5-20261125-v2`；sdkVersion 必须在白名单；token 1..16384 可打印 ASCII；非法输入在写盘前抛 `SpoofError`
  - 绑定当前 `generation` + `deviceId`，写入 profile.deviceToken；返回记录
- `getSpoofDeviceToken(target, options?)` → 受开关控制；有效且绑定一致时返回 `{ deviceToken, expiresAt, remainingMs, consentVersion, sdkVersion, profileId, deviceId, generation }`，否则 null
- `getSpoofEvidenceHeaders(target, options?)` → 受开关控制；`{ 'X-Loomy-Device-Token': token, 'X-Loomy-Risk-Authorized': 'true' }` 或 `{}`
- `clearSpoofDeviceToken(profileId, options?)` → boolean

`options` 通用字段：`{ dir?, env?, now? (number|() => number), home?, platform?, appVersion?, chromiumVersion?, electronVersion?, acceptLanguage?, machineGuid?, deviceId?, loginKey?, consumeSource?, consentVersion?, sdkVersion? }`——注意 `loginKey` 只在 `spoofLoginMachineDeviceId`/`spoofedMachineDeviceId(env, options)` 生效；`consumeSource` 只在 `adoptSpoofIdentity` 生效。

`_internal`：测试辅助（`appliedResets`、`resetEnvResetState`、`resolveSpoofRoot`、`hashKey`、`profileFileOf`、`evidenceDirNameOf`、`validTokenOf`、`nowMsOf`）。

### 6.4 开关/行为边界速查

| 调用 | `LOOMY_SPOOF=0` | `LOOMY_SPOOF=1` |
|---|---|---|
| `spoofedDeviceId(auth, env)` | `''`（不落盘） | 账号 profile 的 `desktop-<uuid>`（首次创建并持久化） |
| `spoofedMachineDeviceId(env)` | `''`（不落盘） | 登录槽 profile 的 `desktop-machine-…`（`LOOMY_MACHINE_ID_DISABLED=true` 时为 `''`） |
| `spoofUserAgent` / `spoofChromiumHeaders` | `''` / `{}` | profile UA / 完整 Chromium 头（可选 extra） |
| `prepareEvidenceProfileDir` | `''` | 专用目录路径（已创建） |
| `getSpoofDeviceToken` / `getSpoofEvidenceHeaders` | `null` / `{}` | 有效 token 记录 / 两证据头 |
| `read/ensure/rotate/list/delete/inject/clear` | 正常工作（显式管理 API） | 正常工作 |
| `evidenceProfileDir` | 返回计算路径（不创建） | 同左 |

---

## 7. 接线指南（共享文件由 Lead 修改；本任务只交付 spoof.mjs/spoof.test.mjs/本文档）

> **接线现状（2026-12-22 12:36 快照）**：Lead 已完成主要接线——`store.mjs`（`spoofedDeviceId`）、`machine-id.mjs`（`spoofedMachineDeviceId`）、`desktop-headers.mjs`/`workspace.mjs`/`session.mjs`/`models.mjs`（按 `spoofKey` 生成 UA 与 `X-Loomy-Client`）、`proxy.mjs`（`spoofClientHeader`）、`evidence.mjs`（`identity` 加 `spoofIdentityTag`、`headers()` 空缓存/过期时回退 `getSpoofEvidenceHeaders`、silent 用 `prepareEvidenceProfileDir` + `spoofUserAgent`）、`evidence-window.mjs`（`profileDir`/`userAgent`/`keepProfile`）、`index.mjs`（`clientFor` 传 `spoofKey`）。全量单测（含本模块）128 pass / 0 fail。
> 仍为可选项、尚未见接线的有：① 登录槽 `newSpoofLoginKey()` + `adoptSpoofIdentity()`（默认 `login` 槽可工作，但多账号登录共享同一机器 ID）；② 采集 delivered 后 `injectSpoofDeviceToken()` 写回（跨进程复用 token；当前只靠 `headers()` 的 fallback 读取已注入 token）；③ `rotateSpoofIdentity()` 的 UI/CLI 入口（调用后需 `evidence.invalidate({ refresh: true })`）。
> 下面给出每个点的等价实现说明，便于核对与后续维护。

### 7.1 `src/store.mjs` — `resolveDeviceId(auth)`（约定①）

```js
import { spoofedDeviceId } from './spoof.mjs'

export function resolveDeviceId(auth) {
  const spoofed = spoofedDeviceId(auth, process.env)
  if (spoofed) return spoofed
  // ↓ 原逻辑：auth.deviceId（model-session 下发）> ~/.loomy/device-id > stableDeviceId(userId)
  const given = typeof auth?.deviceId === 'string' ? auth.deviceId.trim() : ''
  if (/^[A-Za-z0-9][A-Za-z0-9._~-]{0,63}$/.test(given)) return given
  const install = installDeviceId()
  if (install) return install
  return stableDeviceId({ userId: auth?.userId, accountId: auth?.accountId })
}
```

- 这样 `proxy.modelHeaders`、`spoofDeviceId` 的所有消费者自动拿到伪造 deviceId；不改 `machine-id.mjs` 的真实读取逻辑。
- 可选：`buildAuthFromCookie` / `session.renewModelSession` 保留原样；spoof 优先级更高。若要用登录槽/`spoofKey`，需让 auth 对象持久化 `spoofKey`（`SessionManager.save` 已 `...auth` 透传；`buildAuthFromCookie` 需 Lead 加字段）。

### 7.2 `src/machine-id.mjs` — `readMachineDeviceId()`（约定②）

```js
import { spoofedMachineDeviceId } from './spoof.mjs'

export async function readMachineDeviceId({ platform = process.platform, env = process.env, exec = execFileAsync, useCache = true } = {}) {
  const spoofed = spoofedMachineDeviceId(env)          // LOOMY_SPOOF=1 → 伪造；否则 ''
  if (spoofed) return spoofed                          // LOOMY_SPOOF=0 → 继续读真实 MachineGuid
  if (env?.LOOMY_MACHINE_ID_DISABLED === 'true') return ''
  if (platform !== 'win32') return ''
  // ↓ 原逻辑...
}
```

- 注意：`spoofedMachineDeviceId(env)` 在 `LOOMY_MACHINE_ID_DISABLED=true` 时也返回 `''`，随后原逻辑也会因同一 flag 返回 `''`，语义一致。
- 新登录槽流程（推荐多账号）：Lead 在 `login.mjs` 两处登录流里生成 `loginKey = newSpoofLoginKey()`，调用 `startDesktopLogin({ ..., deviceId: spoofedMachineDeviceId(env, { loginKey }) })`；登录成功后 `adoptSpoofIdentity(loginKey, auth.userId, { env, consumeSource: true })`。若不想改登录流，默认 `login` 槽即可工作（所有新登录共享同一机器身份）。

### 7.3 `src/evidence.mjs` / `src/evidence-window.mjs` / `src/browser.mjs`

1. **identity 绑定**：把 `spoofIdentityTag(auth)` 追加进 `identity()`：
   ```js
   import { spoofIdentityTag } from './spoof.mjs'
   identity(auth) {
     const c = this.context(auth)
     if (!c.userId || c.busy) throw new Error('请先登录再更新设备资料')
     const tag = spoofIdentityTag(auth)
     return `${this.baseFor(auth)}:${c.userId}:${c.generation}:${CONSENT_VERSION}:${SDK_VERSIONS[0]}${tag ? `:${tag}` : ''}`
   }
   ```
   这样 `rotateSpoofIdentity` 后旧内存缓存自然不匹配（generation 变了）。
2. **注入 token 作为缓存种子**（可选）：在 `headers(auth)` 空缓存时尝试 `getSpoofDeviceToken(auth.userId)`：
   ```js
   import { getSpoofDeviceToken } from './spoof.mjs'
   // 在 headers() 里取不到 this.cache 时：
   const injected = getSpoofDeviceToken(auth.userId)
   if (injected) {
     const h = this.monotonic()
     const lead = Math.min(LEAD_BASE_MS + this.random() * LEAD_JITTER_MS, injected.remainingMs / 2)
     this.cache = {
       token: injected.deviceToken,
       identity: this.identity(auth),
       deadline: h + injected.remainingMs,
       lead,
       receivedMono: h,
       receivedWall: this.now(),
       renewAt: h + injected.remainingMs - lead,
     }
     this.publish('ready', auth)
   }
   ```
   `getSpoofDeviceToken` 已受 `LOOMY_SPOOF` 控制；token 记录只在同账号同 generation 有效。注意 `headers()` 现有实现先判 `if (!t) return {}`，需要在返回前插入 seed 逻辑并重新取 `this.cache`。
   更简单的接线（不动 `headers()`）：在 `headersForGrant`/`headersFor` 返回前合并 `getSpoofEvidenceHeaders(auth)`；或在 `proxy.mjs` 的 `evidenceHeaders` 为空时合并。两者择一，避免重复。
3. **证据浏览器 profile 隔离**：`openHeadlessEvidenceWindow` 增加 `profileDir` 参数（不传时保持现有 `mkdtemp` 行为）；传入时使用该目录且关闭时**不删除**；`acquire()` 里：
   ```js
   import { prepareEvidenceProfileDir } from './spoof.mjs'
   const dir = prepareEvidenceProfileDir(auth.userId)   // 关闭时返回 ''
   windowHandle = await this.launchSilent(openUrl, {
     ...,
     ...(dir ? { profileDir: dir } : {}),
   })
   ```
   `browser.mjs` 若也用 profile，同理按 key 隔离（或继续用主 `browser-profile`，但不要与证据目录混用）。
4. **轮换后清缓存**：Lead 暴露一个 `rotate` 动作（或 CLI/env）时，调用 `rotateSpoofIdentity(userId)` 后 `evidence.invalidate({ refresh: true })`；`rotateSpoofIdentity` 已清 token 与旧证据目录。
5. **采集成功后把 token 写回 spoof（可选）**：在 `delivered` 分支（`evidence.mjs:455–481`）可调用 `injectSpoofDeviceToken(auth.userId, { deviceToken: d.deviceToken, remainingMs: d.remainingMs, consentVersion: d.consentVersion, sdkVersion: d.sdkVersion })`（catch 忽略）。注意这只为跨进程复用；桌面端不落盘，若担心明文落盘可跳过。重新采集后覆盖同账号记录；轮换自动清除。
6. **evidence 的 `post()`** 的 Chromium 头默认已是 Loomy UA；若 Lead 启用 spoof 版本覆盖，可用 `spoofChromiumHeaders(auth.userId, {...}, { env })` 替换/合并（默认不禁用则无需改）。

### 7.4 `src/workspace.mjs` / `src/login.mjs` / `src/index.mjs`

- `startDesktopLogin` 已接受 `deviceId` 参数并透传机器 ID；Lead 只需在调用处传入 `spoofedMachineDeviceId(env, { loginKey })`（见 7.2）。
- `exchangeDesktopLogin` 之后：`adoptSpoofIdentity(loginKey, auth.userId, { env, consumeSource: true })`（若采用登录槽）。
- 若采用 `spoofKey` 槽：在 `buildAuthFromCookie` 返回对象里加 `spoofKey`，`SessionManager` 的 spread 会保留。
- `index.mjs`：无需全局开关；在插件入口/测试里设置 `process.env.LOOMY_SPOOF=1` 即可，函数每次调用时读取 env。可选在启动日志打印 `spoof enabled` 摘要（不要打印 token）。

### 7.5 `src/proxy.mjs` / `src/points.mjs`

- `proxy.modelHeaders` 已经通过 `resolveDeviceId(auth)` 取 Device-ID；store 改好后自动生效。**不要**把 `spoofChromiumHeaders` 用在模型请求上（桌面模型请求是 Node fetch + `User-Agent: node`）。
- 证据头：evidence 正常提供后无需改；如果 Lead 选择「不 seed 缓存、只在请求前合并注入 token」，在 `sendAuthorized` 的 `evidenceHeaders` 计算后加：
  ```js
  if (!evidenceHeaders['X-Loomy-Device-Token']) Object.assign(evidenceHeaders, getSpoofEvidenceHeaders(auth))
  ```
  并只对 `evidenceEligible`（POST+gU）与奖励 POST 用；奖励在 `points.mjs` 里同理（或 `headersForGrant` 内合并）。
- 重试/续期：每次尝试都重新取 `getSpoofEvidenceHeaders`（若 token 被清除/过期会自然变空）。

### 7.6 验证建议

- 单测：`cd magpie-loomy-desktop && npx --yes bun test spoof.test.mjs`（本任务已通过 37 pass）。
- 接线后跑全套现有测试（`npx --yes bun test`），确认 `headers.test.mjs`/`index.test.mjs` 在 `LOOMY_SPOOF` 未设置时不受影响（默认关闭）。
- 真机冒烟（需 Lead 决定，非本任务）：A) `LOOMY_SPOOF=1` 下 `spoofedMachineDeviceId(env)` 非空且与 profile 一致；B) `resolveDeviceId(auth)` 返回 spoof 值且 `X-Loomy-Device-ID` 与之一致；C) silent 证据用 `prepareEvidenceProfileDir` 成功 delivered；D) 带 token 的低成本 chat/签到 200；E) 轮换后旧 token 失效、证据重新采集。注意成本/风控。

---

## 8. 测试

命令（在 `magpie-loomy-desktop/` 下）：

```powershell
npx --yes bun test spoof.test.mjs
```

结果（2026-12-22，Bun 1.5.0）：**37 pass / 0 fail / 313 expect / 592ms**。覆盖：

- **开关**：`LOOMY_SPOOF` 各取值；关闭时所有接线函数返回空且零落盘；开启时 per-account 伪造并持久化；`spoofedDeviceId(auth, env)`、`spoofedMachineDeviceId(env)` 约定入口；`profileKeyOf` 优先级；`LOOMY_SPOOF_DIR` / `LOOMY_DESKTOP_DATA` 目录解析（全部临时目录）。
- **派生/校验**：`deriveMachineDeviceId` 与 `machine-id.mjs` 逐字节一致；大小写/非法 GUID；`machineGuid` → 同算法 `machineDeviceId`；`desktop-<uuid>` 格式；非法覆盖抛 `SpoofError`；`validateSpoofProfile` 发现篡改。
- **持久化/隔离**：落盘-复读-幂等；两账号 deviceId/machineGuid/machineDeviceId 互异；损坏/篡改 profile 自愈；delete 只删指定账号；resetStore。
- **轮换**：generation/rotationCount、字段换新、createdAt 保留、token 清空、旧证据目录删除、新目录 `-g2`；不存在身份旋转也自洽。
- **登录槽/adopt/spoofKey**：`newSpoofLoginKey`、`LOOMY_SPOOF_LOGIN_KEY`、`spoofLoginMachineDeviceId({loginKey})`；adopt 复制 machine/device 身份、不复制 token、已存在 target 不覆盖、`consumeSource`；`auth.spoofKey` 优先于 userId。
- **`LOOMY_SPOOF_RESET`**：all 清空且每进程只执行一次；单 key 只清该身份；re-arm 后再次清空。
- **token 复用边界**：remainingMs/expiresAt 注入、TTL 封顶 1680s、1s 过期边界、非法输入错误码、无副作用失败；跨账号不可见；开关关闭不返回；轮换失效；clear；篡改 generation/deviceId/token 后返回 null。
- **指纹一致性**：默认 UA/`X-Loomy-Client` 与现有 `desktopUserAgent()`/`CLIENT_HEADER` 完全一致；env 覆盖版本/平台/语言后 UA、Client 头、Chromium 头一致；非法 env 回退；linux UA；关闭返回空。
- **证据 profile 隔离**：每身份独立、同身份稳定、按 generation 分目录、非临时目录；关闭不建目录；纯路径 helper 不落盘；清理只影响该身份。

> 测试中用到的 `token` 均为合成字符串（`v2:AAAA…`），不涉及任何真实凭据；未读/未写真实 `~/.loomy` 与 `~/.config/magpie`。

---

## 9. 残余未知与风险

1. **服务端绑定全部是黑盒假设**（§4 H1–H9）：尤其 `X-Loomy-Device-ID` 是否必须等于 `model-session.deviceId`、证据 token 是否与设备 ID/指纹绑定、登录机器 ID 如何参与风控。
2. **覆盖 deviceId 是有意偏离桌面端**：桌面端优先采用服务端下发的 `deviceId`（M3 @470005），spoof 改为优先本地伪造值；若服务端做一致性校验可能暴露。可加灰度开关（如 `LOOMY_SPOOF_DEVICE_ID=1`）分步启用。
3. **证据浏览器策略**：`prepareEvidenceProfileDir` 只提供目录，Lead 还需改 `evidence-window.mjs` 使用固定 `profileDir`（当前每次 `mkdtemp`）；无头 Chrome 与桌面隐藏窗口指纹差异对 TDID 风险评分的影响未知（deep-dive §6）。
4. **登录槽未接线**：默认 `spoofedMachineDeviceId(env)` 用共享 `login` 槽；多账号「每账号独立机器 ID」需要 Lead 接 `loginKey` + `adoptSpoofIdentity`（或 `spoofKey` 槽流程）。
5. **版本覆盖一致性**：改 `LOOMY_SPOOF_APP_VERSION` 会让 UA/`X-Loomy-Client` 与 2.0.2 mark 算法/`CLIENT_VERSION` 脱节；建议保持默认 2.0.2。
6. **TLS/JA/头序/IP 不覆盖**：UA 伪造 ≠ 指纹伪造；工作区仍是 Bun h1.1；多账号同 IP 关联风险仍在。
7. **明文落盘**：若使用 `injectSpoofDeviceToken` 且不清理，`deviceToken` 会明文存于 profile 文件（0600）；桌面端仅内存。可在轮换/退出时 `clearSpoofDeviceToken` 或 `resetSpoofStore`。
8. **不改变账号配额**：身份伪造只影响设备/机器侧标识；配额按账号计（`docs/SPOOF-QUOTA.md`）。不要把「换设备 ID」当「重置当日额度」。
9. **没有真实网络验证**：本轮按约束未联网、未花积分；所有行为结论来自静态代码、既有真机证据（deep-dive/login-seed/native-mark/transport）与离线单测。
10. **合规/ToS**：伪造客户端标识、复用证据 token 可能违反 Loomy 服务条款；上线/真机验证前由维护者评估。

---

## 10. 快速排障

| 症状 | 排查 |
|---|---|
| `spoofedDeviceId(auth, env)` 返回 `''` | `env.LOOMY_SPOOF` 是否为 `1/true/yes/on`；auth 是否有 `userId`/`accountId`/`spoofKey`；env 是否误传成 `process.env` 之外的空对象 |
| `spoofedMachineDeviceId(env)` 返回 `''` | `LOOMY_SPOOF` 关闭；或 `LOOMY_MACHINE_ID_DISABLED=true`（与桌面端同名开关） |
| 重启后身份变了 | `LOOMY_SPOOF_RESET` 仍设置且每进程触发；`LOOMY_SPOOF_DIR`/`LOOMY_DESKTOP_DATA` 指向不同目录；profile 被篡改导致 read 校验失败 → `ensure` 重新生成（检查日志/文件字段） |
| 旧 token 读不到 | `LOOMY_SPOOF` 关闭；已过期；轮换过（generation/deviceId 变了）；profile 被覆盖；`loomy` 与 `spoof` 开关不一致（注入时开、读取时关） |
| 证据目录每次不同 | 用了 `evidence-window.mjs` 现有 `mkdtemp`（尚未接 `prepareEvidenceProfileDir`）；或每轮都 rotate |
| 想复位全部伪造 | 设 `LOOMY_SPOOF_RESET=1` 重启一次，或显式 `resetSpoofStore()`；或删 `<spoof root>` 目录 |
| 想临时关闭伪造 | `LOOMY_SPOOF=0`（回退真实 `MachineGuid` / `~/.loomy/device-id` / 原 derive），无需删 profile |
