// 通用小工具：base64url、哈希、时间、请求体读取、重试等待。
import { createHash, randomBytes, randomUUID } from 'node:crypto'

export const randomUuid = () => randomUUID()

export function randomToken(bytes = 32) {
  return randomBytes(bytes).toString('base64url')
}

export function sha256Base64url(text) {
  return createHash('sha256').update(text).digest('base64url')
}

export function sha256Hex(text) {
  return createHash('sha256').update(String(text)).digest('hex')
}

export function randomHex(bytes = 16) {
  return randomBytes(bytes).toString('hex')
}

export function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

export function clipText(value, limit = 300) {
  const text = typeof value === 'string' ? value : String(value ?? '')
  return text.length > limit ? `${text.slice(0, limit)}…` : text
}

export function safeJsonParse(text) {
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

export function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new DOMException('Aborted', 'AbortError'))
      return
    }
    const timer = setTimeout(() => {
      cleanup()
      resolve()
    }, ms)
    timer.unref?.()
    const onAbort = () => {
      cleanup()
      reject(signal.reason ?? new DOMException('Aborted', 'AbortError'))
    }
    const cleanup = () => {
      clearTimeout(timer)
      signal?.removeEventListener?.('abort', onAbort)
    }
    signal?.addEventListener?.('abort', onAbort, { once: true })
  })
}

/** Asia/Shanghai 的 YYYY-MM-DD（桌面端 businessDateNow 同款）。 */
export function beijingDateString(date = new Date()) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai' }).format(date)
}

/** 下一个北京时间 0 点的 ISO 时刻（每日积分重置点）。 */
export function nextBeijingMidnightIso(now = Date.now()) {
  const bj = new Date(now + 8 * 3600_000)
  return new Date(Date.UTC(bj.getUTCFullYear(), bj.getUTCMonth(), bj.getUTCDate() + 1) - 8 * 3600_000).toISOString()
}

/** 解析 Retry-After：秒数或 HTTP 日期。 */
export function parseRetryAfterMs(header) {
  if (typeof header !== 'string' || header.trim() === '') return null
  const value = header.trim()
  if (/^\d+$/.test(value)) return Math.max(0, Number(value) * 1000)
  const at = Date.parse(value)
  return Number.isFinite(at) ? Math.max(0, at - Date.now()) : null
}

/** 归一化 Headers 来源（Headers / 普通对象 / 数组）。 */
export function toHeaders(input) {
  if (input instanceof Headers) return new Headers(input)
  if (Array.isArray(input)) return new Headers(input)
  const headers = new Headers()
  if (isPlainObject(input)) {
    for (const [key, value] of Object.entries(input)) {
      if (value === undefined || value === null) continue
      headers.set(key, String(value))
    }
  }
  return headers
}

/**
 * 读取 loader.fetch 的入参：可能是 Request，也可能是 URL 字符串 + init。
 * 返回统一结构，body 已读成文本（模型请求都是 JSON）。
 */
export async function readIncomingRequest(input, init = {}) {
  const url = typeof input === 'string'
    ? input
    : input instanceof URL
      ? input.href
      : String(input?.url ?? '')
  const method = String(init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase()
  const headers = toHeaders(init?.headers ?? (input instanceof Request ? input.headers : undefined))
  let rawBody = init?.body
  if (rawBody === undefined && input instanceof Request && method !== 'GET' && method !== 'HEAD') {
    try {
      rawBody = await input.clone().text()
    } catch {
      rawBody = undefined
    }
  }
  let bodyText
  if (typeof rawBody === 'string') bodyText = rawBody
  else if (rawBody instanceof Uint8Array) bodyText = new TextDecoder().decode(rawBody)
  else if (rawBody instanceof ArrayBuffer) bodyText = new TextDecoder().decode(new Uint8Array(rawBody))
  else if (rawBody === undefined || rawBody === null) bodyText = undefined
  else bodyText = String(rawBody)
  const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined)
  return { url, method, headers, bodyText, signal }
}

/** OpenAI usage.points_consumed → usage.credit（magpie 只认 usage.credit）。 */
export function applyPointsCredit(usage) {
  if (!isPlainObject(usage)) return false
  const raw = usage.points_consumed
  const points = typeof raw === 'number' ? raw : Number(raw)
  if (!Number.isFinite(points) || points < 0) return false
  usage.credit = Math.round(points * 100) / 100
  return true
}

export function positiveInt(value, fallback) {
  const n = Number(value)
  return Number.isSafeInteger(n) && n > 0 ? n : fallback
}

export function nonNegativeNumber(value) {
  const n = Number(value)
  return Number.isFinite(n) && n >= 0 ? n : undefined
}
