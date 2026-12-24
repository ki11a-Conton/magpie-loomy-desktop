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

export function beijingDateString(date = new Date()) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai' }).format(date)
}

export function nextBeijingMidnightIso(now = Date.now()) {
  const bj = new Date(now + 8 * 3600_000)
  return new Date(Date.UTC(bj.getUTCFullYear(), bj.getUTCMonth(), bj.getUTCDate() + 1) - 8 * 3600_000).toISOString()
}

export function parseRetryAfterMs(header) {
  if (typeof header !== 'string' || header.trim() === '') return null
  const value = header.trim()
  if (/^\d+$/.test(value)) return Math.max(0, Number(value) * 1000)
  const at = Date.parse(value)
  return Number.isFinite(at) ? Math.max(0, at - Date.now()) : null
}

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
      rawBody = await input.clone().arrayBuffer()
    } catch {
      rawBody = undefined
    }
  }
  let bodyText
  let bodyBytes
  let bodyContentType = ''
  if (rawBody === undefined || rawBody === null) {
    bodyText = undefined
    bodyBytes = undefined
  } else if (typeof rawBody === 'string') {
    bodyBytes = new TextEncoder().encode(rawBody)
    bodyText = rawBody
  } else if (rawBody instanceof Uint8Array) {
    bodyBytes = rawBody
    bodyText = new TextDecoder().decode(rawBody)
  } else if (rawBody instanceof ArrayBuffer) {
    bodyBytes = new Uint8Array(rawBody)
    bodyText = new TextDecoder().decode(bodyBytes)
  } else if (ArrayBuffer.isView(rawBody)) {
    bodyBytes = new Uint8Array(rawBody.buffer, rawBody.byteOffset, rawBody.byteLength)
    bodyText = new TextDecoder().decode(bodyBytes)
  } else if ((typeof FormData !== 'undefined' && rawBody instanceof FormData) || rawBody instanceof URLSearchParams || rawBody instanceof Blob) {
    try {
      const serialized = new Request('http://local.invalid/body', { method: 'POST', body: rawBody })
      bodyBytes = new Uint8Array(await serialized.arrayBuffer())
      bodyContentType = serialized.headers.get('content-type') || ''
      bodyText = (rawBody instanceof URLSearchParams) ? new TextDecoder().decode(bodyBytes) : undefined
    } catch {
      bodyBytes = undefined
      bodyText = String(rawBody)
    }
  } else {
    bodyText = String(rawBody)
  }
  const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined)
  return { url, method, headers, bodyText, bodyBytes, bodyContentType, signal }
}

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
