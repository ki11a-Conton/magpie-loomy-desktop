// 账号会话管理：模型 session 续期、写回 magpie 账号库、Cookie 失效语义。
import { MODEL_BASE, PROVIDER_ID, WORKSPACE_BASE } from './constants.mjs'
import { LoomyApiError } from './errors.mjs'
import { clipText } from './util.mjs'
import { WorkspaceClient, normalizeCookie, pickDeviceId } from './workspace.mjs'

export function signedOutError(message = 'Loomy 登录态已失效，请重新登录') {
  return Object.assign(new Error(message), { signIn: 'expired', code: 'loomy_signin_expired' })
}

export function authCookie(auth) {
  return normalizeCookie(auth?.cookie || auth?.refresh || '')
}

export class SessionManager {
  constructor({ client = null, fetchImpl = fetch, log = () => {}, providerId = PROVIDER_ID } = {}) {
    this.client = client
    this.fetch = fetchImpl
    this.log = log
    this.providerId = providerId
    this.pendingRenewals = new Map()
    this.latestByAccess = new Map()
  }

  /** loader 拿到的 getAuth 可能还是旧快照；用最近一次续期结果替换。 */
  adoptLatest(auth) {
    if (!auth) return auth
    const latest = auth.access ? this.latestByAccess.get(auth.access) : undefined
    if (!latest) return auth
    if (auth.userId && latest.userId && auth.userId !== latest.userId) return auth
    return { ...auth, ...latest }
  }

  isNearExpiry(auth, marginMs = 45_000) {
    const expires = Number(auth?.expires)
    if (!Number.isFinite(expires) || expires <= 0) return !auth?.access
    return expires - marginMs <= Date.now()
  }

  /** 用 Cookie 换新的 model-session（同一时间同一账号只跑一次）。 */
  async renewModelSession(auth, { signal } = {}) {
    const cookie = authCookie(auth)
    if (!cookie) throw signedOutError('Loomy 登录态缺少 loomy_web_session，请重新登录')
    const key = `${auth?.userId || auth?.accountId || ''}|${cookie}`
    const existing = this.pendingRenewals.get(key)
    if (existing) return existing
    const task = (async () => {
      const workspace = new WorkspaceClient({
        baseUrl: auth?.workspaceBase || WORKSPACE_BASE,
        cookie,
        fetchImpl: this.fetch,
        spoofKey: auth?.userId || auth?.accountId || '',
      })
      let data
      try {
        data = await workspace.modelSession(signal ? { signal } : {})
      } catch (error) {
        if (error instanceof LoomyApiError && (error.status === 401 || error.status === 403 || error.code === 'UNAUTHENTICATED')) {
          throw signedOutError('Loomy 登录态已失效，请重新登录')
        }
        throw error
      }
      const session = typeof data?.session === 'string' ? data.session : ''
      if (!session) throw new LoomyApiError('Loomy model-session 未返回 session', { status: 502 })
      if (auth?.userId && data?.userId && data.userId !== auth.userId) {
        throw signedOutError('Loomy 账号已切换，请重新登录')
      }
      const now = Date.now()
      const expires = Number(data?.expiresAt)
      const deviceId = pickDeviceId(data)
      return {
        ...auth,
        access: session,
        refresh: cookie,
        cookie,
        expires: Number.isFinite(expires) && expires > now ? expires : now + 6 * 3600_000,
        modelBaseUrl: typeof data?.baseUrl === 'string' && data.baseUrl ? data.baseUrl.replace(/\/+$/, '') : (auth?.modelBaseUrl || MODEL_BASE),
        ...(deviceId ? { deviceId } : {}),
        sessionRenewedAt: now,
      }
    })().finally(() => {
      if (this.pendingRenewals.get(key) === task) this.pendingRenewals.delete(key)
    })
    this.pendingRenewals.set(key, task)
    return task
  }

  /** 写回 magpie 当前账号（client.auth.set 只作用于当前账号上下文）。 */
  async save(auth) {
    if (!this.client || typeof this.client.auth?.set !== 'function') return false
    try {
      const body = { ...auth }
      delete body.type
      await this.client.auth.set({ path: { id: this.providerId }, body: { type: 'oauth', ...body } })
      return true
    } catch (error) {
      this.log(`[loomy-desktop] 写回账号信息失败：${clipText(error?.message ?? error, 160)}`)
      return false
    }
  }

  /** 请求前确保拿到可用的模型会话；过期则用 Cookie 续期并写回。 */
  async ensureModelSession(auth, { signal, force = false } = {}) {
    if (!auth || (!auth.access && !authCookie(auth))) throw signedOutError('请先登录 Loomy Agent')
    const current = this.adoptLatest(auth)
    if (!force && current.access && !this.isNearExpiry(current)) return current
    const renewed = await this.renewModelSession(current, { signal })
    if (current.access) {
      this.latestByAccess.set(current.access, renewed)
      while (this.latestByAccess.size > 16) this.latestByAccess.delete(this.latestByAccess.keys().next().value)
    }
    await this.save(renewed)
    return renewed
  }
}

export const _internal = { authCookie, signedOutError }
