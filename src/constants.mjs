
export const PROVIDER_ID = 'loomy-desktop'
export const PROVIDER_NAME = 'Loomy Agent'
export const CLIENT_ID = 'loomy-desktop'
export const WORKSPACE_BASE = 'https://loomy.xunfei.cn'
export const MODEL_BASE = 'https://loomyad.xunfei.cn/api/v1'
export const WEBSITE = 'https://loomy.xunfei.cn'

export const CLIENT_VERSION = '2.0.2'
export const CLIENT_HEADER = 'loomy-desktop/2.0.2'
export const KERNEL_VALUE = 'pi/1.4.0'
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
export const EVIDENCE_MAX_TTL_MS = 1680 * 1000
export const EVIDENCE_RENEW_LEAD_MIN_MS = 3 * 60 * 1000
export const EVIDENCE_RENEW_LEAD_MAX_MS = 5 * 60 * 1000
export const EVIDENCE_POLL_MS = 2000
export const EVIDENCE_TICKET_TTL_MS = 10 * 60 * 1000

export const GEETEST_SCRIPT_URL = 'https://static.geetest.com/v4/gt4.js'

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

export const FREE_MODEL_ID = 'loomy-free'
export const FREE_MODEL_NAME = 'Loomy Free Spark X2.6（0 积分全量 chat）'
export const FREE_QWEN_MODEL_ID = 'loomy-free-qwen'
export const FREE_QWEN_MODEL_NAME = 'Loomy Free Qwen 3.8 Flash（0 积分全量 chat）'
export const FREE_COMPLETION_PATH = '/free/assistant/completion'
export const FREE_DEFAULT_SEGMENTS = 8
export const FREE_MAX_SEGMENTS = 256
export const FREE_NO_THINK_BODY = Object.freeze({
  enable_thinking: false,
  thinking: Object.freeze({ type: 'disabled' }),
  chat_template_kwargs: Object.freeze({ enable_thinking: false }),
  reasoning: Object.freeze({ effort: 'off' }),
  reasoning_effort: 'none',
})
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

export const EVIDENCE_POST_PATHS = [
  /^points\/(?:first-login|daily-check-in|activation|redemption-codes\/redeem)$/,
  /^onboarding\/tasks\/complete$/,
  /^pet-work\/rewards$/,
]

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

export const MODEL_BODY_CAP = 3 * 1024 * 1024 - 4096
export const LOOMY_SIZE_REFUSAL_TEXT = /请求有误，请重试|若多次出现请更新应用版本/
export const DEFAULT_MAX_RATE_RETRIES = 8
export const DEFAULT_MAX_OVERLOAD_RETRIES = 3
export const DEFAULT_MAX_NETWORK_RETRIES = 2
export const DEFAULT_MAX_RETRY_WAIT_MS = 300_000
export const DEFAULT_MAX_CONCURRENCY = 64
