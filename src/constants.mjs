// Loomy Agent 常量：端点、版本、协议字段、兜底模型清单。
// 路径与协议来自 Loomy 桌面端 2.0.2 的 app.asar（electron/chunk-*.js）逆向。

export const PROVIDER_ID = 'loomy-desktop'
export const PROVIDER_NAME = 'Loomy Agent'
export const CLIENT_ID = 'loomy-desktop'
export const WORKSPACE_BASE = 'https://loomy.xunfei.cn'
export const MODEL_BASE = 'https://loomyad.xunfei.cn/api/v1'
export const WEBSITE = 'https://loomy.xunfei.cn'

export const CLIENT_VERSION = '2.0.2'
// 真实桌面端抓包（Electron 主进程 fetch 拦截）：实际发送带标记的 `loomy-desktop/2.0.2`
// （原生 loomy-native.node 在 Electron 主进程里 hasMark('2.0.2') === true）。
// 独立 Node/Bun 下 native hasMark() 为 false；0.3.0 已按 2.0.2 算法纯 JS 复刻 mark（src/client-mark.mjs），只对 2.0.2 启用。
export const CLIENT_HEADER = 'loomy-desktop/2.0.2'
export const KERNEL_VALUE = 'pi/1.4.0'
// 真实桌面端 2.0.2（Electron 40.8.2 / Chrome 144.0.7559.236）在 Electron session.fetch 上发出的 UA：
//   Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Loomy/2.0.2 Chrome/144.0.7559.236 Electron/40.8.2 Safari/537.36
// 模型推理请求（主进程 Node fetch）的 UA 则是 `node`；工作区/登录/目录/证据走 Chromium session.fetch。
export const DESKTOP_CHROMIUM_VERSION = '144.0.7559.236'
export const DESKTOP_ELECTRON_VERSION = '40.8.2'

export const REDIRECT_URI = 'loomy-desktop://auth/callback'
export const AUTH_PAGE_PATH = '/auth/desktop/authorize'

export const COOKIE_NAME = 'loomy_web_session'

export const OK_CODE = '000000'
export const AUTH_ERROR_CODE = '100002'
export const REWARD_VERIFICATION_REQUIRED = 'FREE_REWARD_VERIFICATION_REQUIRED'
export const REWARD_VERIFICATION_INVALID = 'FREE_REWARD_VERIFICATION_INVALID'
export const REWARD_VERIFICATION_HEADER = 'X-Loomy-Reward-Verification'
export const REWARD_VERIFICATION_ERRORS = {
  FREE_REWARD_REJECTED: '当前账号暂不满足领取条件',
  FREE_REWARD_VERIFICATION_REQUIRED: '领取奖励需要完成安全验证，请在 Loomy 主窗口中重新领取',
  FREE_REWARD_VERIFICATION_INVALID: '安全验证未通过或已过期，请重新领取',
  FREE_REWARD_VERIFICATION_UNAVAILABLE: '安全验证服务暂时不可用，请稍后重试',
  FREE_REWARD_VERIFICATION_CANCELLED: '已取消安全验证，本次奖励未领取',
}

export const DEVICE_EVIDENCE_CONSENT_VERSION = 'tencent-h5-20261125-v2'
export const DEVICE_EVIDENCE_CONSENT_REQUIRED = 'DEVICE_EVIDENCE_CONSENT_REQUIRED'
export const DEVICE_EVIDENCE_SDK_VERSIONS = [
  '2.10.0-201000-700609B5173DE3D4-20261125143138',
  '2.5.2-200502-CD3FB30D7BE45EF4-20251215174550',
]
// 设备 token 最长有效期（桌面端 remainingMs <= 1680s）；提前 3-5 分钟续。
export const EVIDENCE_MAX_TTL_MS = 1680 * 1000
export const EVIDENCE_RENEW_LEAD_MIN_MS = 3 * 60 * 1000
export const EVIDENCE_RENEW_LEAD_MAX_MS = 5 * 60 * 1000
export const EVIDENCE_POLL_MS = 2000
export const EVIDENCE_TICKET_TTL_MS = 10 * 60 * 1000

// 极验 Geetest v4（桌面端 risk/isolated.html）
export const GEETEST_SCRIPT_URL = 'https://static.geetest.com/v4/gt4.js'

// Loomy 官方模型兜底清单（hub 渠道 2026-11 实测的 8 个 chat 模型，登录后由线上目录覆盖）
export const FALLBACK_CHAT_MODELS = {
  'deepseek-v4-flash-0731': { name: 'DeepSeek V4 Flash 0731 · x3.0', context: 1_048_576, output: 8_192 },
  'MiniMax-M3': { name: 'MiniMax M3 · x4.0', context: 1_048_576, output: 8_192 },
  'Kimi-k2.6': { name: 'Kimi k2.6 · x6.5', context: 262_144, output: 8_192 },
  'qwen-3.8-max': { name: 'Qwen 3.8 Max · x12.0', context: 1_000_000, output: 8_192, image: true },
  'GLM-5.3-Flash': { name: 'GLM 5.3 Flash · x0.8', context: 1_048_576, output: 8_192 },
  'qwen3.8-flash': { name: 'qwen 3.8 flash · x0.8', context: 1_000_000, output: 8_192 },
  'spark-x': { name: 'Spark X2.5 · x0.1', context: 262_144, output: 8_192 },
  'mimo-v2.5': { name: 'MiMo V2.5 · x3.3', context: 1_048_576, output: 8_192 },
}

export const REASONING_EFFORTS = ['none', 'low', 'medium', 'high', 'xhigh']

// 免费通道（配额绕过）：
//  - purpose 路由 0 积分全量 chat（2026-12-22 实测）：assistant.completion/pet.comment → spark-x2.6；
//    assistant.asr-correct → qwen3.8-flash。虚拟模型 id 在 /chat/completions 上被拦截后改写为对应 purpose。
//  - legacy 免费补全 /api/v1/free/assistant/completion（0 积分、每次≤15 tokens、分段续写）保留为回退。
export const FREE_MODEL_ID = 'loomy-free'
export const FREE_MODEL_NAME = 'Loomy Free Spark X2.6（0 积分全量 chat）'
export const FREE_QWEN_MODEL_ID = 'loomy-free-qwen'
export const FREE_QWEN_MODEL_NAME = 'Loomy Free Qwen 3.8 Flash（0 积分全量 chat）'
export const FREE_COMPLETION_PATH = '/free/assistant/completion'
export const FREE_DEFAULT_SEGMENTS = 8
export const FREE_MAX_SEGMENTS = 256
// 关闭思考字段（spark-x2.6 默认 reasoning 会吃光 max_tokens；关闭后正文正常输出、仍 0 积分）。
export const FREE_NO_THINK_BODY = Object.freeze({
  enable_thinking: false,
  thinking: Object.freeze({ type: 'disabled' }),
  chat_template_kwargs: Object.freeze({ enable_thinking: false }),
  reasoning: Object.freeze({ effort: 'off' }),
  reasoning_effort: 'none',
})
// 0 积分 purpose 路由：服务端按 X-Loomy-Request-Purpose 强制改写模型并按 purpose 规则计费。
export const FREE_PURPOSE_ROUTES = Object.freeze({
  [FREE_MODEL_ID]: Object.freeze({
    purpose: 'assistant.completion',
    model: 'spark-x2.6',
    extra: FREE_NO_THINK_BODY,
  }),
  [FREE_QWEN_MODEL_ID]: Object.freeze({
    purpose: 'assistant.asr-correct',
    model: 'qwen3.8-flash',
    extra: FREE_NO_THINK_BODY,
  }),
})

// 桌面端会附带设备证据头（X-Loomy-Device-Token + X-Loomy-Risk-Authorized）的 POST 路径。
export const EVIDENCE_POST_PATHS = [
  /^points\/(?:first-login|daily-check-in|activation|redemption-codes\/redeem)$/,
  /^onboarding\/tasks\/complete$/,
  /^pet-work\/rewards$/,
]

// 模型通道用于风控头的端点（coreFetch 的 gU）。
export const MODEL_EVIDENCE_PATHS = [
  /^chat\/completions$/,
  /^responses$/,
  /^messages$/,
  /^models\/[^/]+:(?:streamGenerateContent|generateContent)$/,
  /^images\/(?:generations|edits)$/,
  /^videos$/,
  /^search\/tencent$/,
  /^free\/(?:pet\/(?:comment|reward)|assistant\/completion)$/,
  /^athena\/chat\/completions$/,
  /^conversations\/[^/]+\/title\/generate$/,
]

export const UPSTREAM_FAULT_TEXT = /(?:该)?模型服务(?:暂时|临时)?不可用|服务(?:暂时|临时)?不可用|temporarily\s+unavailable|service\s+unavailable|bad\s+gateway|gateway\s+time(?:d)?-?out|upstream\s+(?:error|timeout|unavailable|failure)/i

export const DEFAULT_TIMEOUT_MS = 60_000
export const SESSION_TTL_MS = 14 * 24 * 3600 * 1000
export const MAX_RETRIES = 3

// 上游（loomyad 网关）实测约束：
//  - 单个请求 body 约 3 MiB 上限（社区 4 账号实测：3,145,477 字节内容被拒；超限时网关回 HTTP 400
//    「请求有误，请重试；若多次出现请更新应用版本」）。留 4 KiB 余量，主动返回 413 让宿主压缩上下文。
//  - 限流（429）阈值未知：真实账号 6/15 并发小请求均 200；按「可能发生」设计自适应处理。
export const MODEL_BODY_CAP = 3 * 1024 * 1024 - 4096
export const LOOMY_SIZE_REFUSAL_TEXT = /请求有误，请重试|若多次出现请更新应用版本/
export const DEFAULT_MAX_RATE_RETRIES = 8
export const DEFAULT_MAX_OVERLOAD_RETRIES = 3
export const DEFAULT_MAX_NETWORK_RETRIES = 2
export const DEFAULT_MAX_RETRY_WAIT_MS = 300_000
export const DEFAULT_MAX_CONCURRENCY = 64
