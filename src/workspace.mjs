// Loomy 工作区 API（Cookie 会话）与桌面登录协议。
// 端点来自 app.asar：chunk-MYPSKMC3.js（Dr / PointsClient / BrowserLoginService / DeviceEvidenceService）。
import {
  CLIENT_HEADER,
  CLIENT_ID,
  COOKIE_NAME,
  REDIRECT_URI,
  WORKSPACE_BASE,
  REWARD_VERIFICATION_HEADER,
} from './constants.mjs'
import { LoomyApiError, parseWorkspaceEnvelope } from './errors.mjs'
import { readInstallationAttribution as readInstallationAttributionImpl } from './attribution.mjs'
import { chromiumHeaders } from './desktop-headers.mjs'
import { spoofClientHeader } from './spoof.mjs'
import { readMachineDeviceId as readMachineDeviceIdImpl } from './machine-id.mjs'
import { clipText, isPlainObject, parseRetryAfterMs, randomToken, sha256Base64url, sleep } from './util.mjs'

const DEFAULT_TIMEOUT_MS = 30_000

/** 接受裸 token 或完整 Cookie 字符串。 */
export function normalizeCookie(cookie) {
  const raw = String(cookie ?? '').trim().replace(/^cookie:\s*/i, '')
  if (raw === '') return ''
  if (!raw.includes('=')) return `${COOKIE_NAME}=${raw}`
  if (/(?:^|;\s*)loomy_web_session=/.test(raw)) return raw
  return `${COOKIE_NAME}=${raw}`
}

export function cookieValueOf(cookie) {
  const raw = normalizeCookie(cookie)
  const match = /(?:^|;\s*)loomy_web_session=([^;]*)/.exec(raw)
  return match ? match[1] : ''
}

export function setCookiesFrom(headers) {
  if (!headers) return []
  if (typeof headers.getSetCookie === 'function') {
    const list = headers.getSetCookie()
    if (Array.isArray(list)) return list
  }
  const single = headers.get?.('set-cookie')
  return single ? [single] : []
}

/** 从响应 Set-Cookie 提取 loomy_web_session，拼成可复用的 Cookie 头。 */
export function sessionCookieFromHeaders(headers) {
  const pairs = []
  for (const item of setCookiesFrom(headers)) {
    const first = String(item ?? '').split(';')[0].trim()
    if (first.startsWith(`${COOKIE_NAME}=`)) pairs.push(first)
  }
  if (pairs.length === 0) return ''
  return pairs[pairs.length - 1]
}

export class WorkspaceClient {
  constructor({ baseUrl = WORKSPACE_BASE, cookie = '', fetchImpl = fetch, timeoutMs = DEFAULT_TIMEOUT_MS, clientHeader = CLIENT_HEADER, spoofKey = '' } = {}) {
    this.baseUrl = String(baseUrl).replace(/\/+$/, '')
    this.cookie = normalizeCookie(cookie)
    this.fetch = fetchImpl
    this.timeoutMs = timeoutMs
    this.clientHeader = clientHeader
    // LOOMY_SPOOF=1 时该账号的 spoof profile key；UA / X-Loomy-Client 跟随该身份。
    this.spoofKey = spoofKey
  }

  setCookie(cookie) {
    this.cookie = normalizeCookie(cookie)
  }

  async request(path, { method = 'GET', body, headers = {}, signal, origin = true, timeoutMs = this.timeoutMs, clientHeader = true } = {}) {
    const url = `${this.baseUrl}/api/workspace/${String(path).replace(/^\/+/, '')}`
    const verb = String(method).toUpperCase()
    // 桌面端工作区请求走 Electron session.fetch(Chromium)：wire 头带 Loomy 的 Chromium UA、zh-CN、
    // Sec-Fetch-Site: none / Sec-Fetch-Mode: no-cors / Sec-Fetch-Dest: empty 与 br,zstd 的 Accept-Encoding。
    const effectiveClientHeader = spoofClientHeader(this.spoofKey) || this.clientHeader
    const finalHeaders = chromiumHeaders({
      Accept: 'application/json',
      ...(this.clientHeader && clientHeader ? { 'X-Loomy-Client': effectiveClientHeader } : {}),
      ...(this.cookie ? { Cookie: this.cookie } : {}),
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...(verb !== 'GET' && verb !== 'HEAD' && origin ? { Origin: new URL(this.baseUrl).origin } : {}),
      ...headers,
    }, { spoofKey: this.spoofKey })
    // 只读请求（GET/HEAD）在上游 429/5xx/网络错误时重试；POST 不自动重试（避免重复副作用）。
    const canRetry = verb === 'GET' || verb === 'HEAD'
    const maxAttempts = canRetry ? 3 : 1
    let response = null
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      const signals = []
      if (signal) signals.push(signal)
      if (timeoutMs > 0) signals.push(AbortSignal.timeout(timeoutMs))
      try {
        response = await this.fetch(url, {
          method: verb,
          headers: finalHeaders,
          ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
          redirect: 'error',
          ...(signals.length > 0 ? { signal: signals.length === 1 ? signals[0] : AbortSignal.any(signals) } : {}),
        })
      } catch (error) {
        if (error?.name === 'AbortError' && signal?.aborted) throw error
        if (attempt < maxAttempts - 1) {
          const delay = Math.min(300 * 2 ** attempt + Math.floor(Math.random() * 150), 2000)
          await sleep(delay, signal)
          continue
        }
        throw new LoomyApiError(`连接 Loomy 工作区失败：${clipText(error?.message ?? error, 200)}`, { domain: 'workspace' })
      }
      if (canRetry && [429, 500, 502, 503, 504].includes(response.status) && attempt < maxAttempts - 1) {
        const retryAfter = parseRetryAfterMs(response.headers.get('retry-after'))
        const delay = Math.min((retryAfter !== null ? retryAfter : 300 * 2 ** attempt), 10_000)
        try { await response.body?.cancel?.() } catch { /* ignore */ }
        await sleep(Math.max(delay, 50), signal)
        response = null
        continue
      }
      break
    }
    if (!response) {
      throw new LoomyApiError('Loomy 工作区请求失败（无响应）', { domain: 'workspace' })
    }
    const text = await response.text().catch(() => '')
    let payload
    try {
      payload = JSON.parse(text)
    } catch {
      if (!response.ok) {
        throw new LoomyApiError(`Loomy 工作区返回 HTTP ${response.status}：${clipText(text, 200) || '空响应'}`, {
          status: response.status,
          domain: 'workspace',
        })
      }
      throw new LoomyApiError('Loomy 工作区返回了非 JSON 响应', { status: response.status, domain: 'workspace' })
    }
    try {
      return parseWorkspaceEnvelope(payload, response.status).data
    } catch (error) {
      if (error instanceof LoomyApiError && !error.rewardVerification && isPlainObject(payload)) {
        error.payload = payload
      }
      throw error
    }
  }

  me(options = {}) {
    return this.request('auth/me', options)
  }

  profile(options = {}) {
    return this.request('auth/profile', options)
  }

  async modelSession(options = {}) {
    // 桌面端 AuthClient 的 POST 不带 Origin（与 GT/points 不同）；见 surface-audit。
    return this.request('auth/model-session', { method: 'POST', body: {}, origin: false, ...options })
  }

  async pointsSummary(options = {}) {
    return this.request('auth/points-summary', options)
  }

  async pointsUsage(timezone = 'Asia/Shanghai', options = {}) {
    const query = new URLSearchParams({ timezone })
    return this.request(`points/usage?${query}`, options)
  }

  async pointsRecords({ pageNo = 1, pageSize = 20, direction = 'debit', granularity = 'chat' } = {}, options = {}) {
    const query = new URLSearchParams({ pageNo: String(pageNo), pageSize: String(pageSize), direction, granularity })
    return this.request(`points/records?${query}`, options)
  }

  async dailyCheckIn({ businessDate, verificationId, evidenceHeaders } = {}, options = {}) {
    if (typeof businessDate !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(businessDate)) {
      throw new Error('签到日期无效（需要 YYYY-MM-DD）')
    }
    return this.request('points/daily-check-in', {
      method: 'POST',
      body: { businessDate },
      headers: {
        ...(verificationId ? { [REWARD_VERIFICATION_HEADER]: verificationId } : {}),
        ...(evidenceHeaders ?? {}),
      },
      ...options,
    })
  }

  async verifyReward(materials, options = {}) {
    return this.request('points/reward-verification/verify', {
      method: 'POST',
      body: materials,
      ...options,
    })
  }

  async deviceEvidenceRequests({ codeChallenge, silent = false }, options = {}) {
    return this.request('device-evidence/requests', {
      method: 'POST',
      body: {
        clientId: CLIENT_ID,
        version: 1,
        codeChallengeMethod: 'S256',
        codeChallenge,
        ...(silent ? { silent: true } : {}),
      },
      timeoutMs: 10_000,
      clientHeader: false,
      ...options,
    })
  }

  async deviceEvidenceResult({ requestId, codeVerifier }, options = {}) {
    return this.request('device-evidence/result', {
      method: 'POST',
      body: { requestId, codeVerifier },
      timeoutMs: 10_000,
      clientHeader: false,
      ...options,
    })
  }

  async deviceEvidenceComplete({ requestId, codeVerifier, completionToken }, options = {}) {
    return this.request('device-evidence/complete', {
      method: 'POST',
      body: { requestId, codeVerifier, completionToken },
      timeoutMs: 10_000,
      clientHeader: false,
      ...options,
    })
  }

  async deviceEvidenceCancel({ requestId, codeVerifier }, options = {}) {
    return this.request('device-evidence/cancel', {
      method: 'POST',
      body: { requestId, codeVerifier },
      timeoutMs: 10_000,
      clientHeader: false,
      ...options,
    })
  }
}

// ── 桌面浏览器登录协议 ──────────────────────────────────────────────────

const TOKEN_RE = /^[A-Za-z0-9_-]{1,256}$/
const CHALLENGE_RE = /^[A-Za-z0-9_-]{43}$/
const CALLBACK_RE = /loomy-desktop:\/\/auth\/callback\?[^\s"'<>]+/

export function createPkce() {
  const verifier = randomToken(32)
  const state = randomToken(32)
  const codeChallenge = sha256Base64url(verifier)
  return { verifier, state, codeChallenge }
}

/**
 * POST /api/auth/desktop/requests → {requestId, authorizeUrl, expiresIn}
 * 桌面端候选体顺序（去重）：[deviceId+attribution, deviceId, attribution+base, base(deviceEvidence), without deviceEvidence]；
 * 只有 400 INVALID_REQUEST/INVALID_PARAM 才回退。attribution 来自安装归因 marker（channel/visitedId，见 attribution.mjs）。
 */
export async function startDesktopLogin({
  workspaceBase = WORKSPACE_BASE,
  fetchImpl = fetch,
  clientHeader = CLIENT_HEADER,
  signal,
  deviceId,
  attribution,
  readMachineDeviceId = readMachineDeviceIdImpl,
  readInstallationAttribution = readInstallationAttributionImpl,
} = {}) {
  const base = String(workspaceBase).replace(/\/+$/, '')
  const pkce = createPkce()
  let machineId = typeof deviceId === 'string' ? deviceId.trim() : ''
  if (!machineId && typeof readMachineDeviceId === 'function') {
    try { machineId = String(await readMachineDeviceId() || '').trim() } catch { machineId = '' }
  }
  let attr = attribution
  if (attr === undefined && typeof readInstallationAttribution === 'function') {
    try { attr = readInstallationAttribution() } catch { attr = null }
  }
  const attrFields = attr && typeof attr.channel === 'string' && attr.channel
    ? { channel: attr.channel, ...(typeof attr.visitedId === 'string' && attr.visitedId ? { visitedId: attr.visitedId } : {}) }
    : null
  const baseBody = {
    clientId: CLIENT_ID,
    redirectUri: REDIRECT_URI,
    state: pkce.state,
    codeChallenge: pkce.codeChallenge,
    codeChallengeMethod: 'S256',
    deviceEvidence: { version: 1 },
  }
  const { deviceEvidence: _evidence, ...withoutEvidence } = baseBody
  const withDevice = machineId ? { ...baseBody, deviceId: machineId } : null
  const withAttr = attrFields ? { ...baseBody, ...attrFields } : null
  const withBoth = machineId && attrFields ? { ...baseBody, deviceId: machineId, ...attrFields } : null
  const seenBodies = new Set()
  const candidates = []
  for (const body of [withBoth, withDevice, withAttr, baseBody, withoutEvidence]) {
    if (!body) continue
    const key = JSON.stringify(body)
    if (seenBodies.has(key)) continue
    seenBodies.add(key)
    candidates.push(body)
  }
  const headers = chromiumHeaders({
    Accept: 'application/json',
    'Content-Type': 'application/json',
    ...(clientHeader ? { 'X-Loomy-Client': clientHeader } : {}),
  })
  let response
  let payload
  let data
  let accepted = null
  for (let i = 0; i < candidates.length; i++) {
    response = await fetchImpl(`${base}/api/auth/desktop/requests`, {
      method: 'POST',
      headers,
      body: JSON.stringify(candidates[i]),
      credentials: 'omit',
      redirect: 'error',
      ...(signal ? { signal } : {}),
    })
    const text = await response.text().catch(() => '')
    try {
      payload = JSON.parse(text)
    } catch {
      throw new LoomyApiError(`Loomy 登录请求返回非 JSON（HTTP ${response.status}）`, { status: response.status })
    }
    try {
      data = parseWorkspaceEnvelope(payload, response.status).data
      accepted = candidates[i]
      break
    } catch (error) {
      const code = error?.code || payload?.code
      const invalid = response.status === 400 && (code === 'INVALID_REQUEST' || code === 'INVALID_PARAM')
      if (invalid && i < candidates.length - 1) continue
      throw error
    }
  }
  const requestId = typeof data?.requestId === 'string' ? data.requestId : ''
  const authorizeUrl = typeof data?.authorizeUrl === 'string' ? data.authorizeUrl : ''
  const expiresIn = Number(data?.expiresIn)
  if (!TOKEN_RE.test(requestId) || !Number.isFinite(expiresIn) || expiresIn < 1 || expiresIn > 600) {
    throw new LoomyApiError('Loomy 登录请求响应无效（requestId / expiresIn）', { status: response.status, payload })
  }
  let parsedUrl
  try {
    parsedUrl = new URL(authorizeUrl)
  } catch {
    throw new LoomyApiError('Loomy 登录请求响应里的 authorizeUrl 无效', { status: response.status, payload })
  }
  const expected = new URL(base)
  if (parsedUrl.origin !== expected.origin || parsedUrl.pathname !== `${expected.pathname.replace(/\/+$/, '')}/auth/desktop/authorize`) {
    throw new LoomyApiError('Loomy 登录请求响应里的 authorizeUrl 域名/路径不符', { status: response.status, payload })
  }
  // 桌面端 SD() 要求 authorizeUrl 无用户名/密码、query 只有 request_id 且等于本次请求。
  if (parsedUrl.username || parsedUrl.password || parsedUrl.searchParams.size !== 1 || parsedUrl.searchParams.get('request_id') !== requestId) {
    throw new LoomyApiError('Loomy 登录请求响应里的 authorizeUrl 参数不符', { status: response.status, payload })
  }
  // 桌面端用登录同一个 requestId 作为证据种子（deviceEvidence.requestId 必须等于登录 requestId）。
  const deviceEvidenceRequestId = isPlainObject(data?.deviceEvidence)
    && Number(data.deviceEvidence.version) === 1
    && typeof data.deviceEvidence.requestId === 'string'
    && TOKEN_RE.test(data.deviceEvidence.requestId)
    && data.deviceEvidence.requestId === requestId
    ? data.deviceEvidence.requestId
    : ''
  return {
    requestId,
    authorizeUrl: parsedUrl.href,
    expiresIn,
    ...pkce,
    deviceIdUsed: Boolean(accepted?.deviceId),
    attributionUsed: Boolean(accepted?.channel),
    deviceEvidenceRequestId,
  }
}

/** 解析用户粘贴的登录令牌（loomy-desktop://auth/callback?... 或其中片段）。 */
export function parseDesktopCallback(text, { expectedState, expectedRequestId } = {}) {
  const raw = String(text ?? '').trim()
  const match = CALLBACK_RE.exec(raw)
  if (!match) throw new Error('没有找到有效的 Loomy 登录令牌（应为 loomy-desktop://auth/callback?code=...&request_id=...&state=...）')
  let url
  try {
    url = new URL(match[0])
  } catch {
    throw new Error('Loomy 登录令牌解析失败')
  }
  if (url.protocol !== 'loomy-desktop:' || url.hostname !== 'auth' || url.pathname !== '/callback') {
    throw new Error('Loomy 登录令牌格式无效')
  }
  const keys = [...url.searchParams.keys()].sort()
  if (keys.join(',') !== 'code,request_id,state') {
    throw new Error('Loomy 登录令牌参数不完整（需要 code、request_id、state）')
  }
  const code = url.searchParams.get('code') ?? ''
  const state = url.searchParams.get('state') ?? ''
  const requestId = url.searchParams.get('request_id') ?? ''
  if (![code, state, requestId].every((v) => TOKEN_RE.test(v))) throw new Error('Loomy 登录令牌字段无效')
  if (expectedState !== undefined && state !== expectedState) throw new Error('登录令牌与当前登录请求不匹配（state）')
  if (expectedRequestId !== undefined && requestId !== expectedRequestId) throw new Error('登录令牌与当前登录请求不匹配（request_id）')
  return { code, state, requestId }
}

/** POST /api/auth/desktop/token → {data, cookie}；Set-Cookie 里的 loomy_web_session 是工作区会话。 */
export async function exchangeDesktopLogin({ workspaceBase = WORKSPACE_BASE, requestId, code, verifier, fetchImpl = fetch, clientHeader = CLIENT_HEADER, signal } = {}) {
  const base = String(workspaceBase).replace(/\/+$/, '')
  const response = await fetchImpl(`${base}/api/auth/desktop/token`, {
    method: 'POST',
    headers: chromiumHeaders({
      Accept: 'application/json',
      'Content-Type': 'application/json',
      ...(clientHeader ? { 'X-Loomy-Client': clientHeader } : {}),
    }),
    body: JSON.stringify({ requestId, code, codeVerifier: verifier, clientId: CLIENT_ID, redirectUri: REDIRECT_URI }),
    credentials: 'omit',
    redirect: 'error',
    ...(signal ? { signal } : {}),
  })
  const text = await response.text().catch(() => '')
  let payload
  try {
    payload = JSON.parse(text)
  } catch {
    throw new LoomyApiError(`Loomy 登录换取会话返回非 JSON（HTTP ${response.status}）`, { status: response.status })
  }
  const data = parseWorkspaceEnvelope(payload, response.status).data
  const cookie = sessionCookieFromHeaders(response.headers)
  const completionToken = typeof data?.completionToken === 'string' && CHALLENGE_RE.test(data.completionToken) ? data.completionToken : ''
  return { data, cookie, completionToken }
}

/**
 * POST /api/auth/desktop/complete（登录握手最后一步；桌面端 3 次 / 500ms / 5s 超时，失败忽略）。
 * 仅当 token 响应带 43 位 completionToken 时调用。
 */
export async function completeDesktopLogin({
  workspaceBase = WORKSPACE_BASE,
  requestId,
  codeVerifier,
  completionToken,
  fetchImpl = fetch,
  clientHeader = CLIENT_HEADER,
  signal,
  attempts = 3,
} = {}) {
  if (!TOKEN_RE.test(String(requestId || '')) || !TOKEN_RE.test(String(codeVerifier || '')) || !CHALLENGE_RE.test(String(completionToken || ''))) {
    return { ok: false, skipped: true, reason: 'invalid-params' }
  }
  const base = String(workspaceBase).replace(/\/+$/, '')
  let lastError = ''
  let lastStatus = 0
  for (let attempt = 0; attempt < Math.max(1, attempts); attempt += 1) {
    if (signal?.aborted) return { ok: false, skipped: true, reason: 'aborted' }
    try {
      const signals = [AbortSignal.timeout(5_000)]
      if (signal) signals.push(signal)
      const response = await fetchImpl(`${base}/api/auth/desktop/complete`, {
        method: 'POST',
        headers: chromiumHeaders({
          Accept: 'application/json',
          'Content-Type': 'application/json',
          ...(clientHeader ? { 'X-Loomy-Client': clientHeader } : {}),
        }),
        body: JSON.stringify({ requestId, codeVerifier, completionToken }),
        credentials: 'omit',
        redirect: 'error',
        signal: signals.length === 1 ? signals[0] : AbortSignal.any(signals),
      })
      lastStatus = response.status
      const text = await response.text().catch(() => '')
      let payload
      try { payload = JSON.parse(text) } catch { payload = null }
      if (response.ok) {
        try { parseWorkspaceEnvelope(payload, response.status); return { ok: true, status: response.status } } catch (error) { lastError = error?.message || '信封无效' }
      } else {
        lastError = (isPlainObject(payload) && (payload.error || payload.message)) || `HTTP ${response.status}`
      }
    } catch (error) {
      lastError = error?.message || String(error)
    }
    if (attempt < attempts - 1) await sleep(500)
  }
  return { ok: false, status: lastStatus, error: clipText(lastError, 200) }
}

/** 设备 ID：桌面端取 deviceId ?? loomyId ?? loomy_id 并校验格式。 */
export function pickDeviceId(data) {
  for (const key of ['deviceId', 'loomyId', 'loomy_id']) {
    const value = data?.[key]
    if (typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9._~-]{0,63}$/.test(value)) return value
  }
  return undefined
}

/** 从 Cookie 建立完整账号态：/auth/me + /auth/model-session。 */
export async function buildAuthFromCookie({ cookie, workspaceBase = WORKSPACE_BASE, fetchImpl = fetch, clientHeader = CLIENT_HEADER, signal, fallback = {} } = {}) {
  const normalized = normalizeCookie(cookie)
  if (!normalized) throw new LoomyApiError('Loomy 登录态缺少 loomy_web_session Cookie', { status: 401, code: 'UNAUTHENTICATED' })
  const client = new WorkspaceClient({ baseUrl: workspaceBase, cookie: normalized, fetchImpl, clientHeader })
  let me
  try {
    me = await client.me(signal ? { signal } : {})
  } catch (error) {
    if (error instanceof LoomyApiError && (error.status === 401 || error.code === 'UNAUTHENTICATED')) {
      throw new LoomyApiError('Loomy 登录态无效或已过期，请重新登录', { status: 401, code: 'UNAUTHENTICATED', payload: error.payload })
    }
    throw error
  }
  const userId = typeof me?.userId === 'string' ? me.userId : ''
  if (!userId) throw new LoomyApiError('Loomy /auth/me 未返回有效用户信息', { status: 502 })
  const phone = typeof me?.phone === 'string' ? me.phone : (typeof fallback.phone === 'string' ? fallback.phone : '')
  const nickname = typeof me?.nickname === 'string' ? me.nickname : ''
  let session = null
  let sessionError
  try {
    session = await client.modelSession(signal ? { signal } : {})
  } catch (error) {
    sessionError = error
    if (!(error instanceof LoomyApiError) || (error.status !== 401 && error.code !== 'UNAUTHENTICATED')) throw error
    // Cookie 半有效但模型会话拿不到：仍然保存 Cookie，loader 时可重试
  }
  const now = Date.now()
  const deviceId = pickDeviceId(session)
  return {
    cookie: normalized,
    userId,
    phone,
    nickname,
    accountId: phone || userId,
    access: typeof session?.session === 'string' ? session.session : '',
    refresh: normalized,
    expires: Number.isFinite(Number(session?.expiresAt)) ? Number(session.expiresAt) : (session ? now + 6 * 3600_000 : 0),
    modelBaseUrl: typeof session?.baseUrl === 'string' ? session.baseUrl.replace(/\/+$/, '') : undefined,
    deviceId,
    deviceIdFromServer: Boolean(deviceId),
    workspaceBase,
    sessionError: sessionError ? String(sessionError.message || sessionError) : undefined,
    loggedInAt: now,
  }
}

export { CHALLENGE_RE, TOKEN_RE }
