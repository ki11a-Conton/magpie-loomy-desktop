import {
  AUTH_ERROR_CODE,
  CLIENT_HEADER,
  DEFAULT_MAX_CONCURRENCY,
  DEFAULT_MAX_NETWORK_RETRIES,
  DEFAULT_MAX_OVERLOAD_RETRIES,
  DEFAULT_MAX_RATE_RETRIES,
  FREE_MODEL_ID,
  FREE_QWEN_MODEL_ID,
  FREE_PURPOSE_ROUTES,
  KERNEL_VALUE,
  LOOMY_SIZE_REFUSAL_TEXT,
  MODEL_BASE,
  MODEL_BODY_CAP,
  MODEL_EVIDENCE_PATHS,
  UPSTREAM_FAULT_TEXT,
} from './constants.mjs'
import {
  authBlockedResponse,
  clipErrorDetail,
  parseLegacyEnvelope,
  providerErrorResponse,
  signInExpiredResponse,
  upstreamFaultResponse,
} from './errors.mjs'
import { getAccountLimiter } from './limiter.mjs'
import { chromiumHeaders, nodeFetchHeaders } from './desktop-headers.mjs'
import { observeServerDate, signedTraceparent } from './client-mark.mjs'
import { sanitizeChatBody } from './prompt-clean.mjs'
import { resolveDeviceId } from './store.mjs'
import { spoofClientHeader } from './spoof.mjs'
import { freeChat, freeChatResponse, isQuotaFailure } from './free-channel.mjs'
import {
  applyPointsCredit,
  clipText,
  isPlainObject,
  parseRetryAfterMs,
  randomHex,
  randomUuid,
  readIncomingRequest,
  safeJsonParse,
  sha256Hex,
} from './util.mjs'
import { fetchModelCatalog } from './models.mjs'

const CONVERSATION_HEADERS = [
  'x-magpie-loomy-session',
  'x-magpie-session',
  'x-magpie-conversation',
  'x-session-id',
  'x-session-affinity',
  'x-conversation-id',
]

export function chatIdOf(auth, headers, loneChats) {
  const who = String(auth?.userId || auth?.accountId || auth?.access || '')
  let named = ''
  for (const key of CONVERSATION_HEADERS) {
    const value = headers?.get?.(key)
    if (typeof value === 'string' && value.trim() !== '') {
      named = value.trim()
      break
    }
  }
  if (!named) {
    const key = who || 'lone'
    if (!loneChats.has(key)) loneChats.set(key, randomUuid())
    return loneChats.get(key)
  }
  const bytes = Buffer.from(sha256Hex(`loomy chat\0${who}\0${named}`), 'hex').subarray(0, 16)
  bytes[6] = (bytes[6] & 0x0f) | 0x40
  bytes[8] = (bytes[8] & 0x3f) | 0x80
  const hex = bytes.toString('hex')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}

export function traceparent() {
  return `00-${randomHex(16)}-${randomHex(8)}-01`
}

export function modelHeaders({
  auth,
  token,
  purpose = '',
  evidenceHeaders = {},
  chatId = '',
  msgId = '',
  turnId = '',
  requestId = randomUuid(),
  stream = false,
  accept = '*/*',
  traceparentValue = '',
  profile = 'chat',
  extra = {},
}) {
  const device = resolveDeviceId(auth)
  const clientHeaderValue = spoofClientHeader(auth) || CLIENT_HEADER
  const mode = ['chat', 'images', 'videos-create', 'videos-get'].includes(profile) ? profile : 'chat'
  const app = { Authorization: `Bearer ${token}`, 'X-Loomy-Client': clientHeaderValue }
  if (mode !== 'videos-get') app['Content-Type'] = 'application/json'
  if (mode === 'chat') {
    app['X-Loomy-Kernel'] = KERNEL_VALUE
    app['X-Loomy-Request-Id'] = requestId
    if (device) app['X-Loomy-Device-ID'] = device
    if (purpose) app['X-Loomy-Request-Purpose'] = purpose
    app.traceparent = traceparentValue || traceparent()
    app.TurnId = turnId || randomUuid()
    if (chatId) app.ChatId = chatId
    if (msgId) app.MsgId = msgId
    Object.assign(app, evidenceHeaders)
  } else if (mode === 'images') {
    if (purpose) app['X-Loomy-Request-Purpose'] = purpose
    if (device) app['X-Loomy-Device-ID'] = device
    if (chatId) app.ChatId = chatId
    if (turnId) app.TurnId = turnId
    if (msgId) app.MsgId = msgId
    Object.assign(app, evidenceHeaders)
  } else if (mode === 'videos-create') {
    if (chatId) app.ChatId = chatId
    if (turnId) app.TurnId = turnId
    if (msgId) app.MsgId = msgId
    Object.assign(app, evidenceHeaders)
  }
  Object.assign(app, extra)
  const headers = { ...nodeFetchHeaders(app) }
  if (accept && accept !== '*/*') headers.Accept = accept
  return headers
}

export function pathNameOf(urlText) {
  try {
    return new URL(String(urlText)).pathname
  } catch {
    return ''
  }
}

export function modelPathOf(pathname) {
  const idx = pathname.indexOf('/api/v1')
  if (idx >= 0) return pathname.slice(idx + '/api/v1'.length).replace(/^\/+/, '')
  return pathname.replace(/^\/+/, '')
}

function isOverloadStatus(status) {
  return status === 408 || status === 500 || status === 502 || status === 503 || status === 504 || status === 521 || status === 522 || status === 524
}

export function retryAfterMsOf(response) {
  const headers = response?.headers
  if (!headers) return null
  const msHeader = headers.get('retry-after-ms')
  if (msHeader && /^\d+(?:\.\d+)?$/.test(msHeader.trim())) return Math.max(0, Math.round(Number(msHeader)))
  const header = headers.get('retry-after')
  if (header === null || header === undefined) return null
  return parseRetryAfterMs(header)
}

const RATE_LIMIT_CODE_RE = /^(?:429|RATE_LIMITED|RATE_LIMIT(?:_[A-Z0-9]+)?|ACCOUNT_RATE_LIMITED|REQUEST_BUDGET|TOO_MANY_REQUESTS|THROTTLED)$/i
const RATE_LIMIT_TEXT_RE = /(?:请求|操作|调用|访问)?(?:过于)?频繁|限流|too many requests|rate[\s_-]?limit|throttl|每分钟[^。；;]{0,24}(?:请求|token|用量|次数)|并发(?:请求)?(?:数)?[^。；;]{0,20}(?:上限|超限)|(?:请求|调用|访问)(?:次数|用量)?[^。；;]{0,20}(?:达到|超过)上限|请求频率|当日[^。；;]{0,20}(?:上限|用尽)|今日免费|免费次数|明日再试|明天再试/i
const DAILY_FREE_QUOTA_TEXT_RE = /今日免费|免费次数已用完|明日再试|明天再试/i
export function isDailyFreeQuotaText(text) {
  return DAILY_FREE_QUOTA_TEXT_RE.test(String(text ?? ''))
}

export function rateLimitSignalFromText(text) {
  const payload = safeJsonParse(text)
  if (!isPlainObject(payload)) return null
  const code = String(payload.code ?? payload.error?.code ?? '').trim()
  const message = [payload.desc, payload.message, payload.error?.message, payload.error]
    .filter((part) => typeof part === 'string').join(' ').trim()
  if (!RATE_LIMIT_CODE_RE.test(code) && !RATE_LIMIT_TEXT_RE.test(message)) return null
  const numeric = Number(payload.retryAfterMs ?? payload.retryAfter ?? payload.retry_after_ms ?? payload.retry_after ?? payload.error?.retry_after)
  return {
    code,
    message: clipText(message, 200),
    retryAfterMs: Number.isFinite(numeric) && numeric > 0 ? Math.round(numeric) : null,
  }
}

export async function peekJsonSignals(response) {
  const out = { authDead: response.status === 401, rateLimit: null }
  if (response.status >= 500) return out
  const contentType = String(response.headers.get('content-type') ?? '').toLowerCase()
  if (contentType.includes('text/event-stream') || !contentType.includes('json')) return out
  const lengthHeader = Number(response.headers.get('content-length'))
  if (Number.isFinite(lengthHeader) && lengthHeader > 1_500_000) return out
  let text
  try {
    text = await response.clone().text()
  } catch {
    return out
  }
  const payload = safeJsonParse(text)
  if (isPlainObject(payload)) {
    if (payload.code === AUTH_ERROR_CODE || payload.code === 'UNAUTHENTICATED' || payload.code === 'CORE_CREDENTIAL_LOGIN_REQUIRED') {
      out.authDead = true
    }
    out.rateLimit = rateLimitSignalFromText(text)
  }
  return out
}

export async function looksAuthDead(response) {
  return (await peekJsonSignals(response)).authDead
}

export function bodyTooLargeResponse(bytes, vendorSaid = '') {
  const mb = (bytes / 1048576).toFixed(2)
  const message = `请求体过大：${bytes} 字节（${mb} MB），超过 Loomy 单次请求约 3 MB 的上限。请压缩上下文（去掉旧的图片、超长工具结果或文件内容）后再试。${vendorSaid ? ` Loomy 原话：${vendorSaid}` : ''}`
  const response = providerErrorResponse(413, message, { code: 'loomy_body_too_large', type: 'invalid_request_error' })
  response.headers.set('x-loomy-vendor-status', '413')
  return response
}

export function mapSizeRefusal(status, text, requestBytes) {
  if (![400, 413, 422].includes(status)) return null
  if (!LOOMY_SIZE_REFUSAL_TEXT.test(String(text ?? ''))) return null
  if (!(requestBytes > MODEL_BODY_CAP - 32 * 1024)) return null
  return bodyTooLargeResponse(requestBytes, messageFromText(String(text ?? '')))
}

export function streamWithPoints(response) {
  if (!response.body) return response
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  const encoder = new TextEncoder()
  const payloadOf = (block) => block.split(/\r?\n/).filter((line) => line.startsWith('data:')).map((line) => line.slice(5).trimStart()).join('\n').trim()
  const rewrite = (block) => {
    const payload = payloadOf(block)
    if (payload === '' || payload === '[DONE]') return null
    const value = safeJsonParse(payload)
    if (!isPlainObject(value)) return null
    if (!applyPointsCredit(value.usage)) return null
    const metadata = block.split(/\r?\n/).filter((line) => !line.startsWith('data:')).join('\n')
    return `${metadata ? `${metadata}\n` : ''}data: ${JSON.stringify(value)}`
  }
  const errorOf = (block) => {
    const payload = payloadOf(block)
    if (payload === '') return null
    const value = safeJsonParse(payload)
    if (!isPlainObject(value)) return null
    const error = value.error
    const flagged = (isPlainObject(error) && Object.keys(error).length > 0)
      || (typeof error === 'string' && error.trim() !== '')
      || value.type === 'error'
    if (!flagged) return null
    const message = (isPlainObject(error) && typeof error.message === 'string' && error.message)
      || (typeof error === 'string' && error)
      || (typeof value.message === 'string' && value.message)
      || ''
    const code = isPlainObject(error) && error.code !== undefined ? String(error.code) : ''
    return Object.assign(
      new Error(`Loomy 流式上游报错：${clipText(message, 200) || '无错误说明'}${code ? `（code=${code}）` : ''}`),
      { code: 'loomy_stream_error' },
    )
  }
  const terminalOf = (block) => {
    const payload = payloadOf(block)
    if (payload === '[DONE]') return true
    if (payload === '') return false
    const value = safeJsonParse(payload)
    if (!isPlainObject(value) || !Array.isArray(value.choices)) return false
    return value.choices.some((choice) => isPlainObject(choice) && choice.finish_reason != null)
  }
  let closed = false
  const stream = new ReadableStream({
    async start(controller) {
      let buffer = ''
      let completed = false
      let sawFinish = false
      const endWith = (error) => {
        if (closed) return
        closed = true
        try { if (error) controller.error(error); else controller.close() } catch { }
      }
      const flushBlock = (block, separator) => {
        const error = errorOf(block)
        if (error) throw error
        const rewritten = rewrite(block)
        if (!closed) controller.enqueue(encoder.encode((rewritten ?? block) + separator))
        if (payloadOf(block) === '[DONE]') completed = true
        else if (terminalOf(block)) sawFinish = true
      }
      try {
        while (!completed) {
          const { value, done } = await reader.read()
          if (done) break
          buffer += decoder.decode(value, { stream: true })
          for (;;) {
            const lf = buffer.indexOf('\n\n')
            const crlf = buffer.indexOf('\r\n\r\n')
            if (lf === -1 && crlf === -1) break
            let index
            let length
            if (crlf !== -1 && (lf === -1 || crlf < lf)) { index = crlf; length = 4 } else { index = lf; length = 2 }
            const block = buffer.slice(0, index)
            const separator = buffer.slice(index, index + length)
            flushBlock(block, separator)
            buffer = buffer.slice(index + length)
            if (completed) break
          }
        }
        if (!completed) {
          buffer += decoder.decode()
          if (buffer.trim() !== '') flushBlock(buffer, '')
        }
        if (!completed && !sawFinish) {
          throw Object.assign(
            new Error('Loomy 流在完成标记前中断：上游提前 EOF，回答可能不完整'),
            { code: 'loomy_stream_truncated' },
          )
        }
        endWith(null)
        try { await reader.cancel() } catch { }
      } catch (error) {
        endWith(error)
        try { await reader.cancel(error) } catch { }
      } finally {
        try { reader.releaseLock() } catch { }
      }
    },
    cancel(reason) {
      closed = true
      try { reader.cancel(reason) } catch { }
    },
  })
  const headers = new Headers(response.headers)
  headers.delete('content-length')
  headers.delete('content-encoding')
  return new Response(stream, { status: response.status, statusText: response.statusText, headers })
}

function enrichPointsJson(payload) {
  if (isPlainObject(payload?.usage)) applyPointsCredit(payload.usage)
  if (isPlainObject(payload) && payload.usage === undefined) {
    const points = payload.points_consumed
    if (typeof points === 'number' || (typeof points === 'string' && points.trim() !== '')) {
      payload.usage = { points_consumed: Number(points), ...(Number.isFinite(Number(points)) ? { credit: Number(points) } : {}) }
    }
  }
  return payload
}

function authDeadFromEnvelopeText(text) {
  const payload = safeJsonParse(text)
  if (!isPlainObject(payload)) return false
  return payload.code === AUTH_ERROR_CODE || payload.code === 'UNAUTHENTICATED'
}

function messageFromText(text) {
  const payload = safeJsonParse(text)
  if (isPlainObject(payload)) {
    const candidate = payload.error?.message ?? payload.desc ?? payload.message ?? payload.error
    if (typeof candidate === 'string' && candidate.trim() !== '') return candidate.trim()
  }
  return ''
}

const LOCAL_MARK = 'x-loomy-local-error'
function markLocal(response) {
  try { response.headers.set(LOCAL_MARK, '1') } catch { }
  return response
}
function takeLocal(response) {
  if (!response.headers.get(LOCAL_MARK)) return null
  const headers = new Headers(response.headers)
  headers.delete(LOCAL_MARK)
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers })
}

function errorFromEnvelopeText(status, text) {
  const payload = safeJsonParse(text)
  const envelope = isPlainObject(payload) ? parseLegacyEnvelope(payload) : { ok: true }
  if (isPlainObject(payload) && !envelope.ok) {
    if (envelope.code === AUTH_ERROR_CODE) return { signInExpired: true }
    return { response: providerErrorResponse(status >= 400 ? status : 502, `Loomy 拒绝了请求：${envelope.message || '无错误说明'}（code=${envelope.code}）`, { code: envelope.code }) }
  }
  if (status === 402) {
    const message = (typeof payload?.error?.message === 'string' && payload.error.message) || clipText(text, 240) || 'Loomy 积分不足（HTTP 402）'
    return { response: providerErrorResponse(402, `Loomy 积分不足或额度受限：${message}`, { code: 'loomy_points', type: 'provider_error' }) }
  }
  if (status >= 500) return { response: upstreamFaultResponse(status, clipText(text, 240) || '网关无正文') }
  if (status === 401 || status === 403) {
    return { response: authBlockedResponse(status, clipText(text, 240)) }
  }
  if (status === 429) {
    return { response: providerErrorResponse(429, `Loomy 上游限流（HTTP 429）：${clipText(text, 200) || '请稍后重试'}`) }
  }
  if (status >= 400) {
    return { response: providerErrorResponse(status, `Loomy 上游返回 HTTP ${status}：${clipText(text, 300) || '无错误说明'}`) }
  }
  if (UPSTREAM_FAULT_TEXT.test(text)) return { response: upstreamFaultResponse(status, clipText(text, 240)) }
  return { response: providerErrorResponse(502, `Loomy 返回了无法识别的内容（HTTP ${status}）：${clipText(text, 200) || '空'}`) }
}

function originalFailure(response, text) {
  const headers = new Headers(response.headers)
  headers.delete('content-length')
  headers.delete('content-encoding')
  if (response.status === 401) headers.set('x-magpie-sign-in', 'expired')
  if (response.status === 402) headers.set('x-magpie-sign-in', 'kept')
  return new Response(text, { status: response.status, statusText: response.statusText, headers })
}


const VIDEO_SIZES = { '720p': '720p', '1280x720': '1280x720', '16:9': '720p', '1080p': '1080p', '1920x1080': '1920x1080' }
const VIDEO_LIMITED_720P = /(?:^|[^a-z])(?:fast|mini|flash)(?:[^a-z]|$)/i
const VIDEO_ID = /^video-[A-Za-z0-9_-]{1,180}$/
const VIDEO_MAX_BYTES = 3 * 1024 * 1024

export function loomyVideoBody(req) {
  if (!isPlainObject(req)) return { status: 400, message: '视频请求体不是 JSON 对象' }
  const model = typeof req.model === 'string' ? req.model.trim() : ''
  if (!model) return { status: 400, message: '视频请求缺少 model' }
  const refs = Array.isArray(req.reference_images) ? req.reference_images.length : (req.reference_images ? 1 : 0)
  if (req.last_frame || refs) return { status: 400, message: 'Loomy 的视频只收一张首帧图（input_reference），不收尾帧和参考图' }
  const asked = req.size == null ? '' : String(req.size).trim()
  const size = asked ? VIDEO_SIZES[asked.toLowerCase()] : '720p'
  if (!size) return { status: 400, message: `Loomy 的视频只有 720p（1280x720）和 1080p（1920x1080）两种尺寸，不支持 ${asked}` }
  if (VIDEO_LIMITED_720P.test(model) && (size === '1080p' || size === '1920x1080')) {
    return { status: 400, message: `模型 ${model} 最高支持 720p，请改用 720p，或换支持 1080p 的模型` }
  }
  const body = { model, size }
  const prompt = typeof req.prompt === 'string' ? req.prompt.trim() : ''
  if (prompt) body.prompt = prompt
  if (req.seconds != null && req.seconds !== '') {
    const n = Number(req.seconds)
    if (!Number.isInteger(n) || (n !== -1 && (n < 4 || n > 15))) {
      return { status: 400, message: `Loomy 的视频时长是 4 到 15 秒的整数，或 -1（由模型决定），不支持 ${String(req.seconds)}` }
    }
    body.seconds = n
  }
  body.generate_audio = typeof req.generate_audio === 'boolean' ? req.generate_audio : true
  const first = req.input_reference
  const url = typeof first === 'string' ? first : first?.image_url?.url ?? first?.image_url ?? first?.url
  if (first != null && first !== '') {
    if (typeof url !== 'string' || !/^(data:image\/|https:\/\/)/i.test(url)) {
      return { status: 400, message: '首帧图要是图片的 data URL 或 https 地址' }
    }
    body.frame_images = [{ type: 'image_url', image_url: { url }, frame_type: 'first_frame' }]
  }
  if (!body.prompt && !body.frame_images) return { status: 400, message: '视频需要提示词或首帧图' }
  const json = JSON.stringify(body)
  if (Buffer.byteLength(json) > VIDEO_MAX_BYTES) return { status: 413, message: '视频请求超过 Loomy 的 3 MiB 上限，请缩小首帧图后再试' }
  return { json }
}

export function asOpenAIVideo(task) {
  const out = { ...task }
  if (out.object == null) out.object = 'video'
  const err = isPlainObject(task?.error) ? task.error : null
  const errorOf = (code, message) => ({ code: String(err?.code ?? err?.type ?? code), message: String(err?.message || message) })
  switch (task?.status) {
    case 'acceptance_unknown': out.status = 'in_progress'; break
    case 'cancelled': out.status = 'failed'; out.error = errorOf('cancelled', 'Loomy 的视频任务已取消'); break
    case 'expired': out.status = 'failed'; out.error = errorOf('expired', 'Loomy 的视频任务已过期，视频不再保留'); break
    case 'failed': out.error = errorOf('failed', 'Loomy 没有说明视频为什么失败'); break
    default: break
  }
  if (typeof out.seconds === 'number') out.seconds = String(out.seconds)
  return out
}

export function isPublicHttps(href) {
  let u
  try { u = new URL(href) } catch { return false }
  if (u.protocol !== 'https:' || u.username || u.password) return false
  const h = u.hostname.toLowerCase().replace(/^\[|\]$/g, '')
  if (h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local')) return false
  const v4 = /^(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(h)
  if (v4) {
    const [a, b] = [Number(v4[1]), Number(v4[2])]
    return !(a === 0 || a === 10 || a === 127 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127))
  }
  if (h.includes(':')) return !(h === '::1' || h === '::' || /^f[cd]/.test(h) || /^fe[89ab]/.test(h) || h.startsWith('::ffff:'))
  return true
}

function sleepAbortable(ms, signal) {
  if (signal?.aborted) return Promise.reject(signal.reason ?? new DOMException('Aborted', 'AbortError'))
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer)
      reject(signal.reason ?? new DOMException('Aborted', 'AbortError'))
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

export function createModelFetch({
  getAuth,
  sessions,
  evidence = null,
  fetchImpl = fetch,
  gatewayFetch = fetchImpl,
  log = () => {},
  env = process.env,
  limiterOptions = {},
} = {}) {
  const loneChats = new Map()
  const promptClean = String(env.LOOMY_DESKTOP_PROMPT_CLEAN ?? '1') !== '0'
  const clientMark = String(env.LOOMY_DESKTOP_CLIENT_MARK ?? '1') !== '0'
  const freeFallback = String(env.LOOMY_DESKTOP_FREE_FALLBACK ?? '1') !== '0'
  const freeOnly = String(env.LOOMY_DESKTOP_FREE_ONLY ?? '0') === '1'
  const allowLegacyFreeFallback = String(env.LOOMY_DESKTOP_FREE_LEGACY_FALLBACK ?? '0') === '1'
  const envInt = (name, fallback) => {
    const n = Number(env?.[name])
    return Number.isFinite(n) && n >= 0 ? Math.floor(n) : fallback
  }
  const limiterSettings = {
    maxConcurrency: envInt('LOOMY_DESKTOP_MAX_CONCURRENCY', DEFAULT_MAX_CONCURRENCY),
    ...limiterOptions,
  }
  const maxRateRetries = envInt('LOOMY_DESKTOP_MAX_RATE_RETRIES', DEFAULT_MAX_RATE_RETRIES)
  const maxOverloadRetries = envInt('LOOMY_DESKTOP_MAX_OVERLOAD_RETRIES', DEFAULT_MAX_OVERLOAD_RETRIES)
  const maxNetworkRetries = envInt('LOOMY_DESKTOP_MAX_NETWORK_RETRIES', DEFAULT_MAX_NETWORK_RETRIES)
  const shortRateRetryCapMs = envInt('LOOMY_DESKTOP_SHORT_RATE_RETRY_MS', 1500)
  const rateRetryBudgetMs = envInt('LOOMY_DESKTOP_RATE_RETRY_BUDGET_MS', 20000)
  const limiterKeyOf = (auth) => {
    const who = auth?.userId || auth?.accountId || auth?.phone || ''
    return who ? `user:${who}` : `token:${sha256Hex(auth?.access || auth?.cookie || 'unknown').slice(0, 16)}`
  }

  async function currentAuth() {
    const auth = await Promise.resolve().then(() => getAuth()).catch(() => null)
    if (!auth || (!auth.access && !auth.cookie && !auth.refresh)) return null
    return sessions.ensureModelSession(auth, {})
  }

  async function sendAuthorized({ authRef, url, method, body, purpose, chat = false, profile = 'chat', headersExtra = {}, accept, signal, label, skipEvidence = false, limiterKey = '' }) {
    const limiter = getAccountLimiter(limiterKey || limiterKeyOf(authRef), limiterSettings)
    const relativeModelPath = modelPathOf(pathNameOf(url))
    const evidenceEligible = !skipEvidence && String(method || '').toUpperCase() === 'POST' && MODEL_EVIDENCE_PATHS.some((pattern) => pattern.test(relativeModelPath))
    let auth = authRef
    let authRetried = 0
    let rateRetries = 0
    let overloadRetries = 0
    let networkRetries = 0
    let waitedMs = 0
    let rateWaitedMs = 0
    const chatId = chat ? chatIdOf(authRef, headersExtra.inboundHeaders, loneChats) : ''
    const msgId = chat ? randomUuid() : ''
    const turnId = chat ? randomUuid() : ''
    const requestId = randomUuid()

    for (;;) {
      if (signal?.aborted) throw signal.reason ?? new DOMException('Aborted', 'AbortError')
      let evidenceHeaders = {}
      if (evidence && evidenceEligible) {
        evidenceHeaders = evidence.headersFor ? evidence.headersFor(auth) : {}
        try { if (evidence.kick) evidence.kick(auth) } catch { }
      }
      const signedTrace = clientMark && profile === 'chat'
        ? signedTraceparent({ method, url, body, session: auth.access, contentType: 'application/json' })
        : null
      const headers = modelHeaders({
        auth,
        token: auth.access,
        purpose,
        evidenceHeaders,
        chatId,
        msgId,
        turnId,
        requestId,
        accept,
        traceparentValue: signedTrace || '',
        profile,
        extra: headersExtra.extra,
      })

      let release
      try {
        release = await limiter.acquire(signal)
      } catch (error) {
        if (signal?.aborted || error?.name === 'AbortError') throw error
        return { response: markLocal(providerErrorResponse(502, `Loomy 请求排队失败：${clipErrorDetail(error)}`)) }
      }
      let response
      try {
        response = await gatewayFetch(url, {
          method,
          headers,
          ...(body !== undefined ? { body } : {}),
          redirect: 'manual',
          ...(signal ? { signal } : {}),
        })
      } catch (error) {
        release()
        if (signal?.aborted) throw error
        networkRetries += 1
        if (networkRetries > maxNetworkRetries) {
          return { response: markLocal(providerErrorResponse(502, `连接 Loomy 模型服务失败：${clipErrorDetail(error)}`)) }
        }
        const delay = Math.min(300 * 2 ** (networkRetries - 1) + Math.floor(Math.random() * 200), 4000)
        limiter.pause(delay)
        waitedMs += delay
        log?.(`[loomy-desktop] ${label} 网络错误，${delay}ms 后重试（${networkRetries}/${maxNetworkRetries}）：${clipText(error?.message ?? error, 120)}`)
        continue
      }
      release()
      try { observeServerDate(response.headers.get('date')) } catch { }

      let peek
      if (response.status === 429) {
        let text = ''
        try { text = await response.clone().text() } catch { }
        peek = {
          authDead: false,
          rateLimit: rateLimitSignalFromText(text) ?? { code: '429', message: clipText(text, 200), retryAfterMs: null },
        }
      } else if (response.status === 401) {
        peek = await peekJsonSignals(response)
        if (!peek.rateLimit) peek.authDead = true
      } else if (isOverloadStatus(response.status)) {
        peek = { authDead: false, rateLimit: null }
      } else {
        peek = await peekJsonSignals(response)
      }

      if (peek.rateLimit) {
        if (isDailyFreeQuotaText(peek.rateLimit.message)) {
          try { await response.body?.cancel?.() } catch { }
          const why = messageFromText(peek.rateLimit.message) || '今日免费次数已用完，请明天再试'
          const res = providerErrorResponse(400, `Loomy 免费模型：${why}（北京时间 0 点重置；其它模型/账号不受影响）`, { code: 'loomy_free_calls_exhausted' })
          return { response: markLocal(res) }
        }
        let retryAfter = retryAfterMsOf(response)
        if ((retryAfter === null || retryAfter <= 0) && peek.rateLimit.retryAfterMs) retryAfter = peek.rateLimit.retryAfterMs
        if (response.status === 429 && (retryAfter === null || retryAfter <= 0)) {
          const wait = 1200 + Math.floor(Math.random() * 800)
          if (rateRetries < maxRateRetries && rateWaitedMs + wait <= rateRetryBudgetMs) {
            rateRetries += 1
            rateWaitedMs += wait
            log?.(`[loomy-desktop] ${label} 上游繁忙（429），${wait}ms 后重试（${rateRetries}/${maxRateRetries}）`)
            try { await response.body?.cancel?.() } catch { }
            await sleepAbortable(wait, signal)
            continue
          }
          log?.(`[loomy-desktop] ${label} 上游繁忙（429）：已重试 ${rateRetries} 次、等待 ${Math.round(rateWaitedMs / 1000)} 秒仍未恢复，返回 429`)
          return { response }
        }
        const cooldown = limiter.onRateLimited({ retryAfterMs: retryAfter })
        const shortRetry = retryAfter !== null && retryAfter > 0 && retryAfter <= shortRateRetryCapMs
        if (shortRetry && rateRetries < maxRateRetries) {
          rateRetries += 1
          waitedMs += limiter.nextWaitMs()
          rateWaitedMs += limiter.nextWaitMs()
          log?.(`[loomy-desktop] ${label} 上游限流（第 ${rateRetries} 次，冷却 ${cooldown}ms）：并发上限 ${limiter.limit}，起步间隔 ${limiter.minIntervalMs}ms`)
          try { await response.body?.cancel?.() } catch { }
          continue
        }
        log?.(`[loomy-desktop] ${label} 上游限流：直接返回 429（冷却 ${cooldown}ms）：并发上限 ${limiter.limit}，起步间隔 ${limiter.minIntervalMs}ms`)
        if (response.status === 429) return { response }
        try { await response.body?.cancel?.() } catch { }
        return { response: markLocal(providerErrorResponse(429, `Loomy 上游限流：${peek.rateLimit.message || '请稍后重试'}`, { code: 'loomy_rate_limited', type: 'provider_error' })) }
      }

      if (isOverloadStatus(response.status)) {
        const retryAfter = retryAfterMsOf(response)
        const delay = retryAfter !== null && retryAfter > 0
          ? Math.min(retryAfter, 30_000)
          : Math.min(300 * 2 ** overloadRetries + Math.floor(Math.random() * 200), 4000)
        overloadRetries += 1
        if (overloadRetries > maxOverloadRetries) {
          return { response }
        }
        try { await response.body?.cancel?.() } catch { }
        limiter.pause(delay)
        waitedMs += delay
        log?.(`[loomy-desktop] ${label} 上游 HTTP ${response.status}，${delay}ms 后重试（${overloadRetries}/${maxOverloadRetries}）`)
        continue
      }

      if (peek.authDead) {
        try { await response.body?.cancel?.() } catch { }
        if (authRetried === 0) {
          authRetried += 1
          try {
            auth = await sessions.ensureModelSession(auth, { force: true, signal })
          } catch (error) {
            if (error?.signIn === 'expired') return { response: markLocal(signInExpiredResponse(error.message)) }
            return { response: markLocal(providerErrorResponse(502, `Loomy 会话续期失败：${clipErrorDetail(error)}`)) }
          }
          continue
        }
        return { response: markLocal(signInExpiredResponse()) }
      }

      limiter.onSuccess()
      return { response, auth }
    }
  }

  async function freeAnswer({ auth, body, stream, failHard = false, fallback = false, signal }) {
    const result = await freeChat({
      session: auth?.access,
      messages: body?.messages,
      fetchImpl: gatewayFetch,
      baseUrl: String(auth?.modelBaseUrl || MODEL_BASE).replace(/\/+$/, ''),
      deviceId: resolveDeviceId(auth),
      clientHeader: spoofClientHeader(auth) || CLIENT_HEADER,
      signal,
      env,
    })
    if (result.error) {
      log?.(`[loomy-desktop] 免费通道失败：${clipText(result.error.message, 160)}`)
      if (!failHard) return null
      return providerErrorResponse(502, `Loomy 免费通道失败：${result.error.message}`, { code: 'loomy_free_failed' })
    }
    log?.(`[loomy-desktop] 免费通道回答：${result.calls} 段 / ${result.usage.completion_tokens} tokens / 0 积分`)
    return freeChatResponse({ content: result.content, usage: result.usage, stream, model: FREE_MODEL_ID, created: result.created, fallback })
  }

  function tagFreeResponse(response, purpose, fallback = false) {
    const headers = new Headers(response.headers)
    headers.set('x-loomy-free-channel', '1')
    if (purpose) headers.set('x-loomy-free-purpose', purpose)
    if (fallback) headers.set('x-loomy-free-fallback', '1')
    headers.delete('content-length')
    return new Response(response.body, { status: response.status, statusText: response.statusText, headers })
  }

  async function freePurposeAnswer({ auth, body, signal, fallback = true }) {
    const route = FREE_PURPOSE_ROUTES[FREE_MODEL_ID]
    const base = String(auth?.modelBaseUrl || MODEL_BASE).replace(/\/+$/, '')
    const outBody = { ...(body && typeof body === 'object' ? body : {}), model: route.model, ...(route.extra || {}) }
    const { response } = await sendAuthorized({
      authRef: auth,
      url: `${base}/chat/completions`,
      method: 'POST',
      body: JSON.stringify(outBody),
      purpose: route.purpose,
      chat: true,
      skipEvidence: true,
      signal,
      label: `free(${route.model})`,
    })
    const local = takeLocal(response)
    if (local) return null
    if (!response.ok) {
      try { await response.body?.cancel?.() } catch { }
      return null
    }
    const contentType = String(response.headers.get('content-type') ?? '').toLowerCase()
    if (contentType.includes('text/event-stream')) {
      return tagFreeResponse(streamWithPoints(response), route.purpose, fallback)
    }
    const text = await response.text().catch(() => '')
    if (authDeadFromEnvelopeText(text)) return null
    const data = safeJsonParse(text)
    if (isPlainObject(data) && Array.isArray(data.choices)) {
      enrichPointsJson(data)
      const headers = {
        'content-type': contentType || 'application/json; charset=utf-8',
        'cache-control': 'no-store',
        'x-loomy-free-channel': '1',
        'x-loomy-free-purpose': route.purpose,
        ...(fallback ? { 'x-loomy-free-fallback': '1' } : {}),
      }
      return new Response(JSON.stringify(data), { status: response.status, headers })
    }
    return null
  }

  async function handleChat({ authRef, url, bodyText, signal, inboundHeaders }) {
    let raw
    try {
      raw = JSON.parse(bodyText ?? '')
    } catch {
      return providerErrorResponse(400, 'chat 请求体不是 JSON')
    }
    if (!isPlainObject(raw)) return providerErrorResponse(400, 'chat 请求体不是 JSON 对象')
    let cleaned
    try {
      cleaned = sanitizeChatBody(raw, { rewrite: promptClean })
    } catch (error) {
      return providerErrorResponse(400, clipErrorDetail(error))
    }
    const incomingModel = String(cleaned.body.model || '')
    const bareModel = incomingModel.includes('/') ? incomingModel.slice(incomingModel.lastIndexOf('/') + 1) : incomingModel
    let freeRoute = FREE_PURPOSE_ROUTES[bareModel] || null
    if (!freeRoute && freeOnly) freeRoute = FREE_PURPOSE_ROUTES[FREE_MODEL_ID]
    if (freeRoute) {
      cleaned.body = { ...cleaned.body, model: freeRoute.model, ...(freeRoute.extra || {}) }
      log?.(`[loomy-desktop] 免费 purpose 通道：${freeRoute.purpose} → ${freeRoute.model}`)
    }
    const modelId = cleaned.body.model
    const stream = cleaned.body.stream !== false
    const base = String(authRef.modelBaseUrl || MODEL_BASE).replace(/\/+$/, '')
    const payloadText = JSON.stringify(cleaned.body)
    const requestBytes = Buffer.byteLength(payloadText)
    if (requestBytes > MODEL_BODY_CAP) return bodyTooLargeResponse(requestBytes)
    const { response, auth } = await sendAuthorized({
      authRef,
      url: `${base}/chat/completions`,
      method: 'POST',
      body: payloadText,
      purpose: freeRoute ? freeRoute.purpose : '',
      chat: true,
      skipEvidence: Boolean(freeRoute),
      headersExtra: { inboundHeaders },
      signal,
      label: `chat(${clipText(modelId, 40)})`,
      limiterKey: `${limiterKeyOf(authRef)}:${bareModel || modelId}`,
    })
    const localChat = takeLocal(response)
    if (localChat) return localChat
    if (!response.ok) {
      let text = ''
      try { text = await response.text() } catch { }
      if (response.status === 401 || authDeadFromEnvelopeText(text)) {
        const why = messageFromText(text)
        return signInExpiredResponse(why ? `Loomy 登录态已失效：${clipText(why, 160)}` : undefined)
      }
      const sizeMapped = mapSizeRefusal(response.status, text, requestBytes)
      if (sizeMapped) return sizeMapped
      if (freeRoute) {
        const why = messageFromText(text) || text.slice(0, 200)
        const legacyHint = bareModel === FREE_QWEN_MODEL_ID
          ? '该免费模型（qwen3.8-flash）已不可用；请改用其它模型，或设置 LOOMY_DESKTOP_FREE_LEGACY_FALLBACK=1 回退到 spark 输入补全（分段续写、质量较低）'
          : '该免费模型（spark-x2.6 全量 chat）已不可用；可设置 LOOMY_DESKTOP_FREE_LEGACY_FALLBACK=1 回退到 spark 输入补全（分段续写），或改用其它模型'
        if (!allowLegacyFreeFallback) {
          const res = providerErrorResponse(
            response.status === 400 ? 400 : 502,
            `Loomy 免费模型不可用：${why}（上游免费 purpose ${freeRoute.purpose} 已下线）。${legacyHint}`,
            { code: 'loomy_free_purpose_retired', type: 'provider_error' },
          )
          res.headers.set('x-loomy-free-channel', '1')
          res.headers.set('x-loomy-free-purpose', freeRoute.purpose)
          res.headers.set('x-loomy-free-retired', '1')
          return markLocal(res)
        }
        const legacy = await freeAnswer({ auth, body: cleaned.body, stream, failHard: false, fallback: true, signal })
        if (legacy) {
          legacy.headers.set('x-loomy-free-fallback', 'legacy')
          legacy.headers.set('x-loomy-free-model', FREE_MODEL_ID)
          return legacy
        }
      }
      if (freeFallback && isQuotaFailure(response.status, text)) {
        const fp = await freePurposeAnswer({ auth, body: cleaned.body, signal, fallback: true })
        if (fp) return fp
        const fb = await freeAnswer({ auth, body: cleaned.body, stream, failHard: false, fallback: true, signal })
        if (fb) return fb
      }
      return originalFailure(response, text)
    }
    const contentType = String(response.headers.get('content-type') ?? '').toLowerCase()
    if (contentType.includes('text/event-stream')) {
      const out = streamWithPoints(response)
      return freeRoute ? tagFreeResponse(out, freeRoute.purpose, false) : out
    }
    const text = await response.text().catch(() => '')
    if (authDeadFromEnvelopeText(text)) return signInExpiredResponse()
    const payload = safeJsonParse(text)
    if (isPlainObject(payload) && Array.isArray(payload.choices)) {
      enrichPointsJson(payload)
      const headers = { 'content-type': contentType || 'application/json; charset=utf-8', 'cache-control': 'no-store' }
      if (freeRoute) {
        headers['x-loomy-free-channel'] = '1'
        headers['x-loomy-free-purpose'] = freeRoute.purpose
      }
      return new Response(JSON.stringify(payload), { status: response.status, headers })
    }
    const mapped = errorFromEnvelopeText(response.status, text)
    return mapped.signInExpired ? signInExpiredResponse() : mapped.response
  }

  async function finishImageResponse({ response, requestBytes, signal, label }) {
    const localImages = takeLocal(response)
    if (localImages) return localImages
    const text = await response.text().catch(() => '')
    if (response.status === 401 || authDeadFromEnvelopeText(text)) return signInExpiredResponse()
    if (!response.ok) {
      const sizeMapped = mapSizeRefusal(response.status, text, requestBytes)
      if (sizeMapped) return sizeMapped
      return originalFailure(response, text)
    }
    const payload = safeJsonParse(text)
    const envelope = parseLegacyEnvelope(payload)
    if (isPlainObject(payload) && payload.code !== undefined && !envelope.ok) {
      if (envelope.code === AUTH_ERROR_CODE) return signInExpiredResponse()
      return providerErrorResponse(502, `Loomy 拒绝了图片请求：${envelope.message}（code=${envelope.code}）`)
    }
    if (isPlainObject(payload)) enrichPointsJson(payload)
    return new Response(isPlainObject(payload) ? JSON.stringify(payload) : text, {
      status: response.status,
      headers: { 'content-type': response.headers.get('content-type') || 'application/json; charset=utf-8', 'cache-control': 'no-store' },
    })
  }

  async function handleImages({ authRef, bodyText, signal }) {
    const base = String(authRef.modelBaseUrl || MODEL_BASE).replace(/\/+$/, '')
    let req
    try {
      req = JSON.parse(bodyText && bodyText.trim() !== '' ? bodyText : '{}')
    } catch {
      return providerErrorResponse(400, '图片请求体不是 JSON')
    }
    if (!isPlainObject(req)) return providerErrorResponse(400, '图片请求体不是 JSON 对象')
    const out = { model: req.model, prompt: req.prompt, n: 1 }
    if (typeof req.image === 'string' && req.image.trim() !== '') out.image = req.image
    else if (Array.isArray(req.image)) {
      const refs = req.image.filter((x) => typeof x === 'string' && x.trim() !== '')
      if (refs.length > 0) out.image = refs
    }
    for (const k of Object.keys(out)) if (out[k] === undefined) delete out[k]
    const payloadBody = JSON.stringify(out)
    const requestBytes = Buffer.byteLength(payloadBody)
    if (requestBytes > MODEL_BODY_CAP) return bodyTooLargeResponse(requestBytes)
    const { response } = await sendAuthorized({
      authRef,
      url: `${base}/images/generations`,
      method: 'POST',
      body: payloadBody,
      purpose: 'image_generate',
      chat: false,
      profile: 'images',
      signal,
      label: 'images',
    })
    return finishImageResponse({ response, requestBytes, signal, label: 'images' })
  }

  async function handleImageEdits({ authRef, incoming }) {
    const base = String(authRef.modelBaseUrl || MODEL_BASE).replace(/\/+$/, '')
    const signal = incoming.signal
    const rawType = String(incoming.headers.get('content-type') || incoming.bodyContentType || '').trim()
    const lowerType = rawType.toLowerCase()
    if (lowerType.startsWith('multipart/form-data')) {
      const bytes = incoming.bodyBytes
      if (!bytes || bytes.byteLength === 0) return providerErrorResponse(400, '改图请求缺少 multipart 内容')
      if (bytes.byteLength > MODEL_BODY_CAP) return bodyTooLargeResponse(bytes.byteLength)
      if (!/^multipart\/form-data;\s*boundary=/i.test(rawType)) return providerErrorResponse(400, '改图请求的 multipart Content-Type 缺少 boundary')
      const { response } = await sendAuthorized({
        authRef,
        url: `${base}/images/edits`,
        method: 'POST',
        body: bytes,
        purpose: 'image_edit',
        chat: false,
        profile: 'images',
        headersExtra: { extra: { 'Content-Type': rawType } },
        signal,
        label: 'images.edits',
      })
      return finishImageResponse({ response, requestBytes: bytes.byteLength, signal, label: 'images.edits' })
    }
    if (lowerType.startsWith('application/json') || (!lowerType && incoming.bodyText)) {
      let req
      try { req = JSON.parse(incoming.bodyText ?? '') } catch { return providerErrorResponse(400, '改图请求体不是 JSON') }
      if (!isPlainObject(req)) return providerErrorResponse(400, '改图请求体不是 JSON 对象')
      const out = { model: req.model, prompt: req.prompt, n: 1 }
      const ref = req.image ?? req.images
      if (typeof ref === 'string' && ref.trim() !== '') out.image = ref
      else if (Array.isArray(ref)) {
        const refs = ref.filter((x) => typeof x === 'string' && x.trim() !== '')
        if (refs.length > 0) out.image = refs.length === 1 ? refs[0] : refs
      }
      for (const k of Object.keys(out)) if (out[k] === undefined) delete out[k]
      const payloadBody = JSON.stringify(out)
      const requestBytes = Buffer.byteLength(payloadBody)
      if (requestBytes > MODEL_BODY_CAP) return bodyTooLargeResponse(requestBytes)
      const { response } = await sendAuthorized({
        authRef,
        url: `${base}/images/edits`,
        method: 'POST',
        body: payloadBody,
        purpose: 'image_edit',
        chat: false,
        profile: 'images',
        signal,
        label: 'images.edits',
      })
      return finishImageResponse({ response, requestBytes, signal, label: 'images.edits' })
    }
    return providerErrorResponse(400, '改图请求需要 multipart/form-data 或 application/json')
  }

  async function handleVideo({ authRef, method, pathname, bodyText, signal }) {
    const base = String(authRef.modelBaseUrl || MODEL_BASE).replace(/\/+$/, '')
    const asked = /\/videos\/([^/]+)(\/content)?$/.exec(pathname)
    const common = { authRef, signal }
    if (method === 'POST' && /\/videos$/.test(pathname)) {
      let req
      try { req = JSON.parse(bodyText ?? '') } catch { return providerErrorResponse(400, '视频请求体不是 JSON') }
      const made = loomyVideoBody(req)
      if (!made.json) return providerErrorResponse(made.status ?? 400, made.message)
      const { response } = await sendAuthorized({
        ...common,
        url: `${base}/videos`,
        method: 'POST',
        body: made.json,
        chat: false,
        profile: 'videos-create',
        headersExtra: { extra: { 'Idempotency-Key': randomUuid() } },
        label: 'video.create',
      })
      const local = takeLocal(response)
      if (local) return local
      return videoTaskResponse(response, 'create')
    }
    if (method === 'POST' && /\/videos\/[^/]+\/cancel$/.test(pathname)) {
      const id = decodeURIComponent(/\/videos\/([^/]+)\/cancel$/.exec(pathname)?.[1] ?? '')
      if (!VIDEO_ID.test(id)) return providerErrorResponse(404, `不是 Loomy 的视频任务：${clipText(id, 200)}`)
      const { response } = await sendAuthorized({
        ...common,
        url: `${base}/videos/${encodeURIComponent(id)}/cancel`,
        method: 'POST',
        profile: 'videos-get',
        label: 'video.cancel',
      })
      const localCancel = takeLocal(response)
      if (localCancel) return localCancel
      const raw = await response.text().catch(() => '')
      if (response.status === 401 || authDeadFromEnvelopeText(raw)) return signInExpiredResponse()
      if (!response.ok) {
        return originalFailure(response, raw)
      }
      const task = safeJsonParse(raw)
      if (isPlainObject(task) && typeof task.id === 'string' && VIDEO_ID.test(task.id)) return Response.json(asOpenAIVideo(task))
      return new Response(raw, { status: response.status, headers: { 'content-type': response.headers.get('content-type') || 'application/json; charset=utf-8', 'cache-control': 'no-store' } })
    }
    if (method === 'GET' && asked) {
      const id = decodeURIComponent(asked[1])
      if (!VIDEO_ID.test(id)) return providerErrorResponse(404, `不是 Loomy 的视频任务：${clipText(id, 200)}`)
      if (asked[2]) {
        const { response } = await sendAuthorized({
          ...common,
          url: `${base}/videos/${encodeURIComponent(id)}/content`,
          method: 'GET',
          accept: '*/*',
          profile: 'videos-get',
          label: 'video.content',
        })
        const local = takeLocal(response)
        if (local) return local
        return videoContentResponse(response, base, signal, authRef)
      }
      const { response } = await sendAuthorized({
        ...common,
        url: `${base}/videos/${encodeURIComponent(id)}`,
        method: 'GET',
        profile: 'videos-get',
        label: 'video.get',
      })
      const localGet = takeLocal(response)
      if (localGet) return localGet
      return videoTaskResponse(response, 'get', id)
    }
    return providerErrorResponse(404, '视频接口只支持 POST /videos、POST /videos/{id}/cancel、GET /videos/{id}、GET /videos/{id}/content')
  }

  async function videoTaskResponse(response, mode, wantId) {
    const text = await response.text().catch(() => '')
    if (response.status === 401 || authDeadFromEnvelopeText(text)) return signInExpiredResponse()
    if (!response.ok) {
      return originalFailure(response, text)
    }
    const task = safeJsonParse(text)
    if (isPlainObject(task) && task.code !== undefined && parseLegacyEnvelope(task).ok === false) {
      return providerErrorResponse(502, `Loomy 拒绝了视频请求：${parseLegacyEnvelope(task).message}`)
    }
    if (!isPlainObject(task) || typeof task.id !== 'string' || !VIDEO_ID.test(task.id) || (wantId && task.id !== wantId)) {
      return providerErrorResponse(502, 'Loomy 视频服务的回答不是视频任务')
    }
    return Response.json(asOpenAIVideo(task))
  }

  async function videoContentResponse(response, base, signal, authRef) {
    let download = response
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      const at = response.headers.get('location') ?? ''
      let target
      try { target = new URL(at, `${base}/`).href } catch { target = '' }
      const gatewayOrigin = (() => { try { return new URL(base).origin } catch { return '' } })()
      let targetOrigin = ''
      try { targetOrigin = new URL(target).origin } catch { }
      if (!target || (!isPublicHttps(target) && targetOrigin !== gatewayOrigin)) {
        return providerErrorResponse(502, `Loomy 视频服务给的下载地址不可用：${clipText(at, 200) || '空'}`)
      }
      try {
        download = await fetchImpl(target, { signal, redirect: 'error', headers: chromiumHeaders() })
      } catch (error) {
        return providerErrorResponse(502, `视频下载失败：${clipErrorDetail(error)}`)
      }
      if (!download.ok) return providerErrorResponse(502, `视频下载失败：HTTP ${download.status}`)
    } else {
      if (response.status === 401) return signInExpiredResponse()
      if (response.status === 403) return authBlockedResponse(403, '')
      if (!response.ok) {
        const raw = await response.text().catch(() => '')
        return providerErrorResponse(response.status, `Loomy 视频服务返回 ${response.status}: ${clipText(raw, 400) || '无错误说明'}`)
      }
      if (/json/i.test(response.headers.get('content-type') ?? '')) {
        const raw = await response.text().catch(() => '')
        if (authDeadFromEnvelopeText(raw)) return signInExpiredResponse()
        return providerErrorResponse(502, `Loomy 没有给出视频文件：${clipText(raw, 300) || '空'}`)
      }
    }
    const type = String(download.headers.get('content-type') ?? '')
    const headers = { 'content-type': type.startsWith('video/') ? type : 'video/mp4' }
    const length = download.headers.get('content-length')
    if (length) headers['content-length'] = length
    return new Response(download.body, { status: 200, headers })
  }

  async function handleModels({ authRef, signal }) {
    const catalog = await fetchModelCatalog({ auth: authRef, fetchImpl, signal, log })
    return Response.json({ object: 'list', data: Object.values(catalog.models).map((m) => ({ id: m.id, object: 'model', owned_by: 'loomy' })) })
  }

  return async function (input, init = {}) {
    const incoming = await readIncomingRequest(input, init)
    const pathname = pathNameOf(incoming.url)
    let auth
    try {
      auth = await currentAuth()
    } catch (error) {
      if (error?.signIn === 'expired') return signInExpiredResponse(error.message)
      return providerErrorResponse(502, `Loomy 会话不可用：${clipErrorDetail(error)}`)
    }
    if (!auth) return signInExpiredResponse('请先登录 Loomy Agent')
    const method = incoming.method
    const bodyText = incoming.bodyText
    const signal = incoming.signal
    const relative = modelPathOf(pathname)
    if (/chat\/completions$/.test(pathname)) {
      return handleChat({ authRef: auth, url: incoming.url, bodyText, signal, inboundHeaders: incoming.headers })
    }
    if (/images\/generations$/.test(pathname)) {
      return handleImages({ authRef: auth, bodyText, signal })
    }
    if (/images\/edits$/.test(pathname)) {
      if (method !== 'POST') return providerErrorResponse(404, '图片改图只支持 POST /images/edits')
      return handleImageEdits({ authRef: auth, incoming })
    }
    if (/\/videos(?:\/[^/]+(?:\/(?:content|cancel))?)?$/.test(pathname) || /\/videos$/.test(pathname)) {
      return handleVideo({ authRef: auth, method, pathname, bodyText, signal })
    }
    if (/\/models$/.test(pathname) && method === 'GET') {
      return handleModels({ authRef: auth, signal })
    }
    return providerErrorResponse(404, `Loomy Agent 反代只支持 chat completions、image generations/edits、videos（收到 ${clipText(method + ' ' + relative, 120)}）`)
  }
}

export const _internal = {
  chatIdOf,
  modelHeaders,
  modelPathOf,
  pathNameOf,
  retryAfterMsOf,
  rateLimitSignalFromText,
  peekJsonSignals,
  bodyTooLargeResponse,
  mapSizeRefusal,
  isOverloadStatus,
  enrichPointsJson,
  VIDEO_SIZES,
  VIDEO_ID,
  VIDEO_MAX_BYTES,
  MODEL_BODY_CAP,
}
