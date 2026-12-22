// 积分显示、每日自动签到、手动签到（含极验 Geetest 安全验证页与设备证据）。
import {
  AUTH_ERROR_CODE,
  MODEL_BASE,
  OK_CODE,
  REWARD_VERIFICATION_INVALID,
  REWARD_VERIFICATION_REQUIRED,
  WORKSPACE_BASE,
} from './constants.mjs'
import { LoomyApiError, rewardChallengeFrom } from './errors.mjs'
import { nodeFetchHeaders } from './desktop-headers.mjs'
import { GeetestServer } from './geetest-server.mjs'
import { openInDefaultBrowser } from './local-server.mjs'
import { beijingDateString, clipText, isPlainObject, nextBeijingMidnightIso } from './util.mjs'

export const CHECKIN_ACTION_ID = 'loomy-checkin'
export const CHECKIN_ACTION = Object.freeze({
  id: CHECKIN_ACTION_ID,
  label: '立即签到',
  labels: { zh: '立即签到', 'zh-TW': '立即簽到', en: 'Check in now' },
})

function numberOrNull(value) {
  const n = Number(value)
  return Number.isFinite(n) && n >= 0 ? n : null
}

export function normalizeDailyCheckIn(raw) {
  if (!isPlainObject(raw)) return null
  const status = String(raw.status ?? '')
  if (!['available', 'claimed', 'inactive'].includes(status)) return null
  const amount = numberOrNull(raw.amount)
  if (amount === null) return null
  const businessDate = typeof raw.businessDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(raw.businessDate) ? raw.businessDate : ''
  const resetsAt = typeof raw.resetsAt === 'string' && Number.isFinite(Date.parse(raw.resetsAt)) ? raw.resetsAt : ''
  return { status, amount, businessDate, resetsAt }
}

/** /auth/points-summary → {permanent, daily, total, dailyCheckIn} */
export function normalizeSummary(data) {
  const source = isPlainObject(data) ? data : {}
  const permanent = numberOrNull(source.permanent)
  const daily = numberOrNull(source.daily)
  let total = numberOrNull(source.available)
  if (total === null && permanent !== null && daily !== null) total = permanent + daily
  return {
    permanent,
    daily,
    total,
    dailyCheckIn: normalizeDailyCheckIn(source.dailyCheckIn),
  }
}

export function checkinStatusText(dailyCheckIn, businessDate = beijingDateString()) {
  if (!dailyCheckIn) return ''
  if (dailyCheckIn.status === 'claimed' && (!dailyCheckIn.businessDate || dailyCheckIn.businessDate === businessDate)) return '今日已签到'
  if (dailyCheckIn.status === 'available') return '今日待签到'
  if (dailyCheckIn.status === 'inactive') return '签到未开放'
  return ''
}

/** magpie usage：每日 / 永久 / 全部总积分三个余额窗口（aside 只展示，不参与路由，也不限流）。 */
export function buildUsageWindows(summary, { now = Date.now(), actions = false } = {}) {
  const windows = []
  const statusText = checkinStatusText(summary.dailyCheckIn)
  const resetsAt = summary.dailyCheckIn?.resetsAt || nextBeijingMidnightIso(now)
  if (summary.daily !== null) {
    windows.push({
      name: '每日积分',
      unit: '积分',
      balance: summary.daily,
      balanceText: `${summary.daily} 积分${statusText ? `（${statusText}）` : ''}`,
      aside: true,
      span: 86_400,
      resetsAt,
    })
  }
  if (summary.permanent !== null) {
    windows.push({
      name: '永久积分',
      unit: '积分',
      balance: summary.permanent,
      balanceText: `${summary.permanent} 积分`,
      aside: true,
    })
  }
  if (summary.total !== null) {
    windows.push({
      name: '全部总积分',
      unit: '积分',
      balance: summary.total,
      balanceText: `${summary.total} 积分${statusText ? `（${statusText}）` : ''}`,
      aside: true,
    })
  }
  return actions ? { windows, actions: [CHECKIN_ACTION] } : { windows }
}

export function isAuthError(error) {
  if (!(error instanceof LoomyApiError)) return false
  return error.status === 401 || error.code === 'UNAUTHENTICATED' || error.code === '100002' || error.code === 'CORE_CREDENTIAL_LOGIN_REQUIRED'
}

export function classifyCheckinError(error) {
  if (error instanceof LoomyApiError) {
    if (error.code === REWARD_VERIFICATION_REQUIRED) {
      const challenge = error.rewardVerification || rewardChallengeFrom(error.payload)
      if (challenge?.captchaId && challenge?.verificationId) {
        return { kind: 'needs-verification', challenge, message: '今日签到需要完成安全验证（极验 Geetest）' }
      }
      return { kind: 'failed', message: '今日签到需要安全验证，但 Loomy 未返回验证参数；请稍后重试' }
    }
    if (error.code === REWARD_VERIFICATION_INVALID) {
      return { kind: 'failed', message: '安全验证未通过或已过期，请重新点「立即签到」' }
    }
    if (isAuthError(error)) {
      return { kind: 'auth-expired', message: 'Loomy 登录态已失效，请重新登录' }
    }
    if (error.code === 'DEVICE_EVIDENCE_CONSENT_REQUIRED') {
      return { kind: 'consent-required', message: `Loomy 要求同意设备证据采集：${clipText(error.message, 160)}` }
    }
    const text = `${error.code} ${error.message}`
    if (error.status === 403 || /DEVICE_EVIDENCE|RISK|设备证据|安全验证/i.test(text)) {
      if (/^FREE_REWARD/.test(error.code)) return { kind: 'failed', message: error.message }
      return { kind: 'evidence-required', message: `Loomy 风控要求设备证据或安全检查：${clipText(error.message, 160)}` }
    }
    if (error.status === 429) return { kind: 'rate-limited', message: `Loomy 限流：${clipText(error.message, 160)}` }
    return { kind: 'failed', message: clipText(error.message, 240) }
  }
  return { kind: 'failed', message: clipText(error?.message ?? error, 240) }
}

/**
 * 调一次 daily-check-in 并归一化结果（不处理风控/验证的后续动作）。
 * expectedAvailable=true 表示调用前摘要明确显示「今日待领取」，此时 claimed 才算本次领取。
 * 摘要没给签到状态时（例如网关余额兜底），只如实报告「今日已确认」，不虚构 credit。
 */
export async function submitDailyCheckIn({ client, businessDate, verificationId, evidenceHeaders, expectedAvailable = false, signal } = {}) {
  try {
    const data = await client.dailyCheckIn(
      { businessDate, verificationId, evidenceHeaders },
      signal ? { signal } : {},
    )
    const dailyCheckIn = normalizeDailyCheckIn(data?.dailyCheckIn)
    if (dailyCheckIn && dailyCheckIn.status === 'claimed') {
      if (expectedAvailable) {
        return {
          kind: 'claimed',
          amount: dailyCheckIn.amount,
          dailyCheckIn,
          message: `签到成功，获得 ${dailyCheckIn.amount} 每日积分`,
        }
      }
      return {
        kind: 'done',
        amount: dailyCheckIn.amount,
        dailyCheckIn,
        message: `今日签到已确认（每日积分 ${dailyCheckIn.amount}）`,
      }
    }
    if (dailyCheckIn && dailyCheckIn.status === 'available') {
      return { kind: 'unconfirmed', dailyCheckIn, message: '签到请求已发出，但状态仍是待签到；请刷新积分确认' }
    }
    return { kind: 'done', amount: dailyCheckIn?.amount ?? null, dailyCheckIn, message: '今日签到已确认' }
  } catch (error) {
    return classifyCheckinError(error)
  }
}

/** 备用余额来源：网关侧 /api/v2/points/records（hub/社区插件真机验证过的双池余额）。 */
export async function fetchGatewayBalances({ auth, fetchImpl = fetch, signal } = {}) {
  const token = typeof auth?.access === 'string' ? auth.access.trim() : ''
  if (!token) return null
  let origin
  try {
    origin = new URL(String(auth?.modelBaseUrl || MODEL_BASE)).origin
  } catch {
    return null
  }
  const url = `${origin}/api/v2/points/records?pageNo=1&pageSize=1&direction=debit&granularity=chat`
  const signals = []
  if (signal) signals.push(signal)
  signals.push(AbortSignal.timeout(20_000))
  const response = await fetchImpl(url, {
    method: 'GET',
    // 网关侧余额接口（桌面端不用，仅兜底）；模型网关请求走 Node fetch，默认头对齐 Node/undici。
    headers: { ...nodeFetchHeaders({ Accept: 'application/json', token, Authorization: `Bearer ${token}` }) },
    redirect: 'error',
    signal: signals.length === 1 ? signals[0] : AbortSignal.any(signals),
  })
  const text = await response.text().catch(() => '')
  let payload
  try { payload = JSON.parse(text) } catch { payload = undefined }
  if (!isPlainObject(payload)) return null
  const code = typeof payload.code === 'string' ? payload.code : ''
  if (code !== '' && code !== OK_CODE) {
    if (code === AUTH_ERROR_CODE) {
      throw new LoomyApiError(payload.desc || payload.message || 'Loomy 登录态已失效', { status: 401, code, payload })
    }
    return null
  }
  const data = isPlainObject(payload.data?.data) ? payload.data.data : (isPlainObject(payload.data) ? payload.data : {})
  const permanent = numberOrNull(data.balance)
  const daily = numberOrNull(data.dailyBalance)
  if (permanent === null && daily === null) return null
  return {
    permanent,
    daily,
    total: permanent !== null && daily !== null ? permanent + daily : (permanent ?? daily),
    dailyCheckIn: null,
    source: 'gateway',
  }
}

export function createPointsService({
  clientFor,
  fetchImpl = fetch,
  evidence = null,
  log = () => {},
  actionsSupported = false,
  openUrl = openInDefaultBrowser,
  geetest = null,
  now = Date.now,
} = {}) {
  const verifyServer = geetest || new GeetestServer({ log, now })
  const usageCache = new Map()

  async function readSummary(auth, { signal } = {}) {
    const client = clientFor(auth)
    try {
      const data = await client.pointsSummary(signal ? { signal } : {})
      return normalizeSummary(data)
    } catch (error) {
      // 工作区 Cookie 失效或接口异常时，回退到网关侧双池余额（只缺签到状态）
      try {
        const fallback = await fetchGatewayBalances({ auth, fetchImpl, signal })
        if (fallback) {
          log(`[loomy-desktop] points-summary 不可用（${clipText(error?.message ?? error, 120)}），已回退网关余额`)
          return fallback
        }
      } catch { /* 保留原始错误 */ }
      throw error
    }
  }

  function summaryCacheKey(auth) {
    return String(auth?.cookie || auth?.refresh || auth?.access || '')
  }

  async function usage(auth, { signal } = {}) {
    if (!auth || (!auth.cookie && !auth.refresh && !auth.access)) {
      return { error: '请先登录 Loomy Agent', windows: [], signIn: 'expired' }
    }
    const key = summaryCacheKey(auth)
    const cached = usageCache.get(key)
    if (cached && now() - cached.at < 5000) {
      return { ...cached.value, windows: cached.value.windows.map((w) => ({ ...w })) }
    }
    try {
      const summary = await readSummary(auth, { signal })
      const value = {
        ...(auth.phone || auth.nickname ? { user: auth.phone || auth.nickname } : {}),
        ...(summary.total !== null ? { balance: summary.total } : {}),
        ...buildUsageWindows(summary, { now: now(), actions: actionsSupported }),
      }
      usageCache.set(key, { at: now(), value })
      while (usageCache.size > 32) usageCache.delete(usageCache.keys().next().value)
      return { ...value, windows: value.windows.map((w) => ({ ...w })) }
    } catch (error) {
      if (isAuthError(error)) {
        usageCache.delete(key)
        return { error: 'Loomy 登录态已失效，请重新登录', windows: [], signIn: 'expired' }
      }
      return { error: `积分查询失败：${clipText(error?.message ?? error, 200)}`, windows: [] }
    }
  }

  /**
   * 签到 + 设备证据：
   *  1. 先用 headersForGrant（奖励路径语义：缓存 → 触发 silent 并等待；不弹可见浏览器）；
   *  2. 若被 403 要求同意，允许交互时（手动签到 / 用户已在验证流程）才打开系统默认浏览器完成同意；
   *  3. 自动签到不自动弹浏览器，直接提示用户手动点「立即签到」。
   */
  async function claimWithEvidence({ auth, client, businessDate, verificationId, allowEvidence, allowInteractive = false, expectedAvailable, signal }) {
    let evidenceHeaders = evidence?.headersFor ? evidence.headersFor(auth) : {}
    if (allowEvidence && evidence?.headersForGrant) {
      try {
        evidenceHeaders = await evidence.headersForGrant(auth, { timeoutMs: 12_000, signal })
      } catch { /* 保持缓存头 */ }
    }
    let result = await submitDailyCheckIn({ client, businessDate, verificationId, evidenceHeaders, expectedAvailable, signal })
    if ((result.kind === 'evidence-required' || result.kind === 'consent-required') && allowEvidence && evidence) {
      let headers = evidenceHeaders
      if (!headers?.['X-Loomy-Device-Token'] && evidence.headersForGrant && evidenceHeaders?.['X-Loomy-Device-Token'] === undefined) {
        try { headers = await evidence.headersForGrant(auth, { timeoutMs: 12_000, signal }) } catch { /* ignore */ }
      }
      if (!headers?.['X-Loomy-Device-Token'] && allowInteractive && evidence.ensureInteractive) {
        log('[loomy-desktop] 签到被要求完成设备证据同意，打开浏览器等待确认')
        headers = await evidence.ensureInteractive(auth, { signal, timeoutMs: 120_000 })
      }
      if (headers && headers['X-Loomy-Device-Token']) {
        result = await submitDailyCheckIn({ client, businessDate, verificationId, evidenceHeaders: headers, expectedAvailable, signal })
      }
    }
    return result
  }

  /** 创建 Geetest 安全验证页并打开浏览器；验证通过后自动 verifyReward + 重放签到。 */
  async function startGeetestVerification({ auth, client, challenge, today, expectedAvailable }) {
    const { id, url } = await verifyServer.createSession({
      captchaId: challenge.captchaId,
      verificationId: challenge.verificationId,
      expiresAt: challenge.expiresAt,
      businessDate: today,
      complete: async (materials) => {
        try {
          await client.verifyReward({ verificationId: challenge.verificationId, ...materials })
        } catch (error) {
          if (isAuthError(error)) return { ok: false, message: 'Loomy 登录态已失效，请重新登录', outcome: 'auth-expired' }
          return { ok: false, message: `安全验证未通过：${clipText(error?.message ?? error, 200)}`, outcome: 'failed' }
        }
        const retried = await claimWithEvidence({
          auth,
          client,
          businessDate: today,
          verificationId: challenge.verificationId,
          allowEvidence: true,
          allowInteractive: true,
          expectedAvailable,
        })
        if (retried.kind === 'claimed' || retried.kind === 'done') {
          return { ok: true, outcome: retried.kind, message: retried.message }
        }
        if (retried.kind === 'needs-verification') {
          return { ok: false, outcome: 'failed', message: '安全验证已通过，但签到又要求新的验证；请回到 magpie 重新点「立即签到」' }
        }
        return { ok: false, outcome: 'failed', message: retried.message || '签到失败' }
      },
    })
    log(`[loomy-desktop] 已创建 Geetest 安全验证页 ${id}：${url}`)
    const opened = openUrl(url)
    return {
      id,
      url,
      opened,
      message: opened
        ? '今日签到需要安全验证：已在浏览器打开验证页，请完成滑块/点击验证，完成后自动签到。'
        : `今日签到需要安全验证：请手动打开 ${url} 完成验证。`,
    }
  }

  /** magpie auth.checkin：每个北京日一次，自动尝试完成（需要 Geetest 时默认自动打开验证页）。 */
  async function autoCheckin(getAuth, _provider, options = {}) {
    const auth = await Promise.resolve().then(() => getAuth()).catch(() => null)
    if (!auth || (!auth.cookie && !auth.refresh)) {
      return { outcome: 'ineligible', message: '请先登录 Loomy Agent' }
    }
    const client = clientFor(auth)
    const signal = options?.signal
    try {
      const summary = await readSummary(auth, { signal })
      const today = beijingDateString(new Date(now()))
      if (summary.dailyCheckIn?.status === 'claimed' && summary.dailyCheckIn.businessDate === today) {
        return {
          outcome: 'done',
          message: `今日已签到（每日积分 ${summary.daily ?? '?'}，永久积分 ${summary.permanent ?? '?'}，总积分 ${summary.total ?? '?'}）`,
        }
      }
      const expectedAvailable = summary.dailyCheckIn?.status === 'available'
      const result = await claimWithEvidence({
        auth, client, businessDate: today, allowEvidence: true, allowInteractive: false, expectedAvailable, signal,
      })
      if (result.kind === 'claimed') {
        return { outcome: 'claimed', credit: result.amount ?? undefined, message: result.message }
      }
      if (result.kind === 'done') {
        return { outcome: 'done', message: result.message }
      }
      if (result.kind === 'auth-expired') {
        return { outcome: 'failed', message: result.message, signIn: 'expired' }
      }
      if (result.kind === 'needs-verification') {
        if (String(process.env.LOOMY_DESKTOP_AUTO_OPEN_VERIFY ?? '1') !== '0') {
          const page = await startGeetestVerification({
            auth, client, challenge: result.challenge, today, expectedAvailable,
          })
          return { outcome: 'failed', message: page.message, url: page.url }
        }
        return {
          outcome: 'failed',
          message: '今日签到需要安全验证（极验 Geetest）：请到 magpie 的 Loomy Agent 账号卡片上点「立即签到」完成验证',
        }
      }
      if (result.kind === 'evidence-required' || result.kind === 'consent-required') {
        return {
          outcome: 'failed',
          message: `今日签到被风控要求设备证据（${result.message}）。请点账号卡片上的「立即签到」完成设备证据同意`,
        }
      }
      return { outcome: 'failed', message: result.message || '签到失败' }
    } catch (error) {
      if (isAuthError(error)) return { outcome: 'failed', message: 'Loomy 登录态已失效，请重新登录', signIn: 'expired' }
      return { outcome: 'failed', message: clipText(error?.message ?? error, 240) }
    }
  }

  /** 手动签到：立即尝试；需要安全验证时开本地 Geetest 页并在完成后自动签到。 */
  async function manualCheckin(getAuth) {
    const auth = await Promise.resolve().then(() => getAuth()).catch(() => null)
    if (!auth || (!auth.cookie && !auth.refresh)) {
      return { message: '请先登录 Loomy Agent' }
    }
    const client = clientFor(auth)
    const today = beijingDateString(new Date(now()))
    let summary
    try {
      summary = await readSummary(auth)
    } catch (error) {
      if (isAuthError(error)) return { message: 'Loomy 登录态已失效，请重新登录', signIn: 'expired' }
      return { message: `读取积分失败：${clipText(error?.message ?? error, 200)}` }
    }
    if (summary.dailyCheckIn?.status === 'claimed' && summary.dailyCheckIn.businessDate === today) {
      return { message: `今日已签到（每日积分 ${summary.daily ?? '?'} / 永久积分 ${summary.permanent ?? '?'} / 总积分 ${summary.total ?? '?'}）` }
    }
    const expectedAvailable = summary.dailyCheckIn?.status === 'available'
    const result = await claimWithEvidence({
      auth, client, businessDate: today, allowEvidence: true, allowInteractive: true, expectedAvailable,
    })
    if (result.kind === 'claimed') {
      return { message: `${result.message}（每日积分 ${summary.daily !== null ? summary.daily : '?'}）`, credit: result.amount ?? undefined }
    }
    if (result.kind === 'done') {
      return { message: result.message }
    }
    if (result.kind === 'auth-expired') return { message: result.message, signIn: 'expired' }
    if (result.kind === 'needs-verification') {
      const page = await startGeetestVerification({
        auth, client, challenge: result.challenge, today, expectedAvailable,
      })
      return { url: page.url, message: page.message }
    }
    return { message: result.message || '签到失败' }
  }

  async function action(getAuth, _provider, { id } = {}) {
    if (id !== CHECKIN_ACTION_ID) throw new Error(`Loomy Agent 卡片没有这个操作：${JSON.stringify(String(id))}`)
    return manualCheckin(getAuth)
  }

  return { usage, autoCheckin, manualCheckin, action, readSummary, verifyServer }
}

export const _internal = {
  numberOrNull,
  buildUsageWindows,
  checkinStatusText,
  classifyCheckinError,
  submitDailyCheckIn,
  CHECKIN_ACTION_ID,
  CHECKIN_ACTION,
}
