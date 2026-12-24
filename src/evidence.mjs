import { createHash, randomBytes } from 'node:crypto'
import { WORKSPACE_BASE } from './constants.mjs'
import { chromiumHeaders } from './desktop-headers.mjs'
import { openHeadlessEvidenceWindow } from './evidence-window.mjs'
import { openInDefaultBrowser } from './local-server.mjs'
import { getSpoofEvidenceHeaders, isSpoofEnabled, injectSpoofDeviceToken, prepareEvidenceProfileDir, spoofIdentityTag, spoofUserAgent } from './spoof.mjs'

export const CONSENT_VERSION = 'tencent-h5-20261125-v2'
export const SDK_VERSIONS = [
  '2.10.0-201000-700609B5173DE3D4-20261125143138',
  '2.5.2-200502-CD3FB30D7BE45EF4-20251215174550',
]
export const CONSENT_REQUIRED = 'DEVICE_EVIDENCE_CONSENT_REQUIRED'

export const Pn = 60_000
export const IDLE_REFRESH_MS = 30 * Pn
export const LEAD_BASE_MS = 3 * Pn
export const LEAD_JITTER_MS = 3 * Pn
export const BACKOFF_MS = [15_000, 30_000, 60_000, 120_000, 300_000, 600_000]
export const CONSENT_COOLDOWN_MS = 30 * Pn
export const CONSENT_FOCUS_SHORTCUT_MS = Pn
export const GRANT_WAIT_MS = 12_000
export const MAX_TTL_MS = 1680 * 1000
export const MAX_POLL_ERRORS = 3
export const WINDOW_TIMEOUT_MS = 30_000
export const SILENT_TIMEOUT_MS = 60_000
export const FOREGROUND_TIMEOUT_MS = 300_000
export const LOGIN_TIMEOUT_MS = 120_000
export const POLL_MS = 2_000
export const SETTLE_MS = 5_000
export const TERMINAL_BAD_STATES = ['skipped', 'failed', 'cancelled', 'expired', 'completed']
export const RUNNING_STATES = ['waiting', 'collecting', 'ready']

const TOKEN43 = /^[\w-]{43}$/
const DEVICE_TOKEN_RE = /^[\x21-\x7E]{1,16384}$/
const REASON_CODE_RE = /^[A-Z][A-Z0-9_]{0,79}$/

const sha256Base64url = (s) => createHash('sha256').update(s).digest('base64url')
const sha256Hex = (s) => createHash('sha256').update(s).digest('hex')
const token43 = () => randomBytes(32).toString('base64url')
const sleep = (ms, signal) => new Promise((resolve, reject) => {
  if (signal?.aborted) { reject(signal.reason ?? new DOMException('Aborted', 'AbortError')); return }
  const timer = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve() }, Math.max(0, ms))
  const onAbort = () => { clearTimeout(timer); reject(signal.reason ?? new DOMException('Aborted', 'AbortError')) }
  signal?.addEventListener('abort', onAbort, { once: true })
})

export class EvidenceHttpError extends Error {
  constructor(message, { status = 0, code = '', retryAfterMs = 0, payload, windowAborted = false } = {}) {
    super(message)
    this.name = 'EvidenceHttpError'
    this.status = status
    this.code = code
    this.retryAfterMs = retryAfterMs
    this.payload = payload
    this.windowAborted = windowAborted
  }
}

export function validateEvidenceUrl(openUrl, baseUrl, requestId) {
  let url
  try { url = new URL(String(openUrl)) } catch { throw new Error('设备证据打开地址无效') }
  let base
  try { base = new URL(baseUrl) } catch { throw new Error('设备证据服务地址无效') }
  const expectedPath = `${base.pathname.replace(/\/+$/, '')}/auth/desktop/device-evidence`
  const hash = new URLSearchParams(url.hash.replace(/^#/, ''))
  if (
    url.origin !== base.origin ||
    url.pathname !== expectedPath ||
    url.username || url.password ||
    url.searchParams.size !== 1 ||
    url.searchParams.get('request_id') !== requestId ||
    !TOKEN43.test(String(requestId || '')) ||
    hash.size !== 1 ||
    !TOKEN43.test(hash.get('launch_ticket') || '')
  ) throw new Error('设备证据打开地址无效')
  return url.href
}

export class EvidenceManager {
  constructor({
    fetchImpl = fetch,
    launchSilent,
    openInteractive,
    baseUrl = WORKSPACE_BASE,
    env = process.env,
    browserOptions = {},
    now = Date.now,
    monotonic = () => performance.now(),
    random = Math.random,
    pollMs = POLL_MS,
    settleMs = SETTLE_MS,
    windowTimeoutMs = WINDOW_TIMEOUT_MS,
    silentTimeoutMs = SILENT_TIMEOUT_MS,
    foregroundTimeoutMs = FOREGROUND_TIMEOUT_MS,
    loginTimeoutMs = LOGIN_TIMEOUT_MS,
    grantWaitMs = GRANT_WAIT_MS,
    onRenewal = () => {},
    onChange = () => {},
    log = () => {},
  } = {}) {
    const manualEvidence = String(env?.LOOMY_DESKTOP_EVIDENCE_MANUAL ?? '0') === '1'
    const silentOff = String(env?.LOOMY_DESKTOP_EVIDENCE_SILENT ?? '1') === '0'
    if (launchSilent === undefined) {
      launchSilent = silentOff || manualEvidence
        ? null
        : async (url, opts = {}) => openHeadlessEvidenceWindow({
          url,
          timeoutMs: opts.timeoutMs ?? windowTimeoutMs,
          signal: opts.signal,
          onError: opts.onError,
          env,
          ...(opts.profileDir ? { profileDir: opts.profileDir } : {}),
          ...(opts.userAgent ? { userAgent: opts.userAgent } : {}),
          ...(opts.keepProfile ? { keepProfile: true } : {}),
          ...browserOptions,
        })
    }
    if (openInteractive === undefined) {
      openInteractive = async (url) => {
        log(`[loomy-desktop] 设备证据页：${url}`)
        if (!manualEvidence) { try { openInDefaultBrowser(url) } catch { } }
      }
    }
    let parsed
    try { parsed = new URL(baseUrl) } catch { throw new Error('设备证据服务地址无效') }
    const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname)
    if (parsed.username || parsed.password || parsed.search || parsed.hash || !(parsed.protocol === 'https:' || parsed.protocol === 'http:' && loopback)) {
      throw new Error('设备证据服务地址无效')
    }
    Object.assign(this, {
      fetchImpl, launchSilent, openInteractive, baseUrl: parsed.href.replace(/\/$/, ''), env,
      autoEvidence: String(env?.LOOMY_DESKTOP_AUTO_EVIDENCE ?? '1') !== '0',
      now, monotonic, random, pollMs, settleMs, windowTimeoutMs, silentTimeoutMs, foregroundTimeoutMs, loginTimeoutMs,
      grantWaitMs, onRenewal, onChange, log,
    })
    this.generation = 0
    this.cache = null
    this.pending = null
    this.state = 'empty'
    this.status = { state: 'empty' }
    this.ages = new Map()
    this.block = null
    this.backoff = null
    this.lastExecution = -Infinity
    this.lastActivity = -Infinity
    this.waiters = new Set()
    this.closed = false
    this.lastRenewal = null
    this.confirmInstalled = false
  }

  context(auth) {
    return { userId: auth?.userId || '', generation: auth?.generation ?? 0, busy: Boolean(auth?.busy) }
  }

  baseFor(auth) {
    const raw = typeof auth?.workspaceBase === 'string' && auth.workspaceBase ? auth.workspaceBase : this.baseUrl
    return String(raw).replace(/\/+$/, '')
  }

  identity(auth) {
    const c = this.context(auth)
    if (!c.userId || c.busy) throw new Error('请先登录再更新设备资料')
    const spoofTag = spoofIdentityTag(auth)
    return `${this.baseFor(auth)}:${c.userId}:${c.generation}:${CONSENT_VERSION}:${SDK_VERSIONS[0]}${spoofTag ? `:${spoofTag}` : ''}`
  }

  currentBlock(auth) {
    const t = this.block
    const r = this.context(auth)
    if (!t || !r.userId || t.userId !== r.userId) return null
    return t.reason === 'withdrawn' || t.generation === r.generation ? t : null
  }

  blocked(auth) {
    const t = this.currentBlock(auth)
    return t && (t.reason === 'withdrawn' || this.monotonic() < t.retryAt) ? t.reason : null
  }

  view(auth) {
    const t = this.currentBlock(auth)
    return { state: t && !['collecting', 'ready'].includes(this.state) ? t.reason : this.state }
  }

  publish(state, auth = this.pending?.auth) {
    this.state = state
    this.status = this.view(auth)
    try { this.onChange(this.status) } catch { }
    for (const waiter of [...this.waiters]) waiter()
    return this.status
  }

  snapshot(auth) {
    this.headers(auth)
    this.status = this.view(auth)
    return this.status
  }

  headers(auth) {
    const t = this.cache
    if (!t) return getSpoofEvidenceHeaders(auth)
    let ident = ''
    try { ident = this.identity(auth) } catch { ident = '' }
    const n = this.monotonic()
    const i = this.now()
    const s = n - t.receivedMono
    if (ident !== t.identity || n >= t.deadline || s < 0 || Math.abs(i - t.receivedWall - s) > 5_000) {
      this.cache = null
      this.publish('expired', auth)
      return getSpoofEvidenceHeaders(auth)
    }
    return { 'X-Loomy-Device-Token': t.token, 'X-Loomy-Risk-Authorized': 'true' }
  }

  invalidate({ refresh = false } = {}) {
    this.generation += 1
    this.cache = null
    const retryAfterUntil = this.backoff?.retryAfterUntil
    const n = this.monotonic()
    this.backoff = retryAfterUntil > n ? { userId: this.backoff.userId, failures: 0, until: retryAfterUntil, retryAfterUntil } : null
    if (refresh && this.block?.reason === 'consent_required') this.block.retryAt = -Infinity
    const pending = this.pending
    this.pending = null
    pending?.controller?.abort()
    this.publish('empty', pending?.auth)
    if (pending?.requestId) {
      this.post(pending.auth, 'cancel', { requestId: pending.requestId, codeVerifier: pending.verifier }, new AbortController().signal).catch(() => {})
    }
  }

  cancel(auth) {
    this.invalidate()
    return this.status
  }

  withdraw(auth) {
    this.invalidate()
    const c = this.context(auth)
    if (c.userId && !c.busy) {
      this.block = { reason: 'withdrawn', userId: c.userId }
      this.post(auth, 'withdraw', {}, new AbortController().signal).catch(() => {})
    }
    return this.publish('withdrawn', auth)
  }

  noteExecution() {
    this.lastExecution = this.monotonic()
  }

  noteActivity(auth, { focus = false } = {}) {
    this.lastActivity = this.monotonic()
    const block = this.block
    if (focus && block?.reason === 'consent_required') {
      block.retryAt = Math.min(block.retryAt, block.at + CONSENT_FOCUS_SHORTCUT_MS)
    }
  }

  headersFor(auth) {
    return this.headers(auth)
  }

  kick(auth) {
    if (!this.autoEvidence || this.closed || !this.launchSilent) return
    try {
      const current = this.headers(auth)
      this.identity(auth)
      const userId = this.context(auth).userId
      if (this.blocked(auth)) return
      if (this.backoff && this.backoff.userId === userId && this.monotonic() < this.backoff.until) return
      if (this.pending) return
      this.noteExecution()
      if (current['X-Loomy-Device-Token'] && this.cache && this.monotonic() < this.cache.renewAt) return
      this.refresh(auth)
    } catch { }
  }

  async ensureInteractive(auth, { timeoutMs = this.foregroundTimeoutMs } = {}) {
    try {
      const job = this.start(auth)
      await Promise.race([job, sleep(Math.min(timeoutMs, this.foregroundTimeoutMs))])
    } catch { }
    return this.headers(auth)
  }

  async ensure(auth, { signal, timeoutMs = 150_000 } = {}) {
    let h = {}
    try { h = await this.headersForGrant(auth, { timeoutMs: Math.min(12_000, Math.max(0, timeoutMs)) }) } catch { h = {} }
    if (h && h['X-Loomy-Device-Token']) return h
    if (signal?.aborted) return this.headersFor(auth)
    try {
      const job = this.start(auth)
      await Promise.race([job, sleep(Math.min(timeoutMs, this.foregroundTimeoutMs), signal)])
    } catch { }
    return this.headersFor(auth)
  }

  async headersForGrant(auth, { timeoutMs = this.grantWaitMs } = {}) {
    try {
      const r = this.headers(auth)
      this.noteExecution()
      if (r['X-Loomy-Device-Token'] || this.closed || !this.launchSilent || this.blocked(auth)) return r
      this.identity(auth)
      const userId = this.context(auth).userId
      if (this.backoff && this.backoff.userId === userId && this.monotonic() < this.backoff.until) return r
      const job = this.pending?.job ?? this.refresh(auth)
      await this.untilMaterial(job, timeoutMs)
      return this.headers(auth)
    } catch {
      return {}
    }
  }

  untilMaterial(job, timeoutMs) {
    return new Promise((resolve) => {
      let timer = null
      let done = false
      const finish = () => {
        if (done) return
        done = true
        this.waiters.delete(check)
        if (timer) clearTimeout(timer)
        resolve()
      }
      const check = () => { if (this.cache) finish() }
      this.waiters.add(check)
      timer = setTimeout(finish, timeoutMs)
      timer?.unref?.()
      Promise.resolve(job).then(finish, finish)
    })
  }

  refresh(auth) {
    if (this.closed || !this.launchSilent || this.pending) return Promise.resolve(this.status)
    let ident
    try { ident = this.identity(auth) } catch { return Promise.resolve(this.status) }
    if (this.blocked(auth)) return Promise.resolve(this.status)
    const p = { mode: 'silent', identity: ident, generation: this.generation, auth, controller: new AbortController(), verifier: token43(), requestId: null }
    this.pending = p
    p.job = this.acquire(auth, p)
    return p.job
  }

  start(auth) {
    let ident
    try { ident = this.identity(auth) } catch (error) { return Promise.reject(error) }
    if (this.pending?.identity === ident && this.pending.mode !== 'silent') return this.pending.job
    this.invalidate()
    const p = { mode: 'foreground', identity: ident, generation: this.generation, auth, controller: new AbortController(), verifier: token43(), requestId: null }
    this.pending = p
    p.job = this.acquire(auth, p)
    return p.job
  }

  acceptLogin(auth, { requestId, codeVerifier } = {}) {
    if (!TOKEN43.test(String(requestId || '')) || !TOKEN43.test(String(codeVerifier || ''))) return
    let ident
    try { ident = this.identity(auth) } catch { return }
    this.invalidate()
    const p = { mode: 'login', identity: ident, generation: this.generation, auth, controller: new AbortController(), verifier: codeVerifier, requestId }
    this.pending = p
    p.job = this.acquire(auth, p)
    p.job.catch(() => {})
  }

  assert(p) {
    if (this.pending !== p || p.generation !== this.generation || this.identity(p.auth) !== p.identity) throw new Error('设备资料事项已替换')
    p.controller.signal.throwIfAborted()
  }

  async acquire(auth, p) {
    const silent = p.mode === 'silent'
    const needsRequests = p.mode !== 'login'
    const timeout = silent ? this.silentTimeoutMs : p.mode === 'login' ? this.loginTimeoutMs : this.foregroundTimeoutMs
    const windowAbort = new AbortController()
    const timeoutSignal = AbortSignal.timeout(timeout)
    const signal = AbortSignal.any([p.controller.signal, windowAbort.signal, timeoutSignal])
    let windowHandle = null
    p.started = this.monotonic()
    if (!silent) this.publish('collecting', auth)
    try {
      if (needsRequests) {
        const created = await this.post(auth, 'requests', {
          clientId: 'loomy-desktop',
          version: 1,
          codeChallengeMethod: 'S256',
          codeChallenge: sha256Base64url(p.verifier),
          ...(silent ? { silent: true } : {}),
        }, signal)
        this.assert(p)
        p.requestId = created?.requestId
        const openUrl = validateEvidenceUrl(created?.openUrl, this.baseFor(auth), p.requestId)
        if (silent) {
          const spoofDir = prepareEvidenceProfileDir(auth)
          const spoofUA = spoofUserAgent(auth)
          windowHandle = await this.launchSilent(openUrl, {
            signal,
            timeoutMs: this.windowTimeoutMs,
            ...(spoofDir ? { profileDir: spoofDir, keepProfile: true } : {}),
            ...(spoofUA ? { userAgent: spoofUA } : {}),
            onError: (code) => {
              p.windowCode = code
              windowAbort.abort(new EvidenceHttpError('设备资料采集窗口已关闭', { windowAborted: true }))
            },
          })
        } else {
          await this.openInteractive(openUrl)
        }
      }
      let failures = 0
      while (!signal.aborted) {
        this.assert(p)
        const u = this.monotonic()
        let result
        try {
          result = await this.post(auth, 'result', { requestId: p.requestId, codeVerifier: p.verifier }, signal)
          failures = 0
        } catch (error) {
          this.assert(p)
          if (++failures > MAX_POLL_ERRORS) throw error
          await sleep(Math.max(this.pollMs * failures, error?.retryAfterMs || 0), signal)
          continue
        }
        this.assert(p)
        if (result?.state === 'delivered') {
          const d = result
          if (typeof d.deviceToken !== 'string' || !DEVICE_TOKEN_RE.test(d.deviceToken) ||
            !TOKEN43.test(d.completionToken || '') || d.consentVersion !== CONSENT_VERSION ||
            !SDK_VERSIONS.includes(d.sdkVersion) || !Number.isSafeInteger(d.remainingMs) ||
            d.remainingMs <= 0 || d.remainingMs > MAX_TTL_MS) {
            throw new Error('设备资料结果无效或已被领取')
          }
          const h = this.monotonic()
          const remaining = d.remainingMs - Math.max(0, h - u) - 1_000
          if (remaining <= 0) throw new Error('设备资料已到期')
          const hash = sha256Hex(d.deviceToken)
          const deadline = Math.min(h + remaining, this.ages.get(hash)?.deadline ?? Infinity)
          if (deadline <= h) throw new Error('旧设备资料不能续期')
          for (const [k, v] of this.ages) if (this.now() - v.seenAt > 3_600_000) this.ages.delete(k)
          this.ages.set(hash, { deadline, seenAt: this.now() })
          const lead = Math.min(LEAD_BASE_MS + this.random() * LEAD_JITTER_MS, (deadline - h) / 2)
          this.cache = { token: d.deviceToken, identity: p.identity, deadline, lead, receivedMono: h, receivedWall: this.now(), renewAt: deadline - lead }
          if (isSpoofEnabled() && auth?.userId) {
            try {
              injectSpoofDeviceToken(auth.userId, {
                deviceToken: d.deviceToken,
                remainingMs: Math.max(1000, Math.floor(deadline - h)),
                consentVersion: d.consentVersion,
                sdkVersion: d.sdkVersion,
              })
            } catch { }
          }
          this.block = null
          this.backoff = null
          this.publish('ready', auth)
          if (silent) this.report(p, 'delivered')
          try { windowHandle?.close?.() } catch { }
          windowHandle = null
          await this.post(auth, 'complete', { requestId: p.requestId, codeVerifier: p.verifier, completionToken: d.completionToken }, signal).catch(() => {})
          return this.status
        }
        if (TERMINAL_BAD_STATES.includes(result?.state)) {
          if (silent) throw new Error('设备资料后台更新未完成')
          return this.publish(result.state === 'completed' ? 'failed' : result.state, auth)
        }
        if (!RUNNING_STATES.includes(result?.state)) throw new Error('设备资料状态无效')
        await sleep(this.pollMs, signal)
      }
      throw new Error('设备资料操作超时')
    } catch (error) {
      if (silent) {
        return this.silentFailed(auth, p, error, {
          window: windowAbort.signal.aborted,
          timeout: timeoutSignal.aborted,
        })
      }
      if (this.pending === p) this.publish('failed', auth)
      return this.status
    } finally {
      try { windowHandle?.close?.() } catch { }
      if (this.pending === p) this.pending = null
    }
  }

  silentFailed(auth, p, error, { window = false, timeout = false } = {}) {
    if (this.pending !== p || p.generation !== this.generation) {
      this.report(p, 'superseded')
      return this.status
    }
    let ident = ''
    try { ident = this.identity(auth) } catch { }
    if (ident !== p.identity) return this.report(p, 'superseded'), this.status
    this.headers(auth)
    const c = this.monotonic()
    const ctx = this.context(auth)
    if (error?.status === 403 && error?.code === CONSENT_REQUIRED) {
      this.block = { reason: 'consent_required', userId: ctx.userId, generation: ctx.generation, at: c, retryAt: c + CONSENT_COOLDOWN_MS }
      this.report(p, 'consent_required', { delayMs: CONSENT_COOLDOWN_MS })
      this.publish(this.state, auth)
    }
    const failures = (this.backoff?.userId === ctx.userId ? this.backoff.failures : 0) + 1
    const retryAfterUntil = error?.retryAfterMs > 0 ? c + error.retryAfterMs : -Infinity
    const until = Math.max(c + BACKOFF_MS[Math.min(failures, BACKOFF_MS.length) - 1], retryAfterUntil)
    this.backoff = { userId: ctx.userId, failures, until, retryAfterUntil }
    const outcome = timeout || p.windowCode === 'DEVICE_EVIDENCE_WINDOW_TIMEOUT'
      ? 'timeout'
      : window ? 'window_failed' : error?.status === 429 ? 'rate_limited' : 'failed'
    const reason = [p.windowCode, error?.code].find((v) => typeof v === 'string' && REASON_CODE_RE.test(v)) ||
      (Number.isInteger(error?.status) ? `HTTP_${error.status}` : undefined)
    this.report(p, outcome, { delayMs: until - c, count: failures, ...(reason ? { reason } : {}) })
    return this.publish(this.cache ? 'ready' : 'failed', auth)
  }

  report(p, outcome, extra = {}) {
    const payload = { outcome, durationMs: Math.max(0, Math.round(this.monotonic() - p.started)), ...extra }
    this.lastRenewal = payload
    try { this.onRenewal(payload) } catch { }
    return payload
  }

  async post(auth, op, body, signal) {
    const base = this.baseFor(auth)
    const headers = chromiumHeaders({
      Accept: 'application/json',
      'Content-Type': 'application/json',
      Origin: new URL(base).origin,
      ...(auth?.cookie ? { Cookie: auth.cookie } : {}),
    }, { spoofKey: auth?.userId || auth?.accountId || '' })
    let response
    try {
      response = await this.fetchImpl(`${base}/api/workspace/device-evidence/${op}`, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        credentials: 'omit',
        redirect: 'error',
        cache: 'no-store',
        signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
      })
    } catch (error) {
      if (error?.name === 'AbortError' || error?.name === 'TimeoutError') throw error
      throw new EvidenceHttpError(`设备资料请求失败：${error?.message ?? error}`, {})
    }
    if (response.status === 429) {
      try { await response.body?.cancel() } catch { }
      const raw = response.headers.get('retry-after') || ''
      const seconds = /^\d+$/.test(raw) ? Number(raw) * 1000 : Date.parse(raw) - this.now()
      const retryAfterMs = Math.max(2_000, Number.isFinite(seconds) ? seconds : 60_000)
      throw new EvidenceHttpError('设备资料请求被限流（HTTP 429）', { status: 429, retryAfterMs })
    }
    let payload
    try {
      const text = await response.text()
      payload = text ? JSON.parse(text) : null
    } catch {
      throw new EvidenceHttpError(`设备资料响应不是 JSON（HTTP ${response.status}）`, { status: response.status })
    }
    if (!response.ok || payload?.success !== true) {
      const code = typeof payload?.code === 'string' ? payload.code : ''
      const message = (typeof payload?.error === 'string' && payload.error) || (typeof payload?.message === 'string' && payload.message) || `设备资料请求失败（HTTP ${response.status}${code ? ` ${code}` : ''}）`
      throw new EvidenceHttpError(message, { status: response.status, code, payload })
    }
    return payload.data
  }
}

export const EvidenceServiceV2 = EvidenceManager

export const _internal = {
  sha256Base64url,
  sha256Hex,
  TOKEN43,
  DEVICE_TOKEN_RE,
  REASON_CODE_RE,
  sleep,
}
