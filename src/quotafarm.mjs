// Loomy 2.0.2 配额（积分）农场 / 免费补全 / 配额耗尽回退。
//
// 本模块只做「协议级」的奖励领取、免费补全通道、配额耗尽检测与账号切换编排：
//   - 不伪造余额、不修改本地积分显示（余额在服务端，客户端只展示）；
//   - 零外部依赖（不 import 任何 node/npm 模块），所有 I/O 由调用方注入 fetch/auth/headers；
//   - 不主动联网；测试全部用 mock fetch。
//
// 端点/约束来自 Loomy Desktop 2.0.2 逆向（loomy-re/app/electron/chunk-MYPSKMC3.js、
// chunk-2ADW5JLJ.js）与 2026-12-22 真实账号实测，详见 docs/SPOOF-QUOTA.md：
//   - 奖励 POST（fU，附设备证据头）：points/first-login、points/daily-check-in、
//     points/activation、points/redemption-codes/redeem、onboarding/tasks/complete、pet-work/rewards；
//   - 免费补全（gU，POST 可附证据头）：POST {modelBase}/free/assistant/completion，
//     body 严格 {mode, draft?, context}，continue 需单行 draft(>=4 字符、非空白结尾) + context，
//     每次硬顶约 15 completion tokens、points_consumed=0，可分段续写拼接；
//   - 奖励安全验证：409 FREE_REWARD_VERIFICATION_REQUIRED + verificationId/captchaId/expiresAt，
//     Geetest v4 材料 -> POST points/reward-verification/verify -> 带 X-Loomy-Reward-Verification 重放；
//   - 配额耗尽：HTTP 402、POINTS_PERSONAL / POINTS_TEAM / POINTS_DAILY / QUOTA_EXHAUSTED、
//     「积分余额不足 / 团队积分余额不足 / 今日团队个人额度已用完」以及本地余额为 0。

// ─────────────────────────────────────────────────────────────────────────────
// 常量
// ─────────────────────────────────────────────────────────────────────────────

export const DEFAULT_WORKSPACE_BASE = 'https://loomy.xunfei.cn'
export const DEFAULT_MODEL_BASE = 'https://loomyad.xunfei.cn/api/v1'
export const DEFAULT_CLIENT_HEADER = 'loomy-desktop/2.0.2'
export const FREE_COMPLETION_PATH = 'free/assistant/completion'

export const ONBOARDING_KEYS = Object.freeze([
  'first_message',
  'pick_skill',
  'generate_ppt',
  'set_schedule',
  'install_skill',
  'configure_remote',
])
// 客户端 claimVerifiedTask 只对这三个 key 在 200047（任务尚未完成）时等待 3s 重试一次。
export const VERIFIED_ONBOARDING_KEYS = Object.freeze(['first_message', 'pick_skill', 'generate_ppt'])

// 桌面端 createWorkspaceFetch（GT）只会给这些 POST 路径附设备证据头。
export const REWARD_EVIDENCE_PATHS = Object.freeze([
  /^points\/(?:first-login|daily-check-in|activation|redemption-codes\/redeem)$/,
  /^onboarding\/tasks\/complete$/,
  /^pet-work\/rewards$/,
])

export const FREE_COMPLETION_CONSTRAINTS = Object.freeze({
  modes: Object.freeze(['continue', 'predict']),
  maxMessages: 4,
  maxTextChars: 2000,
  maxTotalChars: 4000,
  maxDraftChars: 2000,
  minDraftChars: 4,
  maxResponseBytes: 32768,
  defaultTimeoutMs: 6000,
  defaultMaxSegments: 8,
  maxSegmentsCap: 64,
  defaultMaxChars: 2000,
  tokenHardCapHint: 15,
})

export const DEFAULT_FREE_CHAT_DRAFT = '回答如下：'

const AUTH_ERROR_CODES = new Set([
  '100002',
  'UNAUTHENTICATED',
  'CORE_CREDENTIAL_LOGIN_REQUIRED',
  'CORE_CREDENTIAL_EXPIRED',
  'NOT_AUTHENTICATED',
])

const REWARD_ERROR_CODES = Object.freeze({
  FREE_REWARD_REJECTED: '当前账号暂不满足领取条件',
  FREE_REWARD_VERIFICATION_REQUIRED: '领取奖励需要完成安全验证，请在 Loomy 主窗口中重新领取',
  FREE_REWARD_VERIFICATION_INVALID: '安全验证未通过或已过期，请重新领取',
  FREE_REWARD_VERIFICATION_UNAVAILABLE: '安全验证服务暂时不可用，请稍后重试',
  FREE_REWARD_VERIFICATION_CANCELLED: '已取消安全验证，本次奖励未领取',
})

const DEFAULT_TIMEOUT_MS = 30_000

// ─────────────────────────────────────────────────────────────────────────────
// 基础工具（零依赖）
// ─────────────────────────────────────────────────────────────────────────────

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function nonNegNumber(value) {
  if (value === null || value === undefined || value === '' || typeof value === 'boolean') return null
  const n = Number(value)
  return Number.isFinite(n) && n >= 0 ? n : null
}

function clip(value, limit = 300) {
  const text = String(value ?? '')
  return text.length > limit ? `${text.slice(0, limit - 1)}…` : text
}

function charLength(text) {
  return Array.from(String(text ?? '')).length
}

function sliceChars(text, max) {
  const chars = Array.from(String(text ?? ''))
  return chars.length <= max ? chars.join('') : chars.slice(0, max).join('')
}

function sliceCharsTail(text, max) {
  const chars = Array.from(String(text ?? ''))
  return chars.length <= max ? chars.join('') : chars.slice(-max).join('')
}

function clampInt(value, min, max) {
  const n = Number(value)
  if (!Number.isFinite(n)) return min
  return Math.min(max, Math.max(min, Math.floor(n)))
}

function safeCall(fn, ...args) {
  if (typeof fn !== 'function') return undefined
  try {
    return fn(...args)
  } catch {
    return undefined
  }
}

function randomUuid() {
  const c = globalThis.crypto
  if (c && typeof c.randomUUID === 'function') return c.randomUUID()
  if (c && typeof c.getRandomValues === 'function') {
    const b = new Uint8Array(16)
    c.getRandomValues(b)
    b[6] = (b[6] & 0x0f) | 0x40
    b[8] = (b[8] & 0x3f) | 0x80
    const hex = Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('')
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
  }
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (ch) => {
    const r = Math.floor(Math.random() * 16)
    const v = ch === 'x' ? r : (r & 0x3) | 0x8
    return v.toString(16)
  })
}

function uuidOf(value) {
  if (typeof value === 'function') return String(value() || '')
  if (typeof value === 'string' && value) return value
  return randomUuid()
}

export function defaultSleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new DOMException('Aborted', 'AbortError'))
      return
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener?.('abort', onAbort)
      resolve()
    }, Math.max(0, Number(ms) || 0))
    const onAbort = () => {
      clearTimeout(timer)
      reject(signal.reason ?? new DOMException('Aborted', 'AbortError'))
    }
    signal?.addEventListener?.('abort', onAbort, { once: true })
  })
}

function throwIfAborted(signal) {
  if (signal?.aborted) throw signal.reason ?? new DOMException('Aborted', 'AbortError')
}

function jsonSafe(value, depth = 0) {
  if (depth > 8) return null
  if (value === null || typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
    return typeof value === 'number' && !Number.isFinite(value) ? null : value
  }
  if (typeof value === 'function' || typeof value === 'undefined' || typeof value === 'symbol' || typeof value === 'bigint') return undefined
  if (Array.isArray(value)) {
    return value.map((item) => {
      const out = jsonSafe(item, depth + 1)
      return out === undefined ? null : out
    })
  }
  if (typeof value === 'object') {
    if (typeof value.then === 'function') return undefined
    const out = {}
    for (const [k, v] of Object.entries(value)) {
      const safe = jsonSafe(v, depth + 1)
      if (safe !== undefined) out[k] = safe
    }
    return out
  }
  return undefined
}

// ─────────────────────────────────────────────────────────────────────────────
// 错误类型与错误归一化
// ─────────────────────────────────────────────────────────────────────────────

export class QuotaFarmError extends Error {
  constructor(message, { status = 0, code = '', payload, challenge = null, retryAfterMs = null, authExpired = false, quota = null, cause, kind = '' } = {}) {
    super(String(message ?? 'Loomy 请求失败'))
    this.name = 'QuotaFarmError'
    this.status = Number.isFinite(Number(status)) ? Number(status) : 0
    this.code = typeof code === 'string' ? code : ''
    this.payload = payload
    this.challenge = challenge || null
    this.retryAfterMs = retryAfterMs === null || retryAfterMs === undefined ? null : Number(retryAfterMs)
    this.authExpired = Boolean(authExpired)
    this.quota = quota && quota.exhausted ? quota : null
    this.kind = kind || ''
    if (cause !== undefined) this.cause = cause
  }
}

export class FreeCompletionValidationError extends Error {
  constructor(message, { field = '' } = {}) {
    super(String(message ?? '免费能力业务参数无效'))
    this.name = 'FreeCompletionValidationError'
    this.code = 'FREE_COMPLETION_INVALID_REQUEST'
    this.field = field
  }
}

export function isAuthExpiredCode(code) {
  return AUTH_ERROR_CODES.has(String(code || ''))
}

function rewardErrorCodeKind(code) {
  switch (String(code || '')) {
    case 'FREE_REWARD_REJECTED': return 'rejected'
    case 'FREE_REWARD_VERIFICATION_REQUIRED': return 'needs-verification'
    case 'FREE_REWARD_VERIFICATION_INVALID': return 'verification-invalid'
    case 'FREE_REWARD_VERIFICATION_UNAVAILABLE': return 'verification-unavailable'
    case 'FREE_REWARD_VERIFICATION_CANCELLED': return 'cancelled'
    default: return ''
  }
}

function failureFromError(error) {
  if (error instanceof FreeCompletionValidationError) {
    return { ok: false, kind: 'invalid', code: 'FREE_COMPLETION_INVALID_REQUEST', status: 0, message: error.message }
  }
  if (error instanceof QuotaFarmError) {
    const code = error.code || ''
    let kind = error.kind || ''
    if (!kind) {
      if (error.authExpired) kind = 'auth-expired'
      else if (code === 'NOT_AUTHENTICATED') kind = 'not-authenticated'
      else if (code === 'DAILY_CHECK_IN_DATE_CHANGED') kind = 'date-changed'
      else if (code === 'DAILY_CHECK_IN_INACTIVE') kind = 'inactive'
      else if (code === '200047') kind = 'incomplete'
      else if (rewardErrorCodeKind(code)) kind = rewardErrorCodeKind(code)
      else if (error.quota && error.quota.exhausted) kind = 'quota-exhausted'
      else if (error.status === 429) kind = 'rate-limited'
      else kind = 'failed'
    }
    return {
      ok: false,
      kind,
      code,
      status: error.status || 0,
      message: error.message,
      retryAfterMs: error.retryAfterMs ?? null,
      ...(error.challenge ? { challenge: error.challenge } : {}),
      ...(error.quota && error.quota.exhausted ? { quota: error.quota } : {}),
    }
  }
  const name = error && typeof error === 'object' ? error.name : ''
  if (name === 'AbortError' || name === 'TimeoutError') {
    return { ok: false, kind: 'aborted', code: name === 'TimeoutError' ? 'TIMEOUT' : 'ABORTED', status: 0, message: name === 'TimeoutError' ? '请求超时' : '请求已取消' }
  }
  return { ok: false, kind: 'failed', code: '', status: 0, message: clip(error?.message ?? String(error), 300) }
}

function mapRewardError(error, extra = {}) {
  const failure = failureFromError(error)
  if (failure.code === '200047') {
    return { ...failure, ...extra, kind: 'incomplete', message: '任务尚未完成，请先完成对应操作' }
  }
  return { ...failure, ...extra }
}

// ─────────────────────────────────────────────────────────────────────────────
// 时间：北京时间（Asia/Shanghai）与每日重置点
// ─────────────────────────────────────────────────────────────────────────────

/** Asia/Shanghai 的 YYYY-MM-DD（桌面端 businessDateNow 同款）。 */
export function beijingDateString(date = new Date()) {
  const d = date instanceof Date ? date : new Date(date)
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai' }).format(d)
}

/** 下一个北京时间 0 点（UTC 16:00）的毫秒时间戳；正好 0 点时返回 24h 后的 0 点。 */
export function nextBeijingMidnightMs(now = Date.now()) {
  const ms = Number(now)
  const bj = new Date(ms + 8 * 3600_000)
  return Date.UTC(bj.getUTCFullYear(), bj.getUTCMonth(), bj.getUTCDate() + 1) - 8 * 3600_000
}

export function millisUntilNextBeijingMidnight(now = Date.now()) {
  return Math.max(0, nextBeijingMidnightMs(now) - Number(now))
}

export function isBeijingDateString(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false
  const t = Date.parse(`${value}T00:00:00.000Z`)
  return Number.isFinite(t) && new Date(t).toISOString().slice(0, 10) === value
}

// ─────────────────────────────────────────────────────────────────────────────
// 配额耗尽检测（HTTP 402 / POINTS_* / 文本 / 本地余额）
// ─────────────────────────────────────────────────────────────────────────────

const QUOTA_CODE_KIND = Object.freeze({
  POINTS_PERSONAL: 'personal',
  POINTS_TEAM: 'team',
  POINTS_DAILY: 'daily',
  QUOTA_EXHAUSTED: 'quota',
  INSUFFICIENT_QUOTA: 'quota',
  QUOTA_EXCEEDED: 'quota',
  PAYMENT_REQUIRED: 'quota',
  INSUFFICIENT_BALANCE: 'quota',
})

function quotaKindForCode(code) {
  const raw = String(code ?? '').trim()
  if (!raw) return ''
  const up = raw.toUpperCase()
  if (QUOTA_CODE_KIND[up]) return QUOTA_CODE_KIND[up]
  if (/insufficient[_\s-]*(?:quota|balance)|quota[_\s-]*(?:exceeded|exhausted)|insufficient_quota/.test(raw.toLowerCase())) return 'quota'
  return ''
}

function suggestedActionsForQuota(kind) {
  switch (kind) {
    case 'personal': return ['claim-rewards', 'switch-account', 'free-channel']
    case 'team': return ['switch-account', 'free-channel']
    case 'daily': return ['wait-reset', 'switch-account', 'free-channel']
    case 'quota': return ['claim-rewards', 'switch-account', 'free-channel']
    default: return ['free-channel']
  }
}

function quoteUnwrap(input) {
  let payload = undefined
  let status = 0
  let codes = []
  let messages = []
  let bodyText = ''
  let headers = null
  let retryAfterMs = null
  let raw = null

  const visit = (value, depth = 0) => {
    if (value === null || value === undefined || depth > 4) return
    if (typeof value === 'string') {
      const s = value.trim()
      if (!s) return
      if ((s.startsWith('{') && s.endsWith('}')) || (s.startsWith('[') && s.endsWith(']'))) {
        try {
          visit(JSON.parse(s), depth + 1)
          return
        } catch { /* 当普通文本处理 */ }
      }
      messages.push(s)
      if (s.length > 300) bodyText += ` ${s.slice(0, 2000)}`
      return
    }
    if (value instanceof Error) {
      if (!status && Number.isFinite(Number(value.status))) status = Number(value.status)
      if (value.code) codes.push(String(value.code))
      if (value.message) messages.push(String(value.message))
      if (value.payload) visit(value.payload, depth + 1)
      if (value.quota && value.quota.exhausted && !codes.length) codes.push(String(value.quota.code || ''))
      if (value.response && Number.isFinite(Number(value.response.status))) status = status || Number(value.response.status)
      return
    }
    if (!isPlainObject(value)) return
    if (!raw) raw = value
    if (!payload) payload = value
    const st = value.status ?? value.statusCode ?? value.httpStatus ?? value.response?.status
    if (Number.isFinite(Number(st)) && !status) status = Number(st)
    for (const key of ['code', 'type', 'reason']) {
      if (typeof value[key] === 'string' && value[key]) codes.push(value[key])
    }
    for (const key of ['message', 'msg', 'desc', 'error', 'detail', 'body', 'text']) {
      if (typeof value[key] === 'string' && value[key]) visit(value[key], depth + 1)
    }
    if (typeof value.error === 'string' && value.error) messages.push(value.error)
    if (isPlainObject(value.error)) visit(value.error, depth + 1)
    if (isPlainObject(value.payload)) visit(value.payload, depth + 1)
    if (isPlainObject(value.data)) visit(value.data, depth + 1)
    if (Number.isFinite(Number(value.retryAfterMs))) retryAfterMs = Number(value.retryAfterMs)
    if (value.headers) {
      headers = value.headers
      try {
        const ra = typeof value.headers.get === 'function' ? value.headers.get('retry-after') : value.headers['retry-after'] ?? value.headers['Retry-After']
        if (ra !== undefined && ra !== null) {
          const parsed = parseRetryAfterMs(String(ra))
          if (parsed !== null) retryAfterMs = parsed
        }
      } catch { /* ignore */ }
    }
  }

  if (input instanceof Response) {
    status = input.status
    headers = input.headers
  } else {
    visit(input)
  }

  return { payload, status, codes, messages, bodyText, headers, retryAfterMs, raw }
}

/**
 * 判断错误/响应是否属于配额耗尽（402 / POINTS_* / 文本 / 余额）。
 * 返回归一化信息：{exhausted, code, kind, httpStatus, message, retryAfterMs, resetAt, suggestedActions}。
 */
export function classifyQuotaExhaustion(input, { now = Date.now() } = {}) {
  const scan = quoteUnwrap(input)
  const status = scan.status || 0
  let kind = ''
  let code = ''
  for (const c of scan.codes) {
    const k = quotaKindForCode(c)
    if (k) {
      kind = k
      code = String(c)
      break
    }
  }
  const text = [scan.messages.join(' '), scan.bodyText].join(' ').toLowerCase()
  if (!kind && text) {
    if (text.includes('今日团队个人额度已用完')) { kind = 'daily'; code = code || 'POINTS_DAILY' }
    else if (text.includes('团队积分余额不足')) { kind = 'team'; code = code || 'POINTS_TEAM' }
    else if (text.includes('积分余额不足') || text.includes('积分不足')) { kind = 'personal'; code = code || 'POINTS_PERSONAL' }
    else if (/insufficient[_\s-]*(?:quota|balance)|quota[_\s-]*(?:exceeded|exhausted)|insufficient_quota|额度不足|余额不足/.test(text)) { kind = 'quota'; code = code || 'QUOTA_EXHAUSTED' }
  }
  if (!kind && status === 402) { kind = 'quota'; code = code || 'HTTP_402' }
  const exhausted = Boolean(kind) || status === 402
  if (!exhausted) {
    return { exhausted: false, code: '', kind: '', httpStatus: status, message: '', retryAfterMs: null, resetAt: null, suggestedActions: [] }
  }
  let retryAfterMs = scan.retryAfterMs
  let resetAt = null
  if (kind === 'daily') {
    const next = nextBeijingMidnightMs(now)
    resetAt = new Date(next).toISOString()
    if (retryAfterMs === null || retryAfterMs <= 0) retryAfterMs = Math.max(0, next - Number(now))
  }
  const message = scan.messages.find((m) => m && !/^\d+$/.test(m)) || scan.messages[0] || ''
  return {
    exhausted: true,
    code: code || (status === 402 ? 'HTTP_402' : 'QUOTA_EXHAUSTED'),
    kind: kind || 'quota',
    httpStatus: status,
    message: clip(message, 300),
    retryAfterMs: retryAfterMs !== null && Number.isFinite(Number(retryAfterMs)) ? Math.max(0, Number(retryAfterMs)) : null,
    resetAt,
    suggestedActions: suggestedActionsForQuota(kind || 'quota'),
  }
}

/** 读取 Response（只读 clone）并判断是否为配额耗尽；仅检查 402 与 >=400 的非流式响应。 */
export async function classifyQuotaResponse(response, { now = Date.now() } = {}) {
  if (!response || typeof response !== 'object' || !Number.isFinite(Number(response.status))) {
    return { exhausted: false, code: '', kind: '', httpStatus: 0, message: '', retryAfterMs: null, resetAt: null, suggestedActions: [] }
  }
  const status = Number(response.status)
  if (status !== 402 && status < 400) {
    return { exhausted: false, code: '', kind: '', httpStatus: status, message: '', retryAfterMs: null, resetAt: null, suggestedActions: [] }
  }
  let text = ''
  try {
    const clone = typeof response.clone === 'function' ? response.clone() : null
    if (clone) text = await clone.text()
  } catch { /* 读取失败时仍按状态判断 */ }
  let payload
  try { payload = text ? JSON.parse(text) : undefined } catch { payload = undefined }
  let retryAfterMs = null
  try {
    const ra = response.headers?.get?.('retry-after')
    if (ra) retryAfterMs = parseRetryAfterMs(ra)
  } catch { /* ignore */ }
  return classifyQuotaExhaustion({
    status,
    ...(payload !== undefined ? { payload } : {}),
    ...(payload === undefined && text ? { message: text } : {}),
    ...(retryAfterMs !== null ? { retryAfterMs } : {}),
    headers: response.headers,
  }, { now })
}

/** 本地余额判定：daily 与 permanent 都为 0（或唯一可知的总额为 0）时视为耗尽。 */
export function isBalanceExhausted(summary, { dailyFloor = 0, permanentFloor = 0 } = {}) {
  if (!isPlainObject(summary)) return false
  const daily = nonNegNumber(summary.daily)
  const permanent = nonNegNumber(summary.permanent)
  if (daily === null && permanent === null) {
    const total = nonNegNumber(summary.total ?? summary.available)
    return total !== null && total <= 0
  }
  if (daily !== null && permanent !== null) return daily <= dailyFloor && permanent <= permanentFloor
  return daily !== null ? daily <= dailyFloor : permanent <= permanentFloor
}

export function quotaInfoFromSummary(summary, { now = Date.now(), scope = 'personal', dailyFloor = 0, permanentFloor = 0 } = {}) {
  if (!isBalanceExhausted(summary, { dailyFloor, permanentFloor })) {
    return { exhausted: false, code: '', kind: '', httpStatus: 0, message: '', retryAfterMs: null, resetAt: null, suggestedActions: [] }
  }
  const kind = scope === 'team' ? 'team' : 'personal'
  const next = nextBeijingMidnightMs(now)
  return {
    exhausted: true,
    code: 'BALANCE_EXHAUSTED',
    kind,
    httpStatus: 0,
    message: scope === 'team' ? '团队积分余额为 0' : '积分余额为 0',
    retryAfterMs: null,
    resetAt: new Date(next).toISOString(),
    suggestedActions: suggestedActionsForQuota(kind),
  }
}

function switchSucceeded(result) {
  if (result === true) return true
  if (result === false || result === null || result === undefined) return false
  if (isPlainObject(result)) {
    if (result.ok === false) return false
    if (result.ok === true) return true
    return Boolean(result.auth || result.cookie || result.access || result.accountId || result.userId)
  }
  return Boolean(result)
}

async function detectQuotaInCallResult(value, { now = Date.now() } = {}) {
  if (value === null || value === undefined) return null
  if (typeof value === 'object' && typeof value.status === 'number' && typeof value.clone === 'function') {
    return classifyQuotaResponse(value, { now })
  }
  if (isPlainObject(value)) {
    if (value.quotaExhausted === true) return classifyQuotaExhaustion(value.error ?? value, { now })
    if (value.ok === false || value.status >= 400 || value.error) {
      const info = classifyQuotaExhaustion(value, { now })
      if (info.exhausted) return info
    }
  }
  return null
}

/**
 * 付费模型调用 → 配额耗尽时切号重试 → 仍耗尽则回退免费补全通道。
 * @param {object} options
 * @param {(ctx:{attempt:number,switched:boolean})=>Promise<any>} options.call 实际付费调用；
 *        返回 Response 或普通值；抛出带 402/POINTS_* 的错误也可被识别。
 * @param {(info:object, ctx:object)=>Promise<any>|any} [options.fallback] 免费回退（通常是 freeChat）。
 * @param {(info:object, ctx:object)=>any} [options.onQuotaExhausted] 耗尽通知回调。
 * @param {(info:object, ctx:object)=>any} [options.switchAccount] 切号 hook；返回 auth/true/{ok:true} 视为成功。
 * @param {number} [options.maxAccountSwitches=1]
 * @returns {Promise<{ok:boolean, via:'paid'|'free'|null, value:any, info:object|null, switches:number, attempts:object[]}>}
 */
export async function runWithQuotaFallback({
  call,
  fallback = null,
  onQuotaExhausted = null,
  switchAccount = null,
  maxAccountSwitches = 1,
  now = () => Date.now(),
  onAttempt = null,
} = {}) {
  if (typeof call !== 'function') throw new TypeError('runWithQuotaFallback 需要 call 函数')
  const maxSwitches = clampInt(maxAccountSwitches, 0, 10)
  const attempts = []
  let info = null
  let lastValue
  let switches = 0

  for (let attempt = 0; attempt <= maxSwitches; attempt += 1) {
    let value
    let quota = null
    try {
      value = await call({ attempt, switched: attempt > 0 })
      quota = await detectQuotaInCallResult(value, { now: now() })
    } catch (error) {
      const failure = classifyQuotaExhaustion(error, { now: now() })
      if (!failure.exhausted) throw error
      quota = failure
      attempts.push({ attempt, switched: attempt > 0, exhausted: true, code: failure.code, status: error?.status || 0 })
      safeCall(onAttempt, { attempt, exhausted: true, info: failure })
    }
    if (quota === null) quota = { exhausted: false }
    if (!quota.exhausted) {
      if (attempts[attempts.length - 1]?.attempt !== attempt || attempts.length === 0) {
        attempts.push({ attempt, switched: attempt > 0, exhausted: false })
      }
      safeCall(onAttempt, { attempt, exhausted: false, info: null })
      return { ok: true, via: 'paid', value, info: null, switches, attempts }
    }
    if (!attempts.some((a) => a.attempt === attempt && a.exhausted === true)) {
      attempts.push({ attempt, switched: attempt > 0, exhausted: true, code: quota.code })
    }
    lastValue = value
    info = quota
    if (typeof onQuotaExhausted === 'function') safeCall(onQuotaExhausted, quota, { attempt, switches })
    if (typeof switchAccount === 'function' && switches < maxSwitches) {
      let switchedResult
      try {
        switchedResult = await switchAccount(quota, { attempt, exclude: attempt })
      } catch (error) {
        switchedResult = { ok: false, error: error?.message || String(error) }
      }
      if (switchSucceeded(switchedResult)) {
        switches += 1
        attempts.push({ attempt, switched: true })
        safeCall(onAttempt, { attempt, switched: true, info: quota })
        continue
      }
      attempts.push({ attempt, switched: false })
    }
    break
  }

  if (typeof fallback === 'function') {
    const freeValue = await fallback(info, { switches, attempts, originalValue: lastValue })
    return { ok: true, via: 'free', value: freeValue, info, switches, attempts }
  }
  return { ok: false, via: null, value: lastValue, info, switches, attempts }
}

// ─────────────────────────────────────────────────────────────────────────────
// HTTP 头与工作区请求构造
// ─────────────────────────────────────────────────────────────────────────────

export function normalizeCookie(cookie) {
  const raw = String(cookie ?? '').trim().replace(/^cookie:\s*/i, '')
  if (raw === '') return ''
  if (!raw.includes('=')) return `loomy_web_session=${raw}`
  if (/(?:^|;\s*)loomy_web_session=/.test(raw)) return raw
  return `loomy_web_session=${raw}`
}

export function parseRetryAfterMs(value) {
  if (value === null || value === undefined) return null
  const text = String(value).trim()
  if (text === '') return null
  if (/^\d+(?:\.\d+)?$/.test(text)) return Math.max(0, Math.round(Number(text) * 1000))
  const at = Date.parse(text)
  return Number.isFinite(at) ? Math.max(0, at - Date.now()) : null
}

function setHeader(out, name, value) {
  if (value === undefined || value === null || value === '') return
  const lower = String(name).toLowerCase()
  for (const key of Object.keys(out)) {
    if (key.toLowerCase() === lower) delete out[key]
  }
  out[name] = String(value)
}

function mergeHeaders(base, ...sources) {
  const out = { ...(isPlainObject(base) ? base : {}) }
  for (const source of sources) {
    if (!source) continue
    if (typeof source.forEach === 'function' && typeof source.get === 'function') {
      source.forEach((value, key) => setHeader(out, key, value))
      continue
    }
    if (!isPlainObject(source)) continue
    for (const [key, value] of Object.entries(source)) setHeader(out, key, value)
  }
  return out
}

function pickEvidenceHeaders(source) {
  const out = {}
  if (!source) return out
  if (typeof source.forEach === 'function' && typeof source.get === 'function') {
    const token = source.get('X-Loomy-Device-Token')
    const risk = source.get('X-Loomy-Risk-Authorized')
    if (token) out['X-Loomy-Device-Token'] = String(token)
    if (risk) out['X-Loomy-Risk-Authorized'] = String(risk)
    return out
  }
  if (!isPlainObject(source)) return out
  for (const [key, value] of Object.entries(source)) {
    if (value === undefined || value === null || value === '') continue
    const lower = key.toLowerCase()
    if (lower === 'x-loomy-device-token') out['X-Loomy-Device-Token'] = String(value)
    else if (lower === 'x-loomy-risk-authorized') out['X-Loomy-Risk-Authorized'] = String(value)
  }
  return out
}

function authCookieOf(auth) {
  if (!isPlainObject(auth)) return ''
  return normalizeCookie(auth.cookie || auth.refresh || '')
}

function modelTokenOf(auth) {
  if (typeof auth === 'string') return auth.trim()
  if (!isPlainObject(auth)) return ''
  for (const key of ['access', 'session', 'token']) {
    if (typeof auth[key] === 'string' && auth[key].trim()) return auth[key].trim()
  }
  return ''
}

function workspaceBaseFor(auth, fallbackBase) {
  const raw = (isPlainObject(auth) && typeof auth.workspaceBase === 'string' && auth.workspaceBase) || fallbackBase || DEFAULT_WORKSPACE_BASE
  return String(raw).replace(/\/+$/, '')
}

function modelBaseFor(auth, fallbackBase) {
  const raw = (isPlainObject(auth) && typeof auth.modelBaseUrl === 'string' && auth.modelBaseUrl) || fallbackBase || DEFAULT_MODEL_BASE
  return String(raw).replace(/\/+$/, '')
}

function clientHeaderFor(auth, fallback) {
  if (isPlainObject(auth) && typeof auth.clientHeader === 'string' && auth.clientHeader) return auth.clientHeader
  return fallback || DEFAULT_CLIENT_HEADER
}

export function isRewardEvidencePath(path) {
  const rel = String(path ?? '').replace(/^\/+/, '').split('?')[0]
  return REWARD_EVIDENCE_PATHS.some((re) => re.test(rel))
}

/**
 * 构造工作区请求（纯函数，便于单测与 Lead 复用）。
 * 头对齐桌面端 createWorkspaceFetch：Accept + X-Loomy-Client + Cookie + Content-Type +
 * 非 GET/HEAD 的 Origin；奖励 POST（fU）额外附设备证据头与可选 X-Loomy-Reward-Verification。
 */
export function buildWorkspaceRequest({
  auth = null,
  path,
  method = 'GET',
  body,
  headers,
  rewardVerification,
  evidenceHeaders,
  tokenHeader = false,
  clientHeader,
  workspaceBase = DEFAULT_WORKSPACE_BASE,
} = {}) {
  const base = String(workspaceBase || DEFAULT_WORKSPACE_BASE).replace(/\/+$/, '')
  const rel = String(path ?? '').replace(/^\/+/, '')
  const url = `${base}/api/workspace/${rel}`
  const verb = String(method || 'GET').toUpperCase()
  const hasBody = body !== undefined
  const cookie = authCookieOf(auth)
  const token = modelTokenOf(auth)
  const isRewardPost = verb === 'POST' && isRewardEvidencePath(rel)
  const evidence = isRewardPost ? pickEvidenceHeaders(evidenceHeaders) : {}
  const finalHeaders = mergeHeaders({
    Accept: 'application/json',
    'X-Loomy-Client': clientHeader || clientHeaderFor(auth, undefined),
    ...(cookie ? { Cookie: cookie } : {}),
    ...(hasBody ? { 'Content-Type': 'application/json' } : {}),
    ...(verb !== 'GET' && verb !== 'HEAD' ? { Origin: new URL(base).origin } : {}),
    ...(tokenHeader && token ? { token } : {}),
    ...evidence,
    ...(isRewardPost && rewardVerification ? { 'X-Loomy-Reward-Verification': String(rewardVerification) } : {}),
  }, headers)
  return {
    url,
    method: verb,
    headers: finalHeaders,
    ...(hasBody ? { body: JSON.stringify(body), bodyValue: body } : {}),
  }
}

/** 解析工作区统一信封 {success, data, code?, error?}；失败抛 QuotaFarmError（含 challenge/quota/authExpired）。 */
export function parseWorkspaceResponse(payload, status = 200) {
  const httpStatus = Number.isFinite(Number(status)) ? Number(status) : 0
  if (!isPlainObject(payload)) {
    throw new QuotaFarmError(`Loomy 工作区返回了非对象响应（HTTP ${httpStatus}）`, { status: httpStatus, payload })
  }
  if (payload.success === true) return payload.data
  const code = typeof payload.code === 'string' ? payload.code : ''
  if (payload.success === false || code) {
    const message = (typeof payload.error === 'string' && payload.error)
      || (typeof payload.message === 'string' && payload.message)
      || (typeof payload.desc === 'string' && payload.desc)
      || `Loomy 工作区错误（${code || `HTTP ${httpStatus}`}）`
    throw makeApiError(message, { status: httpStatus, code, payload })
  }
  throw makeApiError(`Loomy 工作区响应格式无效（HTTP ${httpStatus}）`, { status: httpStatus, code: '', payload })
}

function makeApiError(message, { status = 0, code = '', payload } = {}) {
  const challenge = code === 'FREE_REWARD_VERIFICATION_REQUIRED' ? normalizeRewardChallenge(payload) : null
  const authExpired = status === 401 || isAuthExpiredCode(code)
  const quota = classifyQuotaExhaustion({ status, code, payload, message }, { now: Date.now() })
  return new QuotaFarmError(message, {
    status,
    code,
    payload,
    challenge,
    authExpired,
    quota: quota.exhausted ? quota : null,
  })
}

// ─────────────────────────────────────────────────────────────────────────────
// 响应归一化
// ─────────────────────────────────────────────────────────────────────────────

export function normalizeDailyCheckIn(raw) {
  if (!isPlainObject(raw)) return null
  const status = String(raw.status ?? '')
  if (!['available', 'claimed', 'inactive'].includes(status)) return null
  const amount = nonNegNumber(raw.amount)
  if (amount === null) return null
  const businessDate = typeof raw.businessDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(raw.businessDate) ? raw.businessDate : ''
  const resetsAt = typeof raw.resetsAt === 'string' && Number.isFinite(Date.parse(raw.resetsAt)) ? raw.resetsAt : ''
  return { status, amount, businessDate, resetsAt }
}

export function normalizeSummary(data) {
  const src = isPlainObject(data) ? data : {}
  const permanent = nonNegNumber(src.permanent)
  const daily = nonNegNumber(src.daily)
  let total = nonNegNumber(src.available ?? src.total)
  if (total === null && permanent !== null && daily !== null) total = permanent + daily
  return { permanent, daily, total, dailyCheckIn: normalizeDailyCheckIn(src.dailyCheckIn) }
}

export function normalizeOnboardingTasks(data) {
  const src = isPlainObject(data) ? data : null
  if (!src || !isPlainObject(src.tasks)) return null
  const tasks = {}
  for (const key of ONBOARDING_KEYS) {
    if (Object.hasOwn(src.tasks, key)) tasks[key] = src.tasks[key] === true
  }
  return {
    tasks,
    earned: nonNegNumber(src.earned) ?? 0,
    total: nonNegNumber(src.total) ?? 0,
    knownKeys: Object.keys(tasks),
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// 奖励验证（FREE_REWARD_VERIFICATION_REQUIRED / Geetest 材料）
// ─────────────────────────────────────────────────────────────────────────────

const VERIFICATION_ID_RE = /^[A-Za-z0-9_.:-]{8,256}$/
const CAPTCHA_ID_RE = /^[A-Za-z0-9_-]{1,128}$/

/**
 * 从任意错误/响应对象中提取奖励验证挑战：
 * 支持顶层、data、payload、rewardProtection.rewardVerification、rewardVerification。
 */
export function normalizeRewardChallenge(source) {
  if (!isPlainObject(source)) return null
  const candidates = [
    source,
    source.data,
    source.payload,
    source.payload?.data,
    source.rewardVerification,
    source.data?.rewardVerification,
    source.rewardProtection?.rewardVerification,
    source.data?.rewardProtection?.rewardVerification,
    source.payload?.rewardVerification,
    source.payload?.data?.rewardVerification,
    source.payload?.rewardProtection?.rewardVerification,
    source.payload?.data?.rewardProtection?.rewardVerification,
    source.error?.rewardVerification,
    source.error?.data,
  ]
  for (const candidate of candidates) {
    if (!isPlainObject(candidate)) continue
    const verificationId = typeof candidate.verificationId === 'string' ? candidate.verificationId : ''
    const captchaId = typeof candidate.captchaId === 'string' ? candidate.captchaId : ''
    if (!verificationId && !captchaId) continue
    let expiresAt = null
    const rawExpires = candidate.expiresAt ?? candidate.expires_at
    if (typeof rawExpires === 'number' && Number.isFinite(rawExpires)) expiresAt = rawExpires
    else if (typeof rawExpires === 'string' && Number.isFinite(Date.parse(rawExpires))) expiresAt = Date.parse(rawExpires)
    return {
      verificationId,
      captchaId,
      expiresAt: expiresAt !== null && Number.isSafeInteger(expiresAt) && expiresAt > 0 ? expiresAt : null,
    }
  }
  return null
}

export function isUsableRewardChallenge(challenge) {
  return isPlainObject(challenge)
    && typeof challenge.verificationId === 'string' && VERIFICATION_ID_RE.test(challenge.verificationId)
    && typeof challenge.captchaId === 'string' && CAPTCHA_ID_RE.test(challenge.captchaId)
    && challenge.expiresAt !== null && Number.isSafeInteger(challenge.expiresAt) && challenge.expiresAt > 0
}

/** 接受 Geetest 结果（snake_case 或 camelCase），归一成 verify 端点 body 的四个字段。 */
export function normalizeVerificationMaterials(input) {
  if (!isPlainObject(input)) return null
  const pick = (...keys) => {
    for (const key of keys) {
      const value = input[key]
      if (typeof value === 'string' && value !== '') return value
      if (typeof value === 'number' && Number.isFinite(value)) return String(value)
    }
    return ''
  }
  const lot_number = pick('lot_number', 'lotNumber')
  const captcha_output = pick('captcha_output', 'captchaOutput')
  const pass_token = pick('pass_token', 'passToken')
  const gen_time = pick('gen_time', 'genTime')
  if (!lot_number || !captcha_output || !pass_token || !gen_time) return null
  return { lot_number, captcha_output, pass_token, gen_time }
}

// ─────────────────────────────────────────────────────────────────────────────
// 免费补全通道（/api/v1/free/assistant/completion）
// ─────────────────────────────────────────────────────────────────────────────

function textOfMessage(message) {
  if (!isPlainObject(message)) return ''
  if (typeof message.text === 'string') return message.text
  if (typeof message.content === 'string') return message.content
  if (Array.isArray(message.content)) {
    return message.content
      .map((part) => {
        if (typeof part === 'string') return part
        if (isPlainObject(part) && typeof part.text === 'string' && (part.type === 'text' || part.type === 'input_text' || part.type === undefined)) return part.text
        return ''
      })
      .filter(Boolean)
      .join('\n')
  }
  return ''
}

/**
 * 把任意对话消息裁成免费补全允许的 context：
 * 只保留 user/assistant 文本；每条 ≤2000 字符；最多 4 条；总长 ≤4000 字符（从最新消息向前保留）。
 */
export function fitFreeContext(messages, { maxMessages = FREE_COMPLETION_CONSTRAINTS.maxMessages, maxText = FREE_COMPLETION_CONSTRAINTS.maxTextChars, maxTotal = FREE_COMPLETION_CONSTRAINTS.maxTotalChars } = {}) {
  const source = Array.isArray(messages) ? messages : []
  const out = []
  for (const item of source) {
    if (!isPlainObject(item)) continue
    if (item.role !== 'user' && item.role !== 'assistant') continue
    const text = textOfMessage(item)
    if (!text) continue
    out.push({ role: item.role, text: sliceChars(text, maxText) })
  }
  const fitted = out.slice(-maxMessages)
  let total = fitted.reduce((sum, m) => sum + charLength(m.text), 0)
  while (fitted.length > 1 && total > maxTotal) {
    total -= charLength(fitted.shift().text)
  }
  if (fitted.length === 1 && total > maxTotal) {
    fitted[0] = { role: fitted[0].role, text: sliceChars(fitted[0].text, maxTotal) }
  }
  return fitted.map((m) => ({ role: m.role, text: m.text }))
}

/** 清洗续写前缀（draft）：单行、无换行/制表/连续空白、≤maxLength 字符、不以空白结尾。 */
export function sanitizeFreeDraft(input, { maxLength = FREE_COMPLETION_CONSTRAINTS.maxDraftChars, from = 'head' } = {}) {
  let text = String(input ?? '')
    .replace(/\r\n?/g, ' ')
    .replace(/[\t\u00a0\u3000]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  if (!text) return ''
  if (charLength(text) > maxLength) {
    text = from === 'tail' ? sliceCharsTail(text, maxLength) : sliceChars(text, maxLength)
  }
  return text.trimEnd()
}

/**
 * 由上下文推导首段 draft（与实测 pattern 一致）：
 * 最后一条 user 文本 + 「。」（若没有句末标点）+「答：」。
 */
export function deriveFreeDraftFromMessages(messages, { suffix = '答：', maxLength = FREE_COMPLETION_CONSTRAINTS.maxDraftChars } = {}) {
  const list = Array.isArray(messages) ? messages : []
  let lastUser = ''
  for (let i = list.length - 1; i >= 0; i -= 1) {
    const m = list[i]
    if (isPlainObject(m) && m.role === 'user') {
      const text = textOfMessage(m)
      if (text) {
        lastUser = text
        break
      }
    }
  }
  if (!lastUser) return DEFAULT_FREE_CHAT_DRAFT
  let base = String(lastUser).replace(/\r\n?/g, ' ').replace(/\s+/g, ' ').trim()
  if (!base) return DEFAULT_FREE_CHAT_DRAFT
  const reserve = 1 + charLength(suffix)
  if (charLength(base) > maxLength - reserve) base = sliceChars(base, maxLength - reserve).trimEnd()
  let draft = base
  if (!/[。！？!?：:；;，,.]$/.test(draft)) draft += '。'
  draft += suffix
  const sanitized = sanitizeFreeDraft(draft, { maxLength })
  return charLength(sanitized) >= FREE_COMPLETION_CONSTRAINTS.minDraftChars ? sanitized : DEFAULT_FREE_CHAT_DRAFT
}

/**
 * 严格构造免费补全 body：只有 {mode, draft?, context} 三个键。
 * 规则（客户端 InputCompletionService + Lead 真机实测）：
 *  - mode ∈ {continue, predict}；
 *  - context：1-4 条 {role: user|assistant, text}，text 非空且 ≤2000 字符，总长 ≤4000，不能有 system/多余字段；
 *  - continue：至少 1 条 user；draft 单行、≥4 字符、≤2000 字符、不以空白结尾；
 *  - predict：不带 draft，context 以 assistant 结尾。
 */
export function buildFreeCompletionBody({ mode = 'continue', draft, context } = {}) {
  if (!FREE_COMPLETION_CONSTRAINTS.modes.includes(mode)) {
    throw new FreeCompletionValidationError('mode 只能为 continue 或 predict', { field: 'mode' })
  }
  if (!Array.isArray(context) || context.length === 0) {
    throw new FreeCompletionValidationError('context 必须是非空数组（1-4 条 user/assistant 消息）', { field: 'context' })
  }
  if (context.length > FREE_COMPLETION_CONSTRAINTS.maxMessages) {
    throw new FreeCompletionValidationError('context 最多 4 条消息', { field: 'context' })
  }
  const normalized = []
  let total = 0
  for (const item of context) {
    if (!isPlainObject(item)) throw new FreeCompletionValidationError('context 条目必须是 {role, text} 对象', { field: 'context' })
    if (item.role !== 'user' && item.role !== 'assistant') {
      throw new FreeCompletionValidationError('context 只允许 user 或 assistant 角色（不能有 system）', { field: 'context.role' })
    }
    if (typeof item.text !== 'string' || item.text.length === 0) {
      throw new FreeCompletionValidationError('context 条目的 text 必须是非空字符串', { field: 'context.text' })
    }
    const len = charLength(item.text)
    if (len > FREE_COMPLETION_CONSTRAINTS.maxTextChars) {
      throw new FreeCompletionValidationError('context 每条 text 最多 2000 字符', { field: 'context.text' })
    }
    total += len
    normalized.push({ role: item.role, text: item.text })
  }
  if (total > FREE_COMPLETION_CONSTRAINTS.maxTotalChars) {
    throw new FreeCompletionValidationError('context 总长度最多 4000 字符', { field: 'context' })
  }
  if (mode === 'continue') {
    if (typeof draft !== 'string') throw new FreeCompletionValidationError('continue 模式的 draft 必须是字符串', { field: 'draft' })
    if (/[\r\n]/.test(draft)) throw new FreeCompletionValidationError('draft 不能包含换行', { field: 'draft' })
    if (/\s$/.test(draft)) throw new FreeCompletionValidationError('draft 不能以空白结尾', { field: 'draft' })
    const len = charLength(draft)
    if (len < FREE_COMPLETION_CONSTRAINTS.minDraftChars) throw new FreeCompletionValidationError('draft 至少 4 个字符', { field: 'draft' })
    if (len > FREE_COMPLETION_CONSTRAINTS.maxDraftChars) throw new FreeCompletionValidationError('draft 最多 2000 字符', { field: 'draft' })
    if (!normalized.some((m) => m.role === 'user')) {
      throw new FreeCompletionValidationError('continue 模式的 context 至少需要一条 user 消息', { field: 'context' })
    }
    return { mode, draft, context: normalized }
  }
  if (draft !== undefined && draft !== null && draft !== '') {
    throw new FreeCompletionValidationError('predict 模式不接受 draft', { field: 'draft' })
  }
  if (normalized[normalized.length - 1].role !== 'assistant') {
    throw new FreeCompletionValidationError('predict 模式的 context 必须以 assistant 消息结尾', { field: 'context' })
  }
  return { mode, context: normalized }
}

/**
 * 构造免费补全请求（纯函数）：POST {modelBase}/free/assistant/completion。
 * 头：Content-Type、Authorization: Bearer <model session>、TurnId、X-Loomy-Device-ID、X-Loomy-Client，
 * 可选设备证据头（X-Loomy-Device-Token / X-Loomy-Risk-Authorized）；无 X-Loomy-Request-Purpose。
 */
export function buildFreeCompletionRequest({
  body,
  mode = 'continue',
  draft,
  context,
  auth = null,
  token,
  modelBaseUrl,
  deviceId,
  evidenceHeaders,
  headers,
  turnId,
  uuid,
  clientHeader = DEFAULT_CLIENT_HEADER,
} = {}) {
  const payload = body !== undefined ? body : buildFreeCompletionBody({ mode, draft, context })
  const tok = (typeof token === 'string' && token.trim()) ? token.trim() : modelTokenOf(auth)
  if (!tok) {
    throw new QuotaFarmError('免费补全需要模型会话 token（请先登录并换取 model-session）', {
      status: 401,
      code: 'NOT_AUTHENTICATED',
      authExpired: true,
    })
  }
  const base = String(modelBaseUrl || (isPlainObject(auth) && auth.modelBaseUrl) || DEFAULT_MODEL_BASE).replace(/\/+$/, '')
  const url = `${base}/${FREE_COMPLETION_PATH}`
  const dev = deviceId ?? (isPlainObject(auth) ? auth.deviceId : '')
  const evidence = pickEvidenceHeaders(evidenceHeaders)
  const finalHeaders = mergeHeaders({}, isPlainObject(headers) ? headers : {}, evidence, {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${tok}`,
    TurnId: turnId || uuidOf(uuid),
    ...(dev ? { 'X-Loomy-Device-ID': String(dev) } : {}),
    'X-Loomy-Client': clientHeader || DEFAULT_CLIENT_HEADER,
  })
  return { url, method: 'POST', headers: finalHeaders, body: payload, bodyText: JSON.stringify(payload) }
}

function parseSseCompletion(text) {
  let content = ''
  let usage = null
  let model = ''
  let sawChoice = false
  for (const rawLine of String(text).split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line.startsWith('data:')) continue
    const data = line.slice(5).trim()
    if (!data || data === '[DONE]') continue
    let payload
    try { payload = JSON.parse(data) } catch { continue }
    if (isPlainObject(payload) && typeof payload.model === 'string' && payload.model) model = payload.model
    if (isPlainObject(payload?.usage)) usage = payload.usage
    const choice = Array.isArray(payload?.choices) ? payload.choices[0] : null
    if (!choice) continue
    sawChoice = true
    const delta = choice.delta?.content ?? choice.message?.content ?? choice.text
    if (typeof delta === 'string') content += delta
  }
  if (!sawChoice && !usage && !content) return null
  return { choices: [{ message: { content } }], usage, model }
}

function parseFreeCompletionPayload(text, status) {
  const raw = String(text ?? '')
  let payload
  try {
    payload = raw ? JSON.parse(raw) : undefined
  } catch {
    payload = undefined
  }
  if (!isPlainObject(payload)) {
    const sse = parseSseCompletion(raw)
    if (sse) payload = sse
  }
  if (!isPlainObject(payload)) {
    const error = new QuotaFarmError(`免费补全返回非 JSON 响应（HTTP ${status}）`, { status })
    error.retryableFree = true
    throw error
  }
  // 业务错误可能 HTTP 200 + 旧信封 {code, desc}
  const code = typeof payload.code === 'string' ? payload.code : ''
  if (code && code !== '000000' && !Array.isArray(payload.choices)) {
    const message = (typeof payload.desc === 'string' && payload.desc)
      || (typeof payload.message === 'string' && payload.message)
      || (typeof payload.error?.message === 'string' && payload.error.message)
      || `免费补全业务错误（${code}）`
    const quota = classifyQuotaExhaustion({ status, code, payload, message })
    throw new QuotaFarmError(message, {
      status: status >= 400 ? status : 502,
      code,
      payload,
      authExpired: status === 401 || isAuthExpiredCode(code),
      quota: quota.exhausted ? quota : null,
    })
  }
  const choice = Array.isArray(payload.choices) ? payload.choices[0] : null
  const contentRaw = choice?.message?.content ?? choice?.text ?? choice?.delta?.content
  const content = typeof contentRaw === 'string' ? contentRaw : ''
  const usage = isPlainObject(payload.usage) ? payload.usage : null
  const consumedRaw = usage ? (usage.points_consumed ?? usage.credit ?? 0) : 0
  const pointsConsumed = Number.isFinite(Number(consumedRaw)) ? Number(consumedRaw) : 0
  const model = typeof payload.model === 'string' ? payload.model : ''
  return { content, usage, pointsConsumed, model, raw: payload }
}

/**
 * 发送一次免费补全（内部/高级用法）：校验 body、发请求、解析 choices[0].message.content。
 * 失败抛 QuotaFarmError（402/POINTS_* 会带 .quota；401 带 .authExpired）。
 */
export async function sendFreeCompletion({
  fetchImpl = globalThis.fetch,
  auth = null,
  token,
  modelBaseUrl,
  deviceId,
  evidenceHeaders,
  headers,
  body,
  mode = 'continue',
  draft,
  context,
  turnId,
  uuid,
  clientHeader,
  timeoutMs = FREE_COMPLETION_CONSTRAINTS.defaultTimeoutMs,
  maxResponseBytes = FREE_COMPLETION_CONSTRAINTS.maxResponseBytes,
  signal,
} = {}) {
  if (typeof fetchImpl !== 'function') throw new TypeError('sendFreeCompletion 需要 fetchImpl')
  throwIfAborted(signal)
  const request = buildFreeCompletionRequest({
    body, mode, draft, context, auth, token, modelBaseUrl, deviceId, evidenceHeaders, headers, turnId, uuid, clientHeader,
  })
  const signals = []
  if (signal) signals.push(signal)
  const timeout = Number(timeoutMs)
  if (Number.isFinite(timeout) && timeout > 0) signals.push(AbortSignal.timeout(timeout))
  let response
  try {
    response = await fetchImpl(request.url, {
      method: request.method,
      headers: request.headers,
      body: request.bodyText,
      redirect: 'error',
      cache: 'no-store',
      ...(signals.length > 0 ? { signal: signals.length === 1 ? signals[0] : AbortSignal.any(signals) } : {}),
    })
  } catch (error) {
    if (signal?.aborted) throw error
    const timeoutError = error && (error.name === 'TimeoutError' || error.name === 'AbortError')
    const wrapped = new QuotaFarmError(
      timeoutError ? `免费补全请求超时（${Number.isFinite(timeout) ? timeout : 0}ms）` : `连接免费补全失败：${clip(error?.message ?? error, 200)}`,
      { status: 0, code: timeoutError ? 'FREE_COMPLETION_TIMEOUT' : 'FREE_COMPLETION_NETWORK', cause: error },
    )
    wrapped.retryableFree = true
    throw wrapped
  }
  const text = await response.text().catch(() => '')
  if (!response.ok) {
    let payload
    try { payload = text ? JSON.parse(text) : undefined } catch { payload = undefined }
    const code = (isPlainObject(payload) && typeof payload.code === 'string' && payload.code)
      || (isPlainObject(payload?.error) && typeof payload.error.code === 'string' && payload.error.code)
      || ''
    const message = (isPlainObject(payload) && (
      (typeof payload.error === 'string' && payload.error)
      || (typeof payload.error?.message === 'string' && payload.error.message)
      || (typeof payload.message === 'string' && payload.message)
      || (typeof payload.desc === 'string' && payload.desc)
    )) || clip(text, 240) || `免费补全 HTTP ${response.status}`
    const quota = classifyQuotaExhaustion({ status: response.status, code, payload, message, headers: response.headers }, { now: Date.now() })
    throw new QuotaFarmError(message, {
      status: response.status,
      code,
      payload,
      authExpired: response.status === 401 || isAuthExpiredCode(code),
      quota: quota.exhausted ? quota : null,
      retryAfterMs: parseRetryAfterMs(response.headers?.get?.('retry-after')),
    })
  }
  if (text.length > maxResponseBytes) {
    throw new QuotaFarmError(`免费补全响应超过 ${maxResponseBytes} 字节上限`, { status: response.status, code: 'FREE_COMPLETION_TOO_LARGE' })
  }
  const parsed = parseFreeCompletionPayload(text, response.status)
  return {
    ...parsed,
    text: parsed.content,
    charged: parsed.pointsConsumed > 0,
  }
}

function resolveEvidenceForFree(options, auth) {
  const source = options.evidenceHeaders
  if (source !== undefined) {
    if (typeof source === 'function') return Promise.resolve(source(auth)).then((value) => pickEvidenceHeaders(value))
    return pickEvidenceHeaders(source)
  }
  if (typeof options.getEvidenceHeaders === 'function') {
    return Promise.resolve(options.getEvidenceHeaders(auth)).then((value) => pickEvidenceHeaders(value))
  }
  return {}
}

function isRetryableFreeError(error) {
  if (!(error instanceof QuotaFarmError)) return false
  if (error.authExpired || (error.quota && error.quota.exhausted)) return false
  return Boolean(error.retryableFree)
}

function prepareFreeInput(options = {}) {
  const mode = options.mode === undefined ? 'continue' : options.mode
  if (!FREE_COMPLETION_CONSTRAINTS.modes.includes(mode)) {
    throw new FreeCompletionValidationError('mode 只能为 continue 或 predict', { field: 'mode' })
  }
  const rawMessages = Array.isArray(options.messages)
    ? options.messages
    : (Array.isArray(options.context) ? options.context : (typeof options.prompt === 'string' ? [{ role: 'user', text: options.prompt }] : []))
  if (!rawMessages.length) throw new FreeCompletionValidationError('需要 messages（context）', { field: 'messages' })
  let context
  if (Array.isArray(options.context)) {
    // 显式传 context 时按严格规则（不自动裁剪）构造，错误由 buildFreeCompletionBody 抛出
    context = options.context
  } else {
    context = fitFreeContext(rawMessages)
    if (mode === 'continue' && !context.some((m) => m.role === 'user')) {
      if (typeof options.prompt === 'string' && options.prompt.trim()) {
        context = fitFreeContext([...context, { role: 'user', text: options.prompt }])
      } else {
        throw new FreeCompletionValidationError('continue 模式的 context 至少需要一条 user 消息', { field: 'context' })
      }
    }
    if (mode === 'predict' && context.length > 0 && context[context.length - 1].role !== 'assistant') {
      throw new FreeCompletionValidationError('predict 模式的 context 必须以 assistant 消息结尾', { field: 'context' })
    }
  }
  let draft
  if (mode === 'continue') {
    if (options.draft !== undefined && options.draft !== null && options.draft !== '') {
      draft = sanitizeFreeDraft(options.draft)
    } else {
      draft = deriveFreeDraftFromMessages(Array.isArray(context) ? context : [])
    }
  }
  const body = buildFreeCompletionBody({ mode, draft, context })
  return { mode, body, draft: mode === 'continue' ? draft : undefined, context: body.context }
}

/**
 * 单次免费补全（结构化返回，不抛业务异常）：
 * 成功 {ok:true, content, text, usage, pointsConsumed, charged, model, raw, mode, draft, context}；
 * 失败 {ok:false, kind, code, status, message, quota?, retryAfterMs?}。
 */
export async function freeCompletion(options = {}) {
  try {
    const prepared = prepareFreeInput(options)
    const auth = options.auth !== undefined && options.auth !== null
      ? await Promise.resolve(options.auth)
      : (typeof options.getAuth === 'function' ? await Promise.resolve(options.getAuth()) : null)
    const token = modelTokenOf(options.token ?? auth)
    if (!token) {
      return { ok: false, kind: 'not-authenticated', code: 'NOT_AUTHENTICATED', status: 401, message: '免费补全需要模型会话 token（请先登录并换取 model-session）' }
    }
    const evidenceHeaders = await resolveEvidenceForFree(options, auth)
    const result = await sendFreeCompletion({
      fetchImpl: options.fetchImpl || globalThis.fetch,
      token,
      modelBaseUrl: options.modelBaseUrl || (isPlainObject(auth) && auth.modelBaseUrl) || DEFAULT_MODEL_BASE,
      deviceId: options.deviceId ?? (isPlainObject(auth) ? auth.deviceId : undefined),
      evidenceHeaders,
      headers: typeof options.headers === 'function' ? await options.headers(auth) : options.headers,
      body: prepared.body,
      turnId: options.turnId,
      uuid: options.uuid,
      clientHeader: options.clientHeader,
      timeoutMs: options.timeoutMs ?? FREE_COMPLETION_CONSTRAINTS.defaultTimeoutMs,
      maxResponseBytes: options.maxResponseBytes ?? FREE_COMPLETION_CONSTRAINTS.maxResponseBytes,
      signal: options.signal,
    })
    return {
      ok: true,
      content: result.content,
      text: result.content,
      usage: result.usage,
      pointsConsumed: result.pointsConsumed,
      charged: result.charged,
      model: result.model,
      raw: result.raw,
      mode: prepared.mode,
      draft: prepared.draft,
      context: prepared.context,
    }
  } catch (error) {
    return failureFromError(error)
  }
}

/** 清理模型续写文本（chat 模式）：去标签/NO_SUGGESTION/成对引号/回显 draft，保留换行。 */
export function cleanFreeContinuation(raw, draft = '') {
  let text = String(raw ?? '').replace(/<\/?(?:已回答|已输入|回答|续写)\s*>/gi, '')
  if (/^\s*NO_SUGGESTION\b/i.test(text)) return ''
  text = text.trim()
  if (text.length >= 2) {
    const first = text[0]
    const last = text[text.length - 1]
    const pairs = { '"': '"', '「': '」', '『': '』', '“': '”', '‘': '’' }
    if (pairs[first] === last) text = text.slice(1, -1)
  }
  const prefix = String(draft ?? '')
  if (prefix && text.startsWith(prefix)) text = text.slice(prefix.length)
  return text.replace(/^\n+/, '')
}

/** 客户端 InputCompletionService 同款清洗/截断（continue ≤15 字符，predict ≤40 字符，只留首行）。 */
export function clientCleanCompletion(raw, draft = '', mode = 'continue') {
  const markerless = String(raw ?? '').replace(/<\/?(?:已回答|已输入|回答|续写)\s*>/gi, '').trimEnd()
  if (/^\s*NO_SUGGESTION\b/i.test(markerless)) return ''
  let text = markerless.trimStart()
  if (text.length >= 2) {
    const first = text[0]
    const last = text[text.length - 1]
    const pairs = { '"': '"', '「': '」', '『': '』', '“': '”', '‘': '’' }
    if (pairs[first] === last) text = text.slice(1, -1)
  }
  if (mode === 'predict') text = text.trimStart()
  const prefix = mode === 'continue' ? String(draft ?? '').slice(-2000) : ''
  if (prefix && text.startsWith(prefix)) text = text.slice(prefix.length)
  text = text.split(/\r?\n/)[0].replace(/[\t\u00a0\u3000]+/g, ' ').replace(/ {2,}/g, ' ')
  if (!text.trim() || charLength(text) > (mode === 'continue' ? 15 : 40)) return ''
  return text
}

/**
 * 免费补全分段续写（核心免费通道）。
 *
 * 做法（已由 Lead 真机实测）：首段 draft 用「用户问题。答：」，之后每段 draft 用已累计文本的尾部
 * （单行、≤2000 字符、去掉换行/尾部空白），context 保持不变，每次调用最多约 15 completion tokens、
 * points_consumed=0，逐段拼接成更长输出。
 *
 * 去重/防重复：空片、与上一片相同、已累计文本以该片结尾 → 停止；可选 stopSequences / stopWhen / maxChars。
 * 失败会抛出带 .partialText/.pieces/.calls 的 QuotaFarmError 或 FreeCompletionValidationError。
 *
 * @param {object} options
 * @param {Array<{role:string,text?:string,content?:any}>} options.messages 上下文（自动裁剪到 4 条/总 4000 字符）
 * @param {number} [options.maxSegments=8] 最多续写段数（1-64）
 * @param {string} [options.draft] 首段前缀；缺省由最后一条 user 文本推导「…。答：」
 * @param {number} [options.maxChars=2000] 累计文本上限
 * @param {string} [options.mode='continue'] continue（分段）或 predict（单次）
 * @param {object|string} [options.auth] 认证对象（access/session + modelBaseUrl/deviceId）或裸 token
 * @param {(auth?:any)=>Promise<any>|any} [options.getAuth] 未传 auth 时每段重新取（便于续期/切号）
 * @param {typeof fetch} [options.fetchImpl]
 */
export async function freeChat(options = {}) {
  if (!isPlainObject(options)) throw new FreeCompletionValidationError('freeChat 需要参数对象')
  const mode = options.mode === undefined ? 'continue' : options.mode
  if (!FREE_COMPLETION_CONSTRAINTS.modes.includes(mode)) throw new FreeCompletionValidationError('mode 只能为 continue 或 predict', { field: 'mode' })
  const maxSegments = clampInt(options.maxSegments ?? options.maxCalls ?? FREE_COMPLETION_CONSTRAINTS.defaultMaxSegments, 1, FREE_COMPLETION_CONSTRAINTS.maxSegmentsCap)
  const segmentLimit = mode === 'predict' ? 1 : maxSegments
  const maxChars = clampInt(options.maxChars ?? FREE_COMPLETION_CONSTRAINTS.defaultMaxChars, 4, 20000)
  const timeoutMs = Number.isFinite(Number(options.timeoutMs)) ? Number(options.timeoutMs) : FREE_COMPLETION_CONSTRAINTS.defaultTimeoutMs
  const maxRetriesPerSegment = clampInt(options.maxRetriesPerSegment ?? 1, 0, 3)
  const minIntervalMs = clampInt(options.minIntervalMs ?? 0, 0, 10000)
  const sleepImpl = typeof options.sleep === 'function' ? options.sleep : defaultSleep
  const signal = options.signal
  const fetchImpl = options.fetchImpl || globalThis.fetch
  if (typeof fetchImpl !== 'function') throw new TypeError('freeChat 需要 fetchImpl')

  const rawMessages = Array.isArray(options.messages)
    ? options.messages
    : (Array.isArray(options.context) ? options.context : (typeof options.prompt === 'string' ? [{ role: 'user', text: options.prompt }] : []))
  if (!rawMessages.length) throw new FreeCompletionValidationError('freeChat 需要 messages（context）', { field: 'messages' })

  let context
  let draft
  if (Array.isArray(options.context)) {
    context = options.context
    draft = mode === 'continue'
      ? (options.draft !== undefined && options.draft !== null && options.draft !== '' ? sanitizeFreeDraft(options.draft) : deriveFreeDraftFromMessages(context))
      : undefined
  } else {
    context = fitFreeContext(rawMessages)
    if (!context.length) throw new FreeCompletionValidationError('context 中没有可用的 user/assistant 文本消息', { field: 'context' })
    if (mode === 'continue' && !context.some((m) => m.role === 'user')) {
      if (typeof options.prompt === 'string' && options.prompt.trim()) context = fitFreeContext([...context, { role: 'user', text: options.prompt }])
      else throw new FreeCompletionValidationError('continue 模式的 context 至少需要一条 user 消息', { field: 'context' })
    }
    if (mode === 'predict' && context[context.length - 1].role !== 'assistant') {
      throw new FreeCompletionValidationError('predict 模式的 context 必须以 assistant 消息结尾', { field: 'context' })
    }
    draft = mode === 'continue'
      ? (options.draft !== undefined && options.draft !== null && options.draft !== '' ? sanitizeFreeDraft(options.draft) : deriveFreeDraftFromMessages(context))
      : undefined
  }
  // 首段就按严格规则校验（continue 的 draft 至少 4 字符；predict 不能带 draft）
  buildFreeCompletionBody({ mode, draft, context })

  const pieces = []
  let accumulated = ''
  let calls = 0
  let pointsConsumed = 0
  let lastUsage = null
  let model = ''
  let stopReason = ''
  const stopSequences = Array.isArray(options.stopSequences) ? options.stopSequences.filter((s) => typeof s === 'string' && s.length > 0) : []
  const cleanMode = options.clean === 'client' ? 'client' : 'chat'

  const resolveAuth = async () => {
    if (options.token !== undefined && options.token !== null && options.token !== '') return options.token
    if (options.auth !== undefined && options.auth !== null) return await Promise.resolve(options.auth)
    if (typeof options.getAuth === 'function') return await Promise.resolve(options.getAuth())
    return null
  }

  try {
    for (let segment = 0; segment < segmentLimit; segment += 1) {
      throwIfAborted(signal)
      const auth = await resolveAuth()
      const token = modelTokenOf(options.token ?? auth)
      if (!token) {
        throw new QuotaFarmError('免费补全需要模型会话 token（请先登录并换取 model-session）', {
          status: 401,
          code: 'NOT_AUTHENTICATED',
          authExpired: true,
        })
      }
      const body = buildFreeCompletionBody({ mode, draft, context })
      const evidenceHeaders = await resolveEvidenceForFree(options, auth)
      const resolvedHeaders = typeof options.headers === 'function' ? await options.headers(auth) : options.headers
      let result
      let attempt = 0
      for (;;) {
        try {
          result = await sendFreeCompletion({
            fetchImpl,
            token,
            modelBaseUrl: options.modelBaseUrl || (isPlainObject(auth) && auth.modelBaseUrl) || DEFAULT_MODEL_BASE,
            deviceId: options.deviceId ?? (isPlainObject(auth) ? auth.deviceId : undefined),
            evidenceHeaders,
            headers: resolvedHeaders,
            body,
            turnId: options.turnId,
            uuid: options.uuid,
            clientHeader: options.clientHeader,
            timeoutMs,
            maxResponseBytes: options.maxResponseBytes ?? FREE_COMPLETION_CONSTRAINTS.maxResponseBytes,
            signal,
          })
          break
        } catch (error) {
          if (attempt < maxRetriesPerSegment && isRetryableFreeError(error) && !signal?.aborted) {
            attempt += 1
            await sleepImpl(Math.max(100, minIntervalMs), signal)
            continue
          }
          throw error
        }
      }
      calls += 1
      pointsConsumed += Number(result.pointsConsumed) || 0
      lastUsage = result.usage ?? lastUsage
      model = result.model || model
      const piece = cleanMode === 'client'
        ? clientCleanCompletion(result.content, draft, mode)
        : cleanFreeContinuation(result.content, draft)
      if (!piece) {
        stopReason = 'empty'
        break
      }
      if (pieces.length > 0 && (piece === pieces[pieces.length - 1] || accumulated.endsWith(piece))) {
        stopReason = 'repeated'
        break
      }
      accumulated += piece
      pieces.push(piece)
      safeCall(options.onDelta, piece, accumulated, segment + 1, { model, pointsConsumed })
      if (charLength(accumulated) > maxChars) {
        accumulated = sliceChars(accumulated, maxChars)
        stopReason = 'max-chars'
        break
      }
      let stopHit = null
      for (const seq of stopSequences) {
        const idx = accumulated.indexOf(seq)
        if (idx >= 0) {
          accumulated = accumulated.slice(0, idx + seq.length)
          stopHit = seq
          break
        }
      }
      if (stopHit !== null) {
        stopReason = 'stop-sequence'
        break
      }
      if (typeof options.stopWhen === 'function') {
        let stopNow = false
        try { stopNow = options.stopWhen(accumulated, piece, segment + 1) === true } catch { stopNow = false }
        if (stopNow) {
          stopReason = 'stop-condition'
          break
        }
      }
      if (segment + 1 >= segmentLimit) {
        stopReason = 'max-segments'
        break
      }
      if (mode === 'continue') {
        const nextDraft = sanitizeFreeDraft(accumulated, { maxLength: FREE_COMPLETION_CONSTRAINTS.maxDraftChars, from: 'tail' })
        if (charLength(nextDraft) < FREE_COMPLETION_CONSTRAINTS.minDraftChars) {
          stopReason = 'draft-too-short'
          break
        }
        if (nextDraft === draft) {
          stopReason = 'repeated'
          break
        }
        draft = nextDraft
      }
      if (minIntervalMs > 0) await sleepImpl(minIntervalMs, signal)
    }
  } catch (error) {
    if (error && typeof error === 'object') {
      try {
        error.partialText = accumulated
        error.pieces = pieces.slice()
        error.calls = calls
        error.stopReason = 'error'
      } catch { /* 只读宿主可能不允许挂属性 */ }
    }
    throw error
  }

  if (!stopReason) stopReason = segmentLimit <= 1 ? 'max-segments' : 'max-segments'
  return {
    ok: true,
    text: accumulated,
    content: accumulated,
    pieces,
    calls,
    segments: pieces.length,
    stopReason,
    stoppedBy: stopReason,
    model,
    usage: lastUsage,
    pointsConsumed,
    charged: pointsConsumed > 0,
    draft: mode === 'continue' ? draft : undefined,
    context,
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// 状态（可 JSON 持久化）
// ─────────────────────────────────────────────────────────────────────────────

export function createQuotaFarmState() {
  return {
    version: 1,
    accounts: {},
  }
}

export function createSchedulerState() {
  return {
    version: 1,
    lastRunDate: '',
    attemptDate: '',
    attemptsToday: 0,
    failures: 0,
    lastAttemptAt: 0,
    lastResult: null,
    lastError: null,
  }
}

export function accountKeyOf(auth) {
  if (!isPlainObject(auth)) return 'default'
  const id = auth.userId || auth.accountId || auth.phone || ''
  return id ? String(id) : 'default'
}

function ensureFarmState(state) {
  if (!isPlainObject(state)) return createQuotaFarmState()
  if (typeof state.version !== 'number') state.version = 1
  if (!isPlainObject(state.accounts)) state.accounts = {}
  return state
}

function ensureAccountState(state, accountKey) {
  ensureFarmState(state)
  let acc = state.accounts[accountKey]
  if (!isPlainObject(acc)) {
    acc = { firstLoginProcessed: false, onboardingDone: {}, daily: {}, redeemedCodes: {}, onboardingCheckedDate: '', activationDone: false, updatedAt: 0 }
    state.accounts[accountKey] = acc
  }
  if (typeof acc.firstLoginProcessed !== 'boolean') acc.firstLoginProcessed = false
  if (!isPlainObject(acc.onboardingDone)) acc.onboardingDone = {}
  if (!isPlainObject(acc.daily)) acc.daily = {}
  if (!isPlainObject(acc.redeemedCodes)) acc.redeemedCodes = {}
  if (typeof acc.onboardingCheckedDate !== 'string') acc.onboardingCheckedDate = ''
  if (typeof acc.activationDone !== 'boolean') acc.activationDone = false
  if (typeof acc.updatedAt !== 'number') acc.updatedAt = 0
  return acc
}

// ─────────────────────────────────────────────────────────────────────────────
// QuotaFarm
// ─────────────────────────────────────────────────────────────────────────────

/**
 * 创建配额农场。调用方注入：
 *  - fetchImpl            fetch 实现（默认 globalThis.fetch）
 *  - getAuth()            () => auth | Promise<auth>（含 cookie/refresh、access、userId、deviceId、modelBaseUrl…）
 *  - workspaceBase/modelBase/clientHeader  可选覆盖
 *  - headersForGrant(auth, {timeoutMs, signal})  奖励路径设备证据头（可触发 silent 采集；返回 X-Loomy-Device-Token 等）
 *  - evidenceHeaders(auth)  仅缓存证据头（用于免费补全，不触发采集）
 *  - solveVerification(challenge, {signal, attempt})  Geetest 验证回调：返回 {lot_number,captcha_output,pass_token,gen_time} 或 null（取消）
 *  - switchAccount(info, ctx)  账号/身份切换 hook；返回新 auth / true / {ok:true}
 *  - onQuotaExhausted(info, ctx)  配额耗尽通知
 *  - state               可持久化的状态对象（createQuotaFarmState()）
 *  - now/sleep/timeoutMs/grantTimeoutMs/maxVerifyAttempts 可选
 */
export function createQuotaFarm(deps = {}) {
  const fetchImpl = deps.fetchImpl || globalThis.fetch
  if (typeof fetchImpl !== 'function') throw new TypeError('createQuotaFarm 需要 fetchImpl')
  const getAuthDep = typeof deps.getAuth === 'function' ? deps.getAuth : null
  const now = typeof deps.now === 'function' ? () => Number(deps.now()) : () => Date.now()
  const sleep = typeof deps.sleep === 'function' ? deps.sleep : defaultSleep
  const timeoutMs = Number.isFinite(Number(deps.timeoutMs)) ? Number(deps.timeoutMs) : DEFAULT_TIMEOUT_MS
  const grantTimeoutMs = Number.isFinite(Number(deps.grantTimeoutMs)) ? Number(deps.grantTimeoutMs) : 12_000
  const maxVerifyAttempts = clampInt(deps.maxVerifyAttempts ?? 3, 1, 6)
  const state = ensureFarmState(deps.state || createQuotaFarmState())
  const log = typeof deps.log === 'function' ? deps.log : () => {}
  const emit = (event) => {
    if (typeof deps.onEvent === 'function') safeCall(deps.onEvent, event)
  }
  const getAuthSafe = async () => {
    if (!getAuthDep) return null
    try {
      const auth = await Promise.resolve().then(() => getAuthDep())
      return auth && (typeof auth === 'string' || isPlainObject(auth)) ? auth : null
    } catch (error) {
      log(`[quotafarm] getAuth 失败：${clip(error?.message ?? error, 160)}`)
      return null
    }
  }
  const notAuthenticated = (message = '请先登录 Loomy（缺少 Cookie / 会话）') => ({
    ok: false,
    kind: 'not-authenticated',
    code: 'NOT_AUTHENTICATED',
    status: 401,
    message,
  })

  async function evidenceForGrant(auth, { signal } = {}) {
    try {
      if (typeof deps.headersForGrant === 'function') {
        const h = await deps.headersForGrant(auth, { timeoutMs: grantTimeoutMs, signal })
        return pickEvidenceHeaders(h)
      }
      if (typeof deps.evidenceHeaders === 'function') return pickEvidenceHeaders(await deps.evidenceHeaders(auth))
      if (isPlainObject(deps.evidenceHeaders)) return pickEvidenceHeaders(deps.evidenceHeaders)
    } catch (error) {
      log(`[quotafarm] 取设备证据头失败（忽略，照常请求）：${clip(error?.message ?? error, 160)}`)
    }
    return {}
  }

  async function evidenceForModel(auth) {
    try {
      if (typeof deps.evidenceHeaders === 'function') return pickEvidenceHeaders(await deps.evidenceHeaders(auth))
      if (isPlainObject(deps.evidenceHeaders)) return pickEvidenceHeaders(deps.evidenceHeaders)
      if (typeof deps.headersFor === 'function') return pickEvidenceHeaders(await deps.headersFor(auth))
    } catch { /* 证据头可选 */ }
    return {}
  }

  async function ws(auth, path, { method = 'GET', body, headers, rewardVerification, signal, timeoutMs: callTimeoutMs, evidenceHeaders, skipEvidence = false } = {}) {
    const verb = String(method || 'GET').toUpperCase()
    let evidence = evidenceHeaders
    if (evidence === undefined && verb === 'POST' && !skipEvidence && isRewardEvidencePath(path)) {
      evidence = await evidenceForGrant(auth, { signal })
    }
    const request = buildWorkspaceRequest({
      auth,
      path,
      method: verb,
      body,
      headers,
      rewardVerification,
      evidenceHeaders: evidence,
      tokenHeader: deps.tokenHeader === true,
      clientHeader: clientHeaderFor(auth, deps.clientHeader),
      workspaceBase: workspaceBaseFor(auth, deps.workspaceBase),
    })
    const signals = []
    if (signal) signals.push(signal)
    const effectiveTimeout = Number.isFinite(Number(callTimeoutMs)) ? Number(callTimeoutMs) : timeoutMs
    if (effectiveTimeout > 0) signals.push(AbortSignal.timeout(effectiveTimeout))
    let response
    try {
      response = await fetchImpl(request.url, {
        method: request.method,
        headers: request.headers,
        ...(request.body !== undefined ? { body: request.body } : {}),
        redirect: 'error',
        cache: 'no-store',
        ...(signals.length > 0 ? { signal: signals.length === 1 ? signals[0] : AbortSignal.any(signals) } : {}),
      })
    } catch (error) {
      if (signal?.aborted) throw error
      throw new QuotaFarmError(`连接 Loomy 工作区失败：${clip(error?.message ?? error, 200)}`, { status: 0, cause: error })
    }
    const text = await response.text().catch(() => '')
    const retryAfterMs = parseRetryAfterMs(response.headers?.get?.('retry-after'))
    let payload
    try { payload = JSON.parse(text) } catch { payload = undefined }
    if (payload === undefined) {
      if (!response.ok) {
        const quota = classifyQuotaExhaustion({ status: response.status, message: text, headers: response.headers }, { now: now() })
        throw new QuotaFarmError(`Loomy 工作区返回 HTTP ${response.status}：${clip(text, 200) || '空响应'}`, {
          status: response.status,
          retryAfterMs,
          authExpired: response.status === 401,
          quota: quota.exhausted ? quota : null,
        })
      }
      throw new QuotaFarmError('Loomy 工作区返回了非 JSON 响应', { status: response.status })
    }
    try {
      return parseWorkspaceResponse(payload, response.status)
    } catch (error) {
      if (error instanceof QuotaFarmError) {
        if (error.retryAfterMs === null || error.retryAfterMs === undefined) error.retryAfterMs = retryAfterMs
        if (!error.quota) {
          const quota = classifyQuotaExhaustion({ status: response.status, code: error.code, payload, message: error.message }, { now: now() })
          if (quota.exhausted) error.quota = quota
        }
        throw error
      }
      throw error
    }
  }

  /**
   * 奖励调用通用流程：执行 perform(verificationId)；
   * 成功响应里可检测到验证挑战（detectChallenge，用于 first-login 的 rewardProtection.rewardVerification），
   * 或抛 FREE_REWARD_VERIFICATION_REQUIRED（带 challenge）。
   *  - 未注入 solveVerification：返回 {ok:false, kind:'needs-verification', challenge, resume(materials)}；
   *  - 注入了 solveVerification：取材料 → POST reward-verification/verify → 带 X-Loomy-Reward-Verification 重放；
   *    验证 INVALID 可重试 maxVerifyAttempts 次；取消返回 kind:'cancelled'。
   */
  async function executeWithRewardVerification({ auth, perform, detectChallenge = null, signal, path = 'reward' }) {
    const challengeResult = async (rawChallenge, originalError) => {
      const challenge = normalizeRewardChallenge(rawChallenge)
      if (!challenge || !isUsableRewardChallenge(challenge)) {
        throw new QuotaFarmError('领取奖励需要安全验证，但 Loomy 未返回完整验证参数', {
          status: originalError?.status || 409,
          code: 'FREE_REWARD_VERIFICATION_UNAVAILABLE',
          challenge: challenge || undefined,
        })
      }
      if (challenge.expiresAt !== null && challenge.expiresAt <= now()) {
        throw new QuotaFarmError('安全验证已过期，请重新领取', {
          status: 400,
          code: 'FREE_REWARD_VERIFICATION_INVALID',
          challenge,
        })
      }
      const verifyAndReplay = async (materialsInput, opts = {}) => {
        const materials = normalizeVerificationMaterials(materialsInput)
        if (!materials) {
          throw new QuotaFarmError('安全验证材料无效（需要 lot_number/captcha_output/pass_token/gen_time）', {
            status: 400,
            code: 'FREE_REWARD_VERIFICATION_INVALID',
            challenge,
          })
        }
        const effSignal = opts.signal ?? signal
        if (challenge.expiresAt !== null && challenge.expiresAt <= now()) {
          throw new QuotaFarmError('安全验证已过期，请重新领取', {
            status: 400,
            code: 'FREE_REWARD_VERIFICATION_INVALID',
            challenge,
          })
        }
        // reward-verification/verify 不在 fU 列表里：不带设备证据头、不带 Reward-Verification 头。
        await ws(auth, 'points/reward-verification/verify', {
          method: 'POST',
          body: { verificationId: challenge.verificationId, ...materials },
          signal: effSignal,
          skipEvidence: true,
        })
        const data = await perform(challenge.verificationId, { signal: effSignal })
        return { ok: true, data, verified: true, verificationId: challenge.verificationId }
      }
      const resume = async (materialsInput, opts = {}) => verifyAndReplay(materialsInput, opts)
      if (typeof deps.solveVerification !== 'function') {
        return { ok: false, kind: 'needs-verification', challenge, resume }
      }
      let lastError = null
      for (let attempt = 0; attempt < maxVerifyAttempts; attempt += 1) {
        throwIfAborted(signal)
        let materialsRaw
        try {
          materialsRaw = await deps.solveVerification({ ...challenge }, { signal, attempt, reward: path })
        } catch (error) {
          const code = String(error?.code || '')
          if (code === 'CAPTCHA_CANCELLED' || code === 'FREE_REWARD_VERIFICATION_CANCELLED' || error?.name === 'AbortError') {
            return { ok: false, kind: 'cancelled', code: 'FREE_REWARD_VERIFICATION_CANCELLED', message: REWARD_ERROR_CODES.FREE_REWARD_VERIFICATION_CANCELLED, challenge }
          }
          throw new QuotaFarmError(`安全验证回调失败：${clip(error?.message ?? error, 200)}`, {
            status: 0,
            code: 'FREE_REWARD_VERIFICATION_UNAVAILABLE',
            challenge,
            cause: error,
          })
        }
        if (materialsRaw === null || materialsRaw === undefined || materialsRaw === false) {
          return { ok: false, kind: 'cancelled', code: 'FREE_REWARD_VERIFICATION_CANCELLED', message: REWARD_ERROR_CODES.FREE_REWARD_VERIFICATION_CANCELLED, challenge }
        }
        try {
          return await verifyAndReplay(materialsRaw)
        } catch (error) {
          if (error instanceof QuotaFarmError && error.code === 'FREE_REWARD_VERIFICATION_INVALID'
            && attempt < maxVerifyAttempts - 1 && (challenge.expiresAt === null || challenge.expiresAt > now())) {
            lastError = error
            continue
          }
          throw error
        }
      }
      throw lastError || new QuotaFarmError(REWARD_ERROR_CODES.FREE_REWARD_VERIFICATION_INVALID, {
        status: 400,
        code: 'FREE_REWARD_VERIFICATION_INVALID',
        challenge,
      })
    }

    let first
    try {
      first = await perform('', { signal })
    } catch (error) {
      if (error instanceof QuotaFarmError && error.code === 'FREE_REWARD_VERIFICATION_REQUIRED') {
        return await challengeResult(error.challenge, error)
      }
      throw error
    }
    const inline = detectChallenge ? detectChallenge(first) : null
    if (inline) return await challengeResult(inline, null)
    return { ok: true, data: first, verified: false, verificationId: '' }
  }

  function attachDomainResume(result, normalizeOk, extra = {}) {
    if (result && result.ok === false && result.kind === 'needs-verification' && typeof result.resume === 'function') {
      const inner = result.resume
      return {
        ...result,
        ...extra,
        resume: async (materialsInput, opts = {}) => {
          try {
            return normalizeOk(await inner(materialsInput, opts))
          } catch (error) {
            return mapRewardError(error, extra)
          }
        },
      }
    }
    if (result && result.ok === false) return { ...result, ...extra }
    return normalizeOk(result)
  }

  async function summaryFor(auth, { signal } = {}) {
    if (!authCookieOf(auth)) throw new QuotaFarmError('请先登录 Loomy（缺少 loomy_web_session Cookie）', { status: 401, code: 'NOT_AUTHENTICATED', authExpired: true })
    const data = await ws(auth, 'auth/points-summary', { signal })
    return normalizeSummary(data)
  }

  async function claimDailyCheckInFor(auth, options = {}) {
    const { signal } = options
    const today = beijingDateString(new Date(now()))
    const businessDate = options.businessDate === undefined || options.businessDate === null ? today : options.businessDate
    if (typeof businessDate !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(businessDate)) {
      return { ok: false, kind: 'invalid', code: 'INVALID_BUSINESS_DATE', status: 0, message: '签到日期无效（需要 YYYY-MM-DD）' }
    }
    let summary = isPlainObject(options.summary) ? options.summary : null
    if (!summary && options.verifySummary !== false) {
      try {
        summary = await summaryFor(auth, { signal })
      } catch (error) {
        if (error instanceof QuotaFarmError && error.authExpired) return failureFromError(error)
        // 摘要读取失败（非登录失效）不阻塞签到：直接尝试 POST（服务端幂等）。
      }
    }
    if (!options.force && summary?.dailyCheckIn?.status === 'claimed' && summary.dailyCheckIn.businessDate === businessDate) {
      return {
        ok: true,
        kind: 'already-claimed',
        skipped: true,
        status: 'claimed',
        amount: summary.dailyCheckIn.amount,
        dailyCheckIn: summary.dailyCheckIn,
        businessDate,
        verified: false,
      }
    }
    const extra = { businessDate }
    const normalizeOk = (r) => {
      if (!r || r.ok !== true) return r
      const data = isPlainObject(r.data) ? r.data : {}
      const dailyCheckIn = normalizeDailyCheckIn(data.dailyCheckIn)
      if (!dailyCheckIn) return { ...failureFromError(new QuotaFarmError('签到响应格式无效', { status: 0 })), ...extra }
      if (dailyCheckIn.status === 'claimed') {
        return {
          ok: true,
          kind: 'claimed',
          status: 'claimed',
          amount: dailyCheckIn.amount,
          dailyCheckIn,
          businessDate,
          verified: r.verified === true,
          ...(r.verificationId ? { verificationId: r.verificationId } : {}),
          message: `签到成功，获得 ${dailyCheckIn.amount} 每日积分`,
          data,
        }
      }
      if (dailyCheckIn.status === 'inactive') {
        return { ok: true, kind: 'inactive', skipped: true, status: 'inactive', dailyCheckIn, businessDate, verified: r.verified === true, data, message: '签到未开放' }
      }
      return { ok: false, kind: 'unconfirmed', status: dailyCheckIn.status, dailyCheckIn, businessDate, message: '签到请求已发出，但状态仍是待签到' }
    }
    try {
      const r = await executeWithRewardVerification({
        auth,
        signal,
        path: 'daily-check-in',
        perform: (verificationId, o = {}) => ws(auth, 'points/daily-check-in', {
          method: 'POST',
          body: { businessDate },
          rewardVerification: verificationId || undefined,
          signal: o.signal ?? signal,
        }),
      })
      return attachDomainResume(r, normalizeOk, extra)
    } catch (error) {
      const failure = mapRewardError(error, extra)
      if (failure.code === 'DAILY_CHECK_IN_INACTIVE') {
        return { ok: true, kind: 'inactive', skipped: true, code: 'DAILY_CHECK_IN_INACTIVE', status: failure.status, message: failure.message || '签到未开放', businessDate }
      }
      return failure
    }
  }

  async function claimFirstLoginFor(auth, { signal } = {}) {
    const normalizeOk = (r) => {
      if (!r || r.ok !== true) return r
      const data = isPlainObject(r.data) ? r.data : {}
      const protection = isPlainObject(data.rewardProtection) ? data.rewardProtection : {}
      const alreadyProcessed = data.alreadyProcessed === true
      const rewardGranted = typeof protection.rewardGranted === 'boolean'
        ? protection.rewardGranted
        : (typeof data.rewardGranted === 'boolean' ? data.rewardGranted : undefined)
      let kind
      if (alreadyProcessed) kind = 'already-processed'
      else if (rewardGranted === false) kind = 'not-granted'
      else kind = 'claimed'
      const pick = (key) => (data[key] !== undefined ? data[key] : protection[key])
      const reward = {}
      for (const key of ['dailyQuota', 'dailyConsumed', 'registerReward', 'inviteeReward', 'inviterReward', 'invitationCodes']) {
        const value = pick(key)
        if (value !== undefined) reward[key] = value
      }
      return {
        ok: true,
        kind,
        alreadyProcessed,
        ...(rewardGranted !== undefined ? { rewardGranted } : {}),
        rewardProtection: protection,
        reward,
        data,
        verified: r.verified === true,
        ...(r.verificationId ? { verificationId: r.verificationId } : {}),
      }
    }
    try {
      const r = await executeWithRewardVerification({
        auth,
        signal,
        path: 'first-login',
        detectChallenge: (data) => {
          if (!isPlainObject(data)) return null
          const candidate = data.rewardProtection?.rewardVerification ?? data.rewardVerification ?? null
          return isPlainObject(candidate) ? candidate : null
        },
        perform: (verificationId, o = {}) => ws(auth, 'points/first-login', {
          method: 'POST',
          body: {},
          rewardVerification: verificationId || undefined,
          signal: o.signal ?? signal,
        }),
      })
      return attachDomainResume(r, normalizeOk)
    } catch (error) {
      return mapRewardError(error)
    }
  }

  async function claimActivationFor(auth, { inviteCode, signal } = {}) {
    const raw = typeof inviteCode === 'string' ? inviteCode.trim() : ''
    if (!raw || raw.length > 128 || /[\x00-\x1f\x7f]/.test(raw)) {
      return { ok: false, kind: 'invalid', code: 'INVALID_INVITE_CODE', status: 0, message: '邀请码无效' }
    }
    const normalizeOk = (r) => {
      if (!r || r.ok !== true) return r
      const data = isPlainObject(r.data) ? r.data : {}
      const activated = data.activated === true
      const alreadyActivated = data.alreadyActivated === true
      if (typeof data.activated !== 'boolean' && typeof data.alreadyActivated !== 'boolean') {
        return { ok: false, kind: 'failed', status: 0, message: '邀请激活响应格式无效', data }
      }
      return {
        ok: true,
        kind: alreadyActivated ? 'already-activated' : (activated ? 'activated' : 'not-activated'),
        activated,
        alreadyActivated,
        data,
        verified: r.verified === true,
        ...(r.verificationId ? { verificationId: r.verificationId } : {}),
      }
    }
    try {
      const r = await executeWithRewardVerification({
        auth,
        signal,
        path: 'activation',
        perform: (verificationId, o = {}) => ws(auth, 'points/activation', {
          method: 'POST',
          body: { inviteCode: raw },
          rewardVerification: verificationId || undefined,
          signal: o.signal ?? signal,
        }),
      })
      return attachDomainResume(r, normalizeOk)
    } catch (error) {
      return mapRewardError(error)
    }
  }

  async function redeemCodeFor(auth, { code, signal } = {}) {
    const raw = typeof code === 'string' ? code.trim() : ''
    if (!raw || raw.length > 128 || /[\x00-\x1f\x7f]/.test(raw)) {
      return { ok: false, kind: 'invalid', code: 'INVALID_REDEMPTION_CODE', status: 0, message: '兑换码无效' }
    }
    const normalizeOk = (r) => {
      if (!r || r.ok !== true) return r
      const data = isPlainObject(r.data) ? r.data : {}
      const redeemed = data.redeemed === true
      const points = nonNegNumber(data.points) ?? 0
      return {
        ok: true,
        kind: redeemed ? 'redeemed' : 'not-redeemed',
        redeemed,
        points,
        targetType: typeof data.targetType === 'string' ? data.targetType : '',
        senderName: typeof data.senderName === 'string' ? data.senderName : '',
        data,
        verified: r.verified === true,
        ...(r.verificationId ? { verificationId: r.verificationId } : {}),
      }
    }
    try {
      const r = await executeWithRewardVerification({
        auth,
        signal,
        path: 'redeem',
        perform: (verificationId, o = {}) => ws(auth, 'points/redemption-codes/redeem', {
          method: 'POST',
          body: { code: raw },
          rewardVerification: verificationId || undefined,
          signal: o.signal ?? signal,
        }),
      })
      return attachDomainResume(r, normalizeOk)
    } catch (error) {
      return mapRewardError(error)
    }
  }

  async function claimPetWorkRewardFor(auth, options = {}) {
    const { signal } = options
    const body = options.body === undefined ? {} : options.body
    if (!isPlainObject(body)) return { ok: false, kind: 'invalid', code: 'INVALID_PET_WORK_BODY', status: 0, message: 'pet-work/rewards 请求体必须是对象' }
    const normalizeOk = (r) => {
      if (!r || r.ok !== true) return r
      return { ok: true, kind: 'ok', data: r.data, verified: r.verified === true, ...(r.verificationId ? { verificationId: r.verificationId } : {}) }
    }
    try {
      const r = await executeWithRewardVerification({
        auth,
        signal,
        path: 'pet-work',
        perform: (verificationId, o = {}) => ws(auth, 'pet-work/rewards', {
          method: 'POST',
          body,
          rewardVerification: verificationId || undefined,
          signal: o.signal ?? signal,
        }),
      })
      return attachDomainResume(r, normalizeOk)
    } catch (error) {
      return mapRewardError(error)
    }
  }

  async function onboardingTasksFor(auth, { signal } = {}) {
    try {
      const data = await ws(auth, 'onboarding/tasks', { signal })
      const normalized = normalizeOnboardingTasks(data)
      if (!normalized) return { ok: false, kind: 'failed', status: 0, message: '引导任务响应格式无效', data }
      return { ok: true, ...normalized, data }
    } catch (error) {
      return failureFromError(error)
    }
  }

  async function claimOnboardingTaskFor(auth, key, options = {}) {
    if (typeof key !== 'string' || !ONBOARDING_KEYS.includes(key)) {
      return { ok: false, kind: 'invalid', code: 'UNKNOWN_TASK_KEY', status: 400, message: `未知的 task key：${String(key)}`, key: typeof key === 'string' ? key : '' }
    }
    const { signal } = options
    const extra = { key }
    const retryDelayMs = Number.isFinite(Number(options.retryDelayMs)) ? Math.max(0, Number(options.retryDelayMs)) : 3000
    const retryIncomplete = options.retryIncomplete !== false
    const wait = typeof options.retryWait === 'function' ? options.retryWait : sleep
    const normalizeOk = (r) => {
      if (!r || r.ok !== true) return r
      const data = isPlainObject(r.data) ? r.data : {}
      const alreadyCompleted = data.alreadyCompleted === true
      const balance = nonNegNumber(data.balance)
      return {
        ok: true,
        kind: alreadyCompleted ? 'already-completed' : 'claimed',
        key,
        alreadyCompleted,
        earned: balance,
        balance,
        data,
        verified: r.verified === true,
        ...(r.verificationId ? { verificationId: r.verificationId } : {}),
      }
    }
    const runOnce = async () => {
      try {
        const r = await executeWithRewardVerification({
          auth,
          signal,
          path: `onboarding:${key}`,
          perform: (verificationId, o = {}) => ws(auth, 'onboarding/tasks/complete', {
            method: 'POST',
            body: { key },
            rewardVerification: verificationId || undefined,
            signal: o.signal ?? signal,
          }),
        })
        return attachDomainResume(r, normalizeOk, extra)
      } catch (error) {
        return mapRewardError(error, extra)
      }
    }
    let result = await runOnce()
    if (result && result.ok === false && result.kind === 'incomplete' && retryIncomplete && VERIFIED_ONBOARDING_KEYS.includes(key)) {
      try {
        await wait(retryDelayMs, signal)
      } catch {
        return result
      }
      result = await runOnce()
    }
    return result
  }

  async function farmOnboardingFor(auth, options = {}) {
    const acc = ensureAccountState(state, accountKeyOf(auth))
    const { signal } = options
    const force = options.force === true
    let discovery
    try {
      const data = await ws(auth, 'onboarding/tasks', { signal })
      const normalized = normalizeOnboardingTasks(data)
      if (!normalized) {
        return { ok: false, kind: 'failed', discovered: false, results: [], claimedKeys: [], failedKeys: [], hardFailures: [], pending: [], remainingKeys: [], stopReason: 'invalid-response', message: '引导任务响应格式无效', tasks: {}, earned: 0, total: 0 }
      }
      discovery = normalized
    } catch (error) {
      const failure = failureFromError(error)
      return { ...failure, discovered: false, results: [], claimedKeys: [], failedKeys: [], hardFailures: [], pending: [], remainingKeys: [], stopReason: 'discovery-failed', tasks: {}, earned: 0, total: 0 }
    }
    let candidates = ONBOARDING_KEYS.filter((key) => Object.hasOwn(discovery.tasks, key) && discovery.tasks[key] !== true)
    if (Array.isArray(options.keys)) candidates = candidates.filter((key) => options.keys.includes(key))
    // 本地去重：已领取/已确认完成的 key 不再重复提交（服务端也可能仍是旧值）；
    // force 只用于绕过「今天已扫描」缓存，不会绕过这里的本地去重（需要重放可用 options.ignoreLocalDone=true）。
    candidates = candidates.filter((key) => options.ignoreLocalDone === true || !acc.onboardingDone[key])
    const requestedMax = Number.isFinite(Number(options.maxTasks)) ? Math.max(0, Math.floor(Number(options.maxTasks))) : candidates.length
    const limit = Math.min(candidates.length, requestedMax)
    const results = []
    const claimedKeys = []
    const failedKeys = []
    const hardFailures = []
    const pending = []
    let stopReason = ''
    for (let i = 0; i < limit; i += 1) {
      if (signal?.aborted) {
        stopReason = 'aborted'
        break
      }
      const key = candidates[i]
      const r = await claimOnboardingTaskFor(auth, key, {
        signal,
        retryIncomplete: options.retryIncomplete !== false,
        retryDelayMs: options.retryDelayMs,
        retryWait: options.retryWait,
      })
      results.push(r)
      if (r.ok && (r.kind === 'claimed' || r.kind === 'already-completed')) {
        acc.onboardingDone[key] = true
        claimedKeys.push(key)
        safeCall(options.onTask, r)
        emit({ type: 'onboarding-claimed', key, kind: r.kind, balance: r.balance })
      } else if (r.kind === 'needs-verification') {
        pending.push({ action: 'onboarding', key, challenge: r.challenge })
        failedKeys.push(key)
        if (options.continueOnVerification !== true) {
          stopReason = 'needs-verification'
          break
        }
      } else {
        failedKeys.push(key)
        if (!['incomplete', 'rejected', 'cancelled', 'needs-verification'].includes(r.kind)) hardFailures.push(r)
        if (r.kind === 'auth-expired' || r.kind === 'rate-limited') {
          stopReason = r.kind
          break
        }
      }
    }
    if (!stopReason) stopReason = limit < candidates.length ? 'max-tasks' : 'done'
    const remainingKeys = ONBOARDING_KEYS.filter((key) => Object.hasOwn(discovery.tasks, key) && discovery.tasks[key] !== true && !acc.onboardingDone[key])
    const fatal = results.find((r) => r.kind === 'auth-expired' || r.kind === 'rate-limited') || null
    const ok = !fatal && hardFailures.length === 0
    return {
      ok,
      kind: fatal ? fatal.kind : (hardFailures.length > 0 ? 'failed' : (stopReason === 'needs-verification' ? 'needs-verification' : 'ok')),
      discovered: true,
      tasks: discovery.tasks,
      earned: discovery.earned,
      total: discovery.total,
      results,
      claimedKeys,
      failedKeys,
      hardFailures,
      pending,
      remainingKeys,
      stopReason,
      ...(fatal ? { code: fatal.code, status: fatal.status, message: fatal.message, retryAfterMs: fatal.retryAfterMs } : {}),
      ...(hardFailures.length > 0 && !fatal ? { code: hardFailures[0].code || '', status: hardFailures[0].status || 0, message: hardFailures[0].message || '' } : {}),
    }
  }

  async function invitationsFor(auth, { signal } = {}) {
    try {
      const [inv, act] = await Promise.all([
        ws(auth, 'invitation-codes', { signal }),
        ws(auth, 'points/activation', { signal }),
      ])
      const rawList = Array.isArray(inv?.list) ? inv.list : []
      const list = rawList
        .filter((item) => isPlainObject(item) && typeof item.inviteCode === 'string')
        .map((item) => ({
          inviteCode: item.inviteCode,
          usedCount: nonNegNumber(item.usedCount) ?? 0,
          maxUses: nonNegNumber(item.maxUses) ?? 0,
          status: typeof item.status === 'number' ? String(item.status) : String(item.status ?? ''),
        }))
      const actObj = isPlainObject(act) ? act : {}
      return {
        ok: true,
        list,
        activated: actObj.activated === true,
        appliedInvitationCode: typeof actObj.appliedInvitationCode === 'string' ? actObj.appliedInvitationCode : '',
      }
    } catch (error) {
      return failureFromError(error)
    }
  }

  async function teamBalanceFor(auth, { signal } = {}) {
    try {
      const raw = await ws(auth, 'team/points/balance', { signal })
      const data = isPlainObject(raw) ? raw : {}
      return {
        ok: true,
        teamId: typeof data.teamId === 'string' ? data.teamId : '',
        available: nonNegNumber(data.currentBalance ?? data.available),
        totalEarned: nonNegNumber(data.totalEarned),
        totalConsumed: nonNegNumber(data.totalConsumed),
        dailyLimitPoints: nonNegNumber(data.dailyLimitPoints),
        dailyConsumedPoints: nonNegNumber(data.dailyConsumedPoints),
        dailyRemainingPoints: nonNegNumber(data.dailyRemainingPoints),
        dailyLimitEnabled: data.dailyLimitEnabled === true,
        timezone: typeof data.dailyLimitTimezone === 'string' ? data.dailyLimitTimezone : '',
        data,
      }
    } catch (error) {
      return failureFromError(error)
    }
  }

  async function teamDailyLimitFor(auth, { signal } = {}) {
    try {
      const raw = await ws(auth, 'team/points/daily-limit', { signal })
      const data = isPlainObject(raw) ? raw : {}
      return {
        ok: true,
        teamId: typeof data.teamId === 'string' ? data.teamId : '',
        enabled: data.enabled === true,
        dailyLimitPoints: nonNegNumber(data.dailyLimitPoints) ?? 0,
        timezone: typeof data.timezone === 'string' ? data.timezone : 'Asia/Shanghai',
        data,
      }
    } catch (error) {
      return failureFromError(error)
    }
  }

  async function setTeamDailyLimitFor(auth, { enabled, dailyLimitPoints, timezone = 'Asia/Shanghai', signal } = {}) {
    if (typeof enabled !== 'boolean') return { ok: false, kind: 'invalid', code: 'INVALID_DAILY_LIMIT', status: 0, message: '每日限额设置无效（enabled 必须是布尔值）' }
    const limit = Number(dailyLimitPoints)
    if (!Number.isSafeInteger(limit) || limit < (enabled ? 1 : 0)) return { ok: false, kind: 'invalid', code: 'INVALID_DAILY_LIMIT', status: 0, message: '每日限额设置无效（dailyLimitPoints 必须是非负整数，开启时至少为 1）' }
    const tz = typeof timezone === 'string' && timezone.trim() ? timezone.trim() : 'Asia/Shanghai'
    try {
      const data = await ws(auth, 'team/points/daily-limit', {
        method: 'PUT',
        body: { enabled, dailyLimitPoints: limit, timezone: tz },
        signal,
      })
      const out = isPlainObject(data) ? data : {}
      return {
        ok: true,
        teamId: typeof out.teamId === 'string' ? out.teamId : '',
        enabled: out.enabled === true,
        dailyLimitPoints: nonNegNumber(out.dailyLimitPoints) ?? 0,
        timezone: typeof out.timezone === 'string' ? out.timezone : tz,
        data,
      }
    } catch (error) {
      return failureFromError(error)
    }
  }

  /**
   * 每日/一次性奖励编排（按账号 + 北京时间日期幂等）：
   *   summary → first-login（每账号一次）→ daily-check-in（summary 已签则跳过）
   *   → onboarding 任务（每账号每天最多扫描一次，逐 key 去重）→ 可选 activation/redeem/pet-work。
   * 单个步骤失败会写入 errors 并继续；登录失效则提前结束。返回值同时缓存到 state（成功时今日不再重复执行）。
   */
  async function runDaily(options = {}) {
    const auth = options.auth || await getAuthSafe()
    if (!auth) return { ...notAuthenticated(), date: beijingDateString(new Date(now())), errors: [], pending: [] }
    if (!authCookieOf(auth)) return { ...notAuthenticated(), date: beijingDateString(new Date(now())), errors: [], pending: [] }
    const key = accountKeyOf(auth)
    const date = beijingDateString(new Date(now()))
    const acc = ensureAccountState(state, key)
    const force = options.force === true
    const reason = typeof options.reason === 'string' ? options.reason : 'manual'
    const { signal } = options
    if (!force && acc.daily[date] && acc.daily[date].completed === true && isPlainObject(acc.daily[date].report)) {
      return { ...acc.daily[date].report, ok: true, skipped: true, skipReason: 'already-completed-today', reason }
    }
    const report = {
      ok: true,
      skipped: false,
      date,
      accountKey: key,
      reason,
      firstLogin: null,
      checkIn: null,
      onboarding: null,
      petWork: null,
      activation: null,
      redemptions: [],
      summaryBefore: null,
      summaryAfter: null,
      quota: null,
      quotaExhausted: false,
      claimedPoints: 0,
      pending: [],
      errors: [],
      authExpired: false,
    }
    const errors = report.errors
    const pending = report.pending
    const pushPending = (action, result, extra = {}) => {
      if (result && result.kind === 'needs-verification') pending.push({ action, ...extra, challenge: result.challenge || null })
    }
    const pushError = (step, result) => {
      if (!result) return
      errors.push({ step, kind: result.kind || 'failed', code: result.code || '', status: result.status || 0, message: result.message || '', retryAfterMs: result.retryAfterMs ?? null })
    }
    const isBenign = (result) => Boolean(result) && (result.ok === true || ['needs-verification', 'cancelled', 'incomplete', 'rejected', 'inactive', 'already-activated', 'already-completed', 'not-granted'].includes(result.kind))

    // 0) summary before
    try {
      report.summaryBefore = await summaryFor(auth, { signal })
    } catch (error) {
      const failure = failureFromError(error)
      if (failure.kind === 'auth-expired') {
        report.ok = false
        report.authExpired = true
        pushError('summary-before', failure)
        acc.daily[date] = { completed: false, at: now(), report: jsonSafe(report) }
        acc.updatedAt = now()
        return report
      }
      // 非登录失效：记录但不阻塞（签到/首次登录可独立尝试）
      pushError('summary-before', failure)
    }

    // 1) first-login
    if (options.includeFirstLogin !== false && (force || !acc.firstLoginProcessed)) {
      try {
        const r = await claimFirstLoginFor(auth, { signal })
        report.firstLogin = r
        if (r.kind === 'needs-verification') pushPending('first-login', r)
        else if (r.kind === 'auth-expired') {
          report.authExpired = true
          pushError('first-login', r)
        } else if (r.ok) {
          if (r.alreadyProcessed || r.rewardGranted === true) acc.firstLoginProcessed = true
        } else if (!isBenign(r)) pushError('first-login', r)
      } catch (error) {
        const failure = failureFromError(error)
        report.firstLogin = failure
        if (failure.kind === 'auth-expired') report.authExpired = true
        pushError('first-login', failure)
      }
    }
    emit({ type: 'step', step: 'first-login', ok: Boolean(report.firstLogin?.ok), loop: false })

    // 2) daily check-in
    if (!report.authExpired && options.includeCheckIn !== false) {
      try {
        const r = await claimDailyCheckInFor(auth, {
          businessDate: options.businessDate,
          summary: report.summaryBefore,
          signal,
          verifySummary: options.verifySummary,
        })
        report.checkIn = r
        if (r.kind === 'needs-verification') pushPending('daily-check-in', r)
        else if (r.kind === 'auth-expired') {
          report.authExpired = true
          pushError('daily-check-in', r)
        } else if (r.ok) {
          if (r.kind === 'claimed' && Number.isFinite(Number(r.amount))) report.claimedPoints += Number(r.amount) || 0
        } else if (!isBenign(r)) pushError('daily-check-in', r)
      } catch (error) {
        const failure = failureFromError(error)
        report.checkIn = failure
        if (failure.kind === 'auth-expired') report.authExpired = true
        pushError('daily-check-in', failure)
      }
    }

    // 3) onboarding tasks（每天最多发现一次；hard failure 不记 checked，允许后续重试）
    if (!report.authExpired && options.includeOnboarding !== false) {
      if (!force && acc.onboardingCheckedDate === date) {
        report.onboarding = { ok: true, skipped: true, skipReason: 'already-checked-today', results: [], claimedKeys: [], failedKeys: [], pending: [] }
      } else {
        try {
          const r = await farmOnboardingFor(auth, { ...(isPlainObject(options.onboarding) ? options.onboarding : {}), force, signal })
          report.onboarding = r
          if (r.discovered) {
            const hard = Array.isArray(r.hardFailures) ? r.hardFailures : []
            const fatal = r.kind === 'auth-expired' || r.kind === 'rate-limited' || r.discovered === false
            if (!fatal && hard.length === 0) acc.onboardingCheckedDate = date
            for (const p of Array.isArray(r.pending) ? r.pending : []) pending.push(p)
            for (const h of hard) {
              if (h.kind === 'auth-expired') report.authExpired = true
              pushError(`onboarding:${h.key || '?'}`, h)
            }
            if (r.kind === 'auth-expired') {
              report.authExpired = true
              pushError('onboarding', r)
            } else if (r.kind === 'rate-limited') {
              pushError('onboarding', r)
            } else if (fatal && r.discovered === false) {
              pushError('onboarding', r)
            }
          } else {
            if (r.kind === 'auth-expired') report.authExpired = true
            pushError('onboarding', r)
          }
        } catch (error) {
          const failure = failureFromError(error)
          report.onboarding = failure
          if (failure.kind === 'auth-expired') report.authExpired = true
          pushError('onboarding', failure)
        }
      }
    }

    // 4) 可选：pet-work rewards（服务端 body 未知；默认不启用）
    if (!report.authExpired && isPlainObject(options.petWork) && options.petWork.enabled === true) {
      try {
        const r = await claimPetWorkRewardFor(auth, { body: options.petWork.body, signal })
        report.petWork = r
        if (r.kind === 'needs-verification') pushPending('pet-work', r)
        else if (r.kind === 'auth-expired') {
          report.authExpired = true
          pushError('pet-work', r)
        } else if (!isBenign(r)) pushError('pet-work', r)
      } catch (error) {
        const failure = failureFromError(error)
        report.petWork = failure
        if (failure.kind === 'auth-expired') report.authExpired = true
        pushError('pet-work', failure)
      }
    }

    // 5) 可选：邀请码激活（一次性）
    const inviteCode = typeof options.inviteCode === 'string' && options.inviteCode.trim() ? options.inviteCode.trim() : ''
    if (!report.authExpired && inviteCode && (force || !acc.activationDone)) {
      try {
        const r = await claimActivationFor(auth, { inviteCode, signal })
        report.activation = r
        if (r.kind === 'needs-verification') pushPending('activation', r)
        else if (r.kind === 'auth-expired') {
          report.authExpired = true
          pushError('activation', r)
        } else if (r.ok && (r.activated || r.alreadyActivated)) acc.activationDone = true
        else if (!isBenign(r)) pushError('activation', r)
      } catch (error) {
        const failure = failureFromError(error)
        report.activation = failure
        if (failure.kind === 'auth-expired') report.authExpired = true
        pushError('activation', failure)
      }
    }

    // 6) 可选：兑换码（去重；已兑换过的 code 不再重复提交）
    const codes = Array.isArray(options.redemptionCodes) ? options.redemptionCodes.filter((c) => typeof c === 'string' && c.trim()) : []
    for (const rawCode of codes) {
      if (report.authExpired) break
      const code = rawCode.trim()
      if (acc.redeemedCodes[code]) {
        report.redemptions.push({ ok: true, skipped: true, skipReason: 'already-redeemed-local', code })
        continue
      }
      try {
        const r = await redeemCodeFor(auth, { code, signal })
        report.redemptions.push(r)
        if (r.kind === 'needs-verification') {
          pushPending('redeem', r, { code })
          break
        }
        if (r.kind === 'auth-expired') {
          report.authExpired = true
          pushError('redeem', r)
          break
        }
        if (r.ok && r.redeemed) acc.redeemedCodes[code] = true
        else if (!isBenign(r)) pushError('redeem', r)
        if (r.kind === 'rate-limited') break
      } catch (error) {
        const failure = failureFromError(error)
        report.redemptions.push({ ...failure, code })
        if (failure.kind === 'auth-expired') report.authExpired = true
        pushError('redeem', failure)
      }
    }

    // 7) summary after + 余额耗尽提示
    try {
      report.summaryAfter = await summaryFor(auth, { signal })
    } catch (error) {
      const failure = failureFromError(error)
      if (failure.kind === 'auth-expired') report.authExpired = true
    }
    const balanceSummary = report.summaryAfter || report.summaryBefore
    if (balanceSummary) {
      const info = quotaInfoFromSummary(balanceSummary, { now: now() })
      if (info.exhausted) {
        report.quota = info
        report.quotaExhausted = true
        safeCall(deps.onQuotaExhausted, info, { source: 'runDaily', accountKey: key })
      }
    }

    report.ok = !report.authExpired && errors.length === 0
    const cached = jsonSafe(report)
    acc.daily[date] = { completed: report.ok, at: now(), report: cached }
    acc.updatedAt = now()
    emit({ type: 'daily-done', date, accountKey: key, ok: report.ok, errors: errors.length })
    return report
  }

  async function handleQuotaExhausted(input, options = {}) {
    const info = isPlainObject(input) && input.exhausted === true && Array.isArray(input.suggestedActions)
      ? input
      : classifyQuotaExhaustion(input, { now: now() })
    if (!info.exhausted) return { exhausted: false, info, switched: false, switchResult: null, switchError: null, refill: null }
    if (typeof deps.onQuotaExhausted === 'function') safeCall(deps.onQuotaExhausted, info, options)
    let switched = false
    let switchResult = null
    let switchError = null
    if (options.switchAccount !== false && options.doSwitch !== false && typeof deps.switchAccount === 'function') {
      try {
        switchResult = await deps.switchAccount(info, { reason: info.kind, exclude: options.exclude })
        switched = switchSucceeded(switchResult)
      } catch (error) {
        switchError = clip(error?.message ?? error, 200)
      }
    }
    let refill = null
    const wantRefill = options.refill === true || (options.refill !== false && deps.autoRefillOnQuota === true)
    if (wantRefill && info.kind !== 'team' && info.kind !== 'daily') {
      try {
        refill = await runDaily({ force: false, reason: 'quota-exhausted-refill', signal: options.signal })
      } catch (error) {
        refill = failureFromError(error)
      }
    }
    emit({ type: 'quota-exhausted', info, switched, refill: Boolean(refill) })
    return { exhausted: true, info, switched, switchResult, switchError, refill }
  }

  async function checkQuota(options = {}) {
    const auth = options.auth || await getAuthSafe()
    if (!auth) return { ...notAuthenticated(), exhausted: false, info: { exhausted: false }, summary: null }
    let summary
    try {
      summary = await summaryFor(auth, { signal: options.signal })
    } catch (error) {
      const failure = failureFromError(error)
      return { ...failure, exhausted: false, info: { exhausted: false }, summary: null }
    }
    const dailyFloor = nonNegNumber(options.dailyFloor) ?? 0
    const permanentFloor = nonNegNumber(options.permanentFloor) ?? 0
    if (isBalanceExhausted(summary, { dailyFloor, permanentFloor })) {
      const info = quotaInfoFromSummary(summary, { now: now(), scope: options.scope === 'team' ? 'team' : 'personal', dailyFloor, permanentFloor })
      const handled = await handleQuotaExhausted(info, options)
      return { ok: true, exhausted: true, summary, ...handled }
    }
    return { ok: true, exhausted: false, summary, info: { exhausted: false, code: '', kind: '', httpStatus: 0, message: '', retryAfterMs: null, resetAt: null, suggestedActions: [] } }
  }

  async function resolveFreeAuth(options = {}) {
    if (options.auth !== undefined && options.auth !== null) return options.auth
    if (typeof options.getAuth === 'function') return await Promise.resolve(options.getAuth())
    return await getAuthSafe()
  }

  async function farmFreeCompletion(options = {}) {
    const auth = await resolveFreeAuth(options)
    const base = {
      fetchImpl,
      modelBaseUrl: modelBaseFor(auth, deps.modelBase),
      deviceId: isPlainObject(auth) ? auth.deviceId : undefined,
      evidenceHeaders: await evidenceForModel(auth),
    }
    return freeCompletion({ ...base, ...options, auth })
  }

  async function farmFreeChat(options = {}) {
    const opts = { ...options }
    const explicitAuth = opts.auth
    delete opts.auth
    if (explicitAuth !== undefined && explicitAuth !== null) {
      opts.auth = explicitAuth
      if (opts.evidenceHeaders === undefined && typeof opts.getEvidenceHeaders !== 'function') {
        opts.getEvidenceHeaders = async (auth) => evidenceForModel(auth)
      }
    } else {
      opts.getAuth = async () => {
        const auth = await getAuthSafe()
        return auth
      }
      opts.getEvidenceHeaders = async (auth) => {
        const a = auth || await getAuthSafe()
        return evidenceForModel(a)
      }
      opts.modelBaseUrl = options.modelBaseUrl || deps.modelBase
    }
    const auth = await getAuthSafe()
    if (!auth && !(typeof getAuthDep === 'function')) {
      throw new QuotaFarmError('请先登录 Loomy（缺少模型会话 token）', { status: 401, code: 'NOT_AUTHENTICATED', authExpired: true })
    }
    return freeChat({ fetchImpl, ...opts })
  }

  async function completeOrFree(options = {}) {
    const { paidCall, messages, prompt, draft, ...rest } = options
    const result = await runWithQuotaFallback({
      call: paidCall,
      switchAccount: typeof options.switchAccount === 'function' ? options.switchAccount : deps.switchAccount,
      maxAccountSwitches: options.maxAccountSwitches ?? deps.maxAccountSwitches ?? 1,
      now,
      onQuotaExhausted: (info, ctx) => {
        if (typeof deps.onQuotaExhausted === 'function') safeCall(deps.onQuotaExhausted, info, { ...ctx, source: 'paid-model' })
      },
      fallback: async () => farmFreeChat({
        messages,
        prompt,
        draft,
        maxSegments: rest.maxSegments,
        maxChars: rest.maxChars,
        minIntervalMs: rest.minIntervalMs,
        timeoutMs: rest.timeoutMs,
        maxRetriesPerSegment: rest.maxRetriesPerSegment,
        stopSequences: rest.stopSequences,
        stopWhen: rest.stopWhen,
        onDelta: rest.onDelta,
        clean: rest.clean,
        mode: rest.mode,
        signal: rest.signal,
      }),
    })
    return result
  }

  // ── 对外方法 ──────────────────────────────────────────────────────────────
  async function pubSummary(options = {}) {
    try {
      const auth = options.auth || await getAuthSafe()
      if (!auth) return notAuthenticated()
      return { ok: true, ...(await summaryFor(auth, { signal: options.signal })) }
    } catch (error) {
      return failureFromError(error)
    }
  }

  async function pubClaimFirstLogin(options = {}) {
    const auth = options.auth || await getAuthSafe()
    if (!auth || !authCookieOf(auth)) return notAuthenticated()
    return claimFirstLoginFor(auth, { signal: options.signal })
  }

  async function pubClaimDailyCheckIn(options = {}) {
    const auth = options.auth || await getAuthSafe()
    if (!auth || !authCookieOf(auth)) return notAuthenticated()
    return claimDailyCheckInFor(auth, options)
  }

  async function pubClaimActivation(options = {}) {
    const auth = options.auth || await getAuthSafe()
    if (!auth || !authCookieOf(auth)) return notAuthenticated()
    return claimActivationFor(auth, { inviteCode: options.inviteCode ?? options.code, signal: options.signal })
  }

  async function pubRedeemCode(options = {}) {
    const auth = options.auth || await getAuthSafe()
    if (!auth || !authCookieOf(auth)) return notAuthenticated()
    return redeemCodeFor(auth, { code: options.code ?? options.redemptionCode, signal: options.signal })
  }

  async function pubInvitations(options = {}) {
    const auth = options.auth || await getAuthSafe()
    if (!auth || !authCookieOf(auth)) return notAuthenticated()
    return invitationsFor(auth, { signal: options.signal })
  }

  async function pubOnboardingTasks(options = {}) {
    const auth = options.auth || await getAuthSafe()
    if (!auth || !authCookieOf(auth)) return notAuthenticated()
    return onboardingTasksFor(auth, { signal: options.signal })
  }

  async function pubClaimOnboardingTask(keyOrOptions = {}, maybeOptions = {}) {
    let key
    let options
    if (typeof keyOrOptions === 'string') {
      key = keyOrOptions
      options = isPlainObject(maybeOptions) ? maybeOptions : {}
    } else {
      options = isPlainObject(keyOrOptions) ? keyOrOptions : {}
      key = options.key
    }
    const auth = options.auth || await getAuthSafe()
    if (!auth || !authCookieOf(auth)) return notAuthenticated()
    return claimOnboardingTaskFor(auth, key, options)
  }

  async function pubFarmOnboarding(options = {}) {
    const auth = options.auth || await getAuthSafe()
    if (!auth || !authCookieOf(auth)) return notAuthenticated()
    return farmOnboardingFor(auth, options)
  }

  async function pubClaimPetWorkReward(options = {}) {
    const auth = options.auth || await getAuthSafe()
    if (!auth || !authCookieOf(auth)) return notAuthenticated()
    return claimPetWorkRewardFor(auth, options)
  }

  async function pubTeamBalance(options = {}) {
    const auth = options.auth || await getAuthSafe()
    if (!auth || !authCookieOf(auth)) return notAuthenticated()
    return teamBalanceFor(auth, { signal: options.signal })
  }

  async function pubTeamDailyLimit(options = {}) {
    const auth = options.auth || await getAuthSafe()
    if (!auth || !authCookieOf(auth)) return notAuthenticated()
    return teamDailyLimitFor(auth, { signal: options.signal })
  }

  async function pubSetTeamDailyLimit(options = {}) {
    const auth = options.auth || await getAuthSafe()
    if (!auth || !authCookieOf(auth)) return notAuthenticated()
    return setTeamDailyLimitFor(auth, options)
  }

  return {
    get state() { return state },
    summary: pubSummary,
    claimFirstLogin: pubClaimFirstLogin,
    claimDailyCheckIn: pubClaimDailyCheckIn,
    claimActivation: pubClaimActivation,
    redeemCode: pubRedeemCode,
    invitations: pubInvitations,
    onboardingTasks: pubOnboardingTasks,
    claimOnboardingTask: pubClaimOnboardingTask,
    farmOnboarding: pubFarmOnboarding,
    claimPetWorkReward: pubClaimPetWorkReward,
    teamBalance: pubTeamBalance,
    teamDailyLimit: pubTeamDailyLimit,
    setTeamDailyLimit: pubSetTeamDailyLimit,
    runDaily,
    harvest: runDaily,
    handleQuotaExhausted,
    checkQuota,
    completeOrFree,
    freeCompletion: farmFreeCompletion,
    freeChat: farmFreeChat,
    classifyQuotaExhaustion: (input, options = {}) => classifyQuotaExhaustion(input, { now: now(), ...options }),
    isBalanceExhausted,
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// 每日北京时间调度器（跨日、幂等、失败重试）
// ─────────────────────────────────────────────────────────────────────────────

/**
 * 每日调度：每个北京时间自然日最多成功执行一次 run；跨日后自动再次执行。
 * 失败（run 抛错 / 返回 ok:false / authExpired）在同一天内按 retryMs 重试最多 maxRetriesPerDay 次，
 * 用尽后等到下一个北京时间 0 点再试。可注入 now / setTimeoutImpl / random 便于测试。
 * state 可传 createSchedulerState() 持久化；tick({force:true}) 可手动强制触发。
 */
export function createDailyScheduler({
  run,
  now = () => Date.now(),
  setTimeoutImpl = setTimeout,
  clearTimeoutImpl = clearTimeout,
  jitterMs = 0,
  random = Math.random,
  retryMs = 5 * 60_000,
  maxRetriesPerDay = 3,
  runOnStart = true,
  state = createSchedulerState(),
  onResult = null,
  onError = null,
  log = () => {},
} = {}) {
  if (typeof run !== 'function') throw new TypeError('createDailyScheduler 需要 run 函数')
  const s = isPlainObject(state) ? state : createSchedulerState()
  if (typeof s.lastRunDate !== 'string') s.lastRunDate = ''
  if (typeof s.attemptDate !== 'string') s.attemptDate = ''
  if (!Number.isFinite(Number(s.attemptsToday))) s.attemptsToday = 0
  if (!Number.isFinite(Number(s.failures))) s.failures = 0
  if (!Number.isFinite(Number(s.lastAttemptAt))) s.lastAttemptAt = 0
  if (!('lastResult' in s)) s.lastResult = null
  if (!('lastError' in s)) s.lastError = null
  const maxRetries = clampInt(maxRetriesPerDay, 1, 50)
  const retryDelay = Math.max(0, Number(retryMs) || 0)
  const jitter = Math.max(0, Number(jitterMs) || 0)
  let started = false
  let timer = null
  let current = null
  let nextAt = 0

  const jitterOf = () => (jitter > 0 ? Math.floor(Math.max(0, Math.min(1, Number(random()) || 0)) * jitter) : 0)

  function rollDay(today) {
    if (s.attemptDate !== today) {
      s.attemptDate = today
      s.attemptsToday = 0
      s.failures = 0
    }
  }

  function clearTimer() {
    if (timer !== null) {
      try { clearTimeoutImpl(timer) } catch { /* ignore */ }
      timer = null
    }
  }

  function scheduleNext() {
    clearTimer()
    if (!started) {
      nextAt = 0
      return
    }
    const currentNow = now()
    const today = beijingDateString(new Date(currentNow))
    rollDay(today)
    let delay
    const waitingRetry = s.lastRunDate !== today && s.failures > 0 && s.failures < maxRetries
    if (waitingRetry) {
      delay = retryDelay + jitterOf()
    } else {
      const target = nextBeijingMidnightMs(currentNow) + jitterOf()
      delay = Math.max(1000, target - currentNow)
    }
    nextAt = currentNow + delay
    timer = setTimeoutImpl(() => {
      timer = null
      tick().catch((error) => {
        log(`[quotafarm] 调度 tick 异常：${clip(error?.message ?? error, 160)}`)
      })
    }, delay)
    if (timer && typeof timer.unref === 'function') timer.unref()
  }

  async function tick(options = {}) {
    const force = options.force === true
    if (current) return current
    const currentNow = now()
    const today = beijingDateString(new Date(currentNow))
    rollDay(today)
    if (force) {
      s.failures = 0
      s.attemptsToday = 0
    }
    if (!force && s.lastRunDate === today) {
      scheduleNext()
      return { ok: true, skipped: true, date: today, reason: 'already-ran-today' }
    }
    if (!force && s.failures >= maxRetries && s.lastRunDate !== today) {
      scheduleNext()
      return { ok: false, skipped: true, date: today, reason: 'max-retries-reached', error: s.lastError }
    }
    s.attemptsToday += 1
    s.lastAttemptAt = currentNow
    current = (async () => {
      try {
        const result = await run({ date: today, reason: force ? 'manual' : 'scheduled', attempt: s.attemptsToday })
        const failed = isPlainObject(result) && (result.ok === false || result.authExpired === true)
          || (result && typeof result === 'object' && result.ok === false)
        if (failed) {
          s.failures += 1
          s.lastError = { date: today, kind: result.kind || (result.authExpired ? 'auth-expired' : 'failed'), code: result.code || '', message: clip(result.message || '', 300), at: currentNow }
          safeCall(onError, s.lastError, result)
          log(`[quotafarm] 每日农场失败（第 ${s.failures}/${maxRetries} 次）：${s.lastError.message || s.lastError.kind}`)
          scheduleNext()
          return result
        }
        s.lastRunDate = today
        s.failures = 0
        s.lastError = null
        s.lastResult = jsonSafe(result)
        safeCall(onResult, result)
        log(`[quotafarm] 每日农场完成：${today}`)
        scheduleNext()
        return result
      } catch (error) {
        s.failures += 1
        s.lastError = { date: today, kind: error?.name === 'AbortError' ? 'aborted' : 'failed', code: error?.code || '', message: clip(error?.message ?? error, 300), at: currentNow }
        safeCall(onError, s.lastError, null)
        log(`[quotafarm] 每日农场异常（第 ${s.failures}/${maxRetries} 次）：${clip(error?.message ?? error, 160)}`)
        scheduleNext()
        return { ok: false, kind: 'failed', date: today, error: s.lastError }
      } finally {
        current = null
      }
    })()
    return current
  }

  function start() {
    if (started) return status()
    started = true
    if (runOnStart) {
      tick().catch(() => {})
    } else {
      scheduleNext()
    }
    return status()
  }

  function stop() {
    started = false
    clearTimer()
    nextAt = 0
    return status()
  }

  function status() {
    const currentNow = now()
    return {
      started,
      running: Boolean(current),
      date: beijingDateString(new Date(currentNow)),
      lastRunDate: s.lastRunDate,
      attemptDate: s.attemptDate,
      attemptsToday: s.attemptsToday,
      failures: s.failures,
      maxRetriesPerDay: maxRetries,
      nextAt,
      lastResult: s.lastResult,
      lastError: s.lastError,
      state: s,
    }
  }

  return {
    start,
    stop,
    tick,
    status,
    get state() { return s },
  }
}

export const _internal = {
  isPlainObject,
  nonNegNumber,
  charLength,
  sliceChars,
  sliceCharsTail,
  randomUuid,
  jsonSafe,
  failureFromError,
  mapRewardError,
  pickEvidenceHeaders,
  mergeHeaders,
  normalizeCookie,
  authCookieOf,
  modelTokenOf,
  workspaceBaseFor,
  modelBaseFor,
  clientHeaderFor,
  makeApiError,
  textOfMessage,
  parseSseCompletion,
  resolveEvidenceForFree,
  isRetryableFreeError,
  prepareFreeInput,
  ensureFarmState,
  ensureAccountState,
  REWARD_ERROR_CODES,
}
