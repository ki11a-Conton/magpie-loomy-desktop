// 设备证据（风控）管理：走桌面端同款 device-evidence 流程拿 X-Loomy-Device-Token。
// 流程：requests → 浏览器打开 openUrl 采集腾讯图灵盾证据 → 轮询 result → complete。
import {
  DEVICE_EVIDENCE_CONSENT_REQUIRED,
  DEVICE_EVIDENCE_CONSENT_VERSION,
  DEVICE_EVIDENCE_SDK_VERSIONS,
  EVIDENCE_MAX_TTL_MS,
  EVIDENCE_POLL_MS,
  EVIDENCE_RENEW_LEAD_MAX_MS,
  EVIDENCE_RENEW_LEAD_MIN_MS,
  WORKSPACE_BASE,
} from './constants.mjs'
import { launchBrowser } from './browser.mjs'
import { evidenceCacheFile, readJsonFile, writeJsonFile } from './store.mjs'
import { clipText, isPlainObject, randomToken, sha256Base64url, sleep } from './util.mjs'
import { WorkspaceClient, normalizeCookie } from './workspace.mjs'

const TERMINAL_BAD_STATES = new Set(['skipped', 'failed', 'cancelled', 'expired', 'completed'])

function pickLeadMs(random = Math.random) {
  return EVIDENCE_RENEW_LEAD_MIN_MS + Math.floor(random() * (EVIDENCE_RENEW_LEAD_MAX_MS - EVIDENCE_RENEW_LEAD_MIN_MS))
}

function validateEvidenceUrl(openUrl, baseUrl) {
  let url
  try {
    url = new URL(String(openUrl))
  } catch {
    throw new Error('设备证据 openUrl 无效')
  }
  const base = new URL(baseUrl || WORKSPACE_BASE)
  const expectedPath = `${base.pathname.replace(/\/+$/, '')}/auth/desktop/device-evidence`
  if (url.protocol !== 'https:' || url.origin !== base.origin || url.pathname !== expectedPath) {
    throw new Error(`设备证据 openUrl 不是官方地址：${clipText(url.href, 160)}`)
  }
  return url.href
}

export class EvidenceManager {
  constructor({
    fetchImpl = fetch,
    launch = launchBrowser,
    log = () => {},
    now = Date.now,
    random = Math.random,
    env = process.env,
    injectCookie = true,
    leaseMs = 45_000,
    pollMs = EVIDENCE_POLL_MS,
  } = {}) {
    this.fetch = fetchImpl
    this.launch = launch
    this.log = log
    this.now = now
    this.random = random
    this.env = env
    this.injectCookie = injectCookie
    this.leaseMs = leaseMs
    this.pollMs = pollMs
    this.states = new Map() // userId → { token, deadline, renewAt, inFlight, lastAttemptAt, lastError }
    this.clientFor = (auth) => new WorkspaceClient({
      baseUrl: auth?.workspaceBase || WORKSPACE_BASE,
      cookie: auth?.cookie || auth?.refresh || '',
      fetchImpl: this.fetch,
    })
  }

  key(auth) {
    return String(auth?.userId || auth?.accountId || 'default')
  }

  state(auth) {
    const key = this.key(auth)
    let state = this.states.get(key)
    if (!state) {
      state = { token: '', deadline: 0, renewAt: 0, inFlight: null, lastAttemptAt: 0, lastError: '', inflightPromise: null }
      this.states.set(key, state)
      this.loadPersisted(auth, state)
    }
    return state
  }

  loadPersisted(auth, state) {
    if (auth?.cookie === undefined && auth?.refresh === undefined) return
    const file = evidenceCacheFile()
    const data = readJsonFile(file)
    if (!isPlainObject(data)) return
    const userId = String(auth?.userId || auth?.accountId || '')
    if (!userId || data.userId !== userId) return
    const deadline = Number(data.deadline)
    if (!Number.isFinite(deadline) || deadline <= this.now() + 5000) return
    if (typeof data.token !== 'string' || data.token.length === 0) return
    state.token = data.token
    state.deadline = deadline
    state.renewAt = deadline - pickLeadMs(this.random)
  }

  persist(auth, state) {
    try {
      writeJsonFile(evidenceCacheFile(), {
        userId: String(auth?.userId || auth?.accountId || ''),
        token: state.token,
        deadline: state.deadline,
        consentVersion: DEVICE_EVIDENCE_CONSENT_VERSION,
        savedAt: new Date().toISOString(),
      })
    } catch { /* 缓存写失败不影响流程 */ }
  }

  /** 当前有效证据头；过期返回 {}。 */
  headersFor(auth) {
    const state = this.state(auth)
    if (!state.token) return {}
    if (this.now() >= state.deadline - 2000) {
      state.token = ''
      state.deadline = 0
      return {}
    }
    return {
      'X-Loomy-Device-Token': state.token,
      'X-Loomy-Risk-Authorized': 'true',
    }
  }

  invalidate(auth) {
    const state = this.state(auth)
    state.token = ''
    state.deadline = 0
    state.renewAt = 0
  }

  /** 后台发起一次采集（节流 10 分钟，允许进行中的任务复用）。 */
  kick(auth) {
    if (String(this.env.LOOMY_DESKTOP_AUTO_EVIDENCE ?? '1') === '0') return
    const state = this.state(auth)
    if (state.token && this.now() < state.renewAt) return
    if (state.inflightPromise) return
    if (this.now() - state.lastAttemptAt < 10 * 60 * 1000) return
    state.lastAttemptAt = this.now()
    state.inflightPromise = this.ensure(auth, { timeoutMs: 180_000 }).catch((error) => {
      state.lastError = clipText(error?.message ?? error, 200)
      this.log(`[loomy-desktop] 设备证据后台采集失败：${state.lastError}`)
      return {}
    }).finally(() => {
      state.inflightPromise = null
    })
  }

  /**
   * 确保拿到有效设备证据头。需要时会启动浏览器打开证据页。
   * @returns {Promise<Record<string,string>>} 成功返回两个头，失败返回 {}（不抛）。
   */
  async ensure(auth, { signal, timeoutMs = 150_000, silent = false } = {}) {
    const state = this.state(auth)
    const current = this.headersFor(auth)
    if (current['X-Loomy-Device-Token']) return current
    if (state.inflight) return state.inflight
    const cookie = normalizeCookie(auth?.cookie || auth?.refresh || '')
    if (!cookie) return {}
    state.inflight = this.acquire(auth, { cookie, signal, timeoutMs, silent }).finally(() => {
      state.inflight = null
    })
    return state.inflight
  }

  async acquire(auth, { cookie, signal, timeoutMs, silent }) {
    const state = this.state(auth)
    const client = this.clientFor(auth)
    const verifier = randomToken(32)
    const codeChallenge = sha256Base64url(verifier)
    const deadlineAt = this.now() + timeoutMs
    let browser = null
    let requestId = ''
    let requestStartedAt = 0
    try {
      this.log('[loomy-desktop] 请求设备证据（device-evidence/requests）')
      const created = await client.deviceEvidenceRequests({ codeChallenge, silent }, signal ? { signal } : {})
      requestId = typeof created?.requestId === 'string' ? created.requestId : ''
      requestStartedAt = this.now()
      if (!requestId) throw new Error('device-evidence/requests 未返回 requestId')
      const openUrl = validateEvidenceUrl(created?.openUrl, auth?.workspaceBase || WORKSPACE_BASE)

      if (this.env.LOOMY_DESKTOP_EVIDENCE_MANUAL === '1') {
        // 只输出链接，由用户手动在已登录浏览器打开（调试/无浏览器环境）
        this.log(`[loomy-desktop] 请在已登录 Loomy 的浏览器打开设备证据页：${openUrl}`)
      } else {
        this.log('[loomy-desktop] 打开浏览器采集设备证据（如页面要求点击同意，请点一次）')
        browser = await this.launch({ url: 'about:blank', timeoutMs: 30_000, signal })
        if (this.injectCookie) {
          const value = String(cookie).replace(/^.*?loomy_web_session=([^;]*).*$/, '$1')
          if (value) {
            await browser.setCookie({
              name: 'loomy_web_session',
              value,
              url: 'https://loomy.xunfei.cn/',
              path: '/',
              secure: true,
              httpOnly: true,
              sameSite: 'Lax',
            }).catch(() => {})
          }
        }
        await browser.openTab(openUrl)
      }

      let delay = this.pollMs
      let stateName = 'waiting'
      while (this.now() < deadlineAt) {
        if (signal?.aborted) throw new DOMException('Aborted', 'AbortError')
        let result
        try {
          result = await client.deviceEvidenceResult({ requestId, codeVerifier: verifier }, signal ? { signal } : {})
        } catch (error) {
          if (error?.code === DEVICE_EVIDENCE_CONSENT_REQUIRED) {
            state.lastError = '需要重新同意设备证据采集（请完成浏览器里的同意页面）'
            throw new Error(state.lastError)
          }
          if (Number.isFinite(error?.status) && error.status === 429) {
            await sleep(4000, signal)
            continue
          }
          throw error
        }
        stateName = String(result?.state ?? '')
        if (stateName === 'delivered') {
          const deviceToken = typeof result.deviceToken === 'string' ? result.deviceToken : ''
          const completionToken = typeof result.completionToken === 'string' ? result.completionToken : ''
          const remainingMs = Number(result.remainingMs)
          if (!deviceToken || !completionToken) throw new Error('设备证据结果缺少 deviceToken / completionToken')
          if (result.consentVersion !== DEVICE_EVIDENCE_CONSENT_VERSION) throw new Error('设备证据 consentVersion 不匹配')
          if (!DEVICE_EVIDENCE_SDK_VERSIONS.includes(String(result.sdkVersion ?? ''))) throw new Error('设备证据 sdkVersion 不在已知范围')
          if (!Number.isFinite(remainingMs) || remainingMs <= 0 || remainingMs > EVIDENCE_MAX_TTL_MS) throw new Error('设备证据 remainingMs 无效')
          // 用本机时钟估计剩余寿命（略保守）
          const receivedAt = this.now()
          const deadline = receivedAt + remainingMs - Math.max(0, receivedAt - requestStartedAt) - 1000
          if (deadline <= receivedAt) throw new Error('设备证据已到期')
          state.token = deviceToken
          state.deadline = deadline
          state.renewAt = deadline - pickLeadMs(this.random)
          state.lastError = ''
          this.persist(auth, state)
          this.log(`[loomy-desktop] 设备证据已就绪，剩余约 ${Math.round((deadline - receivedAt) / 1000)} 秒`)
          await client.deviceEvidenceComplete({ requestId, codeVerifier: verifier, completionToken }, signal ? { signal } : {}).catch(() => {})
          return { 'X-Loomy-Device-Token': state.token, 'X-Loomy-Risk-Authorized': 'true' }
        }
        if (TERMINAL_BAD_STATES.has(stateName)) {
          throw new Error(`设备证据采集未完成（state=${stateName}）`)
        }
        await sleep(delay, signal)
      }
      throw new Error(`设备证据采集超时（state=${stateName || 'unknown'}）`)
    } catch (error) {
      state.lastError = clipText(error?.message ?? error, 200)
      try {
        if (requestId) await client.deviceEvidenceCancel({ requestId, codeVerifier: verifier }).catch(() => {})
      } catch { /* ignore */ }
      return {}
    } finally {
      if (browser) await browser.close().catch(() => {})
    }
  }
}

export const _internal = { validateEvidenceUrl, pickLeadMs, TERMINAL_BAD_STATES }
