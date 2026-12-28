import {
  COOKIE_NAME,
  REWARD_VERIFICATION_INVALID,
  REWARD_VERIFICATION_REQUIRED,
  WORKSPACE_BASE,
} from './constants.mjs'
import { LoomyApiError, rewardChallengeFrom } from './errors.mjs'
import { GeetestServer } from './geetest-server.mjs'
import { openInDefaultBrowser } from './local-server.mjs'
import { beijingDateString, clipText, isPlainObject, nextBeijingMidnightIso } from './util.mjs'
import { normalizeCookie } from './workspace.mjs'

export const CHECKIN_ACTION_ID = 'loomy-checkin'
export const CHECKIN_ACTION = Object.freeze({
  id: CHECKIN_ACTION_ID,
  label: '立即签到',
  labels: { zh: '立即签到', 'zh-TW': '立即簽到', en: 'Check in now' },
})
const CHECKIN_TIMEOUT_MS = 20_000
const NO_WEB_SESSION = '未签到：Loomy 的每日签到要用网页会话 loomy_web_session，这个账号没有。请在 loomy.xunfei.cn 网页登录，从浏览器 Cookie 复制 loomy_web_session 的值，用「Loomy 网页 Cookie 粘贴（loomy_web_session）」重新登录'

function webSessionValue(auth) {
  const raw = String(auth?.cookie || auth?.refresh || '').trim()
  if (!raw) return ''
  const normalized = normalizeCookie(raw)
  const match = new RegExp(`(?:^|;\\s*)${COOKIE_NAME}=([^;]*)`).exec(normalized)
  const value = (match ? match[1] : '').trim()
  if (!value || /[\s;,"\\\x00-\x1f\x7f]/.test(value)) return ''
  return value
}

function webSaid(payload, text) {
  const e = payload?.error
  const words = [typeof e === 'string' ? e : e?.code, e?.message, payload?.code, payload?.message, payload?.msg]
    .filter((x) => (typeof x === 'string' && x.trim()) || typeof x === 'number')
    .map((x) => String(x).trim())
  if (words.length) return [...new Set(words)].join(' ')
  const said = String(text ?? '').replace(/\s+/g, ' ').trim()
  return said.length > 200 ? `${said.slice(0, 200).trimEnd()}…` : said
}

function numberOrNull(value) {
  if (value === null || value === undefined || typeof value === 'boolean' || (typeof value === 'string' && !value.trim())) return null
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

export function buildUsageWindows(summary, { now = Date.now(), actions = false } = {}) {
  const windows = []
  const statusText = checkinStatusText(summary.dailyCheckIn, beijingDateString(new Date(now)))
  const resetsAt = summary.dailyCheckIn?.resetsAt || nextBeijingMidnightIso(now)
  const resetText = new Date(Date.parse(resetsAt) + 8 * 3600_000).toISOString().slice(0, 16).replace('T', ' ')
  const grant = summary.dailyCheckIn?.amount ?? 2000
  if (summary.daily !== null) {
    windows.push({
      name: '每日积分',
      unit: '积分',
      balance: summary.daily,
      balanceText: `剩余 ${summary.daily} 积分；每日签到 ${grant} 积分${statusText ? `（${statusText}）` : ''}；${resetText}（北京时间）重置，需签到领取`,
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
      balanceText: `${summary.permanent} 积分（永久积分，不按日重置）`,
      aside: true,
    })
  }
  if (summary.total !== null) {
    windows.push({
      name: '全部总积分',
      unit: '积分',
      balance: summary.total,
      balanceText: `${summary.total} 积分（每日 + 永久，服务端可用总额）`,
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

export function createPointsService({
  clientFor,
  evidence = null,
  log = () => {},
  actionsSupported = false,
  openUrl = openInDefaultBrowser,
  geetest = null,
  solver = null,
  now = Date.now,
  fetchImpl = fetch,
} = {}) {
  const verifyServer = geetest || new GeetestServer({ log, now })
  const usageCache = new Map()

  async function readSummary(auth, { signal } = {}) {
    const client = clientFor(auth)
    const data = await client.pointsSummary(signal ? { signal } : {})
    return normalizeSummary(data)
  }

  function summaryCacheKey(auth) {
    return String(auth?.cookie || auth?.refresh || auth?.access || '')
  }

  function modelSessionUsable(auth) {
    return Boolean(auth?.access && (!Number(auth.expires) || Number(auth.expires) > now()))
  }

  function webSessionIssue(auth) {
    return {
      message: '积分或签到鉴权失败；请确认当前账号会话有效，尚未过期的模型登录保持不变',
      signIn: modelSessionUsable(auth) ? 'kept' : 'expired',
    }
  }

  async function usage(auth, { signal } = {}) {
    if (!auth || (!auth.cookie && !auth.refresh && !modelSessionUsable(auth))) {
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
        ...(summary.total !== null ? { balance: summary.total } : {}),
        ...buildUsageWindows(summary, { now: now(), actions: actionsSupported }),
      }
      usageCache.set(key, { at: now(), value })
      while (usageCache.size > 32) usageCache.delete(usageCache.keys().next().value)
      return { ...value, windows: value.windows.map((w) => ({ ...w })) }
    } catch (error) {
      if (isAuthError(error)) {
        usageCache.delete(key)
        const issue = webSessionIssue(auth)
        return { error: issue.message, windows: [], signIn: issue.signIn }
      }
      return { error: `积分查询失败：${clipText(error?.message ?? error, 200)}`, windows: [], signIn: 'kept' }
    }
  }

  async function claimWithEvidence({ auth, client, businessDate, verificationId, allowEvidence, allowInteractive = false, expectedAvailable, signal }) {
    let evidenceHeaders = evidence?.headersFor ? evidence.headersFor(auth) : {}
    if (allowEvidence && evidence?.headersForGrant) {
      try {
        evidenceHeaders = await evidence.headersForGrant(auth, { timeoutMs: 12_000, signal })
      } catch { }
    }
    let result = await submitDailyCheckIn({ client, businessDate, verificationId, evidenceHeaders, expectedAvailable, signal })
    if ((result.kind === 'evidence-required' || result.kind === 'consent-required') && allowEvidence && evidence) {
      let headers = evidenceHeaders
      if (!headers?.['X-Loomy-Device-Token'] && evidence.headersForGrant && evidenceHeaders?.['X-Loomy-Device-Token'] === undefined) {
        try { headers = await evidence.headersForGrant(auth, { timeoutMs: 12_000, signal }) } catch { }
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

  async function solveChallenge({ auth, client, challenge, today, expectedAvailable, allowInteractive = false }) {
    if (!solver) return null
    let materials
    try {
      materials = await solver.solve(challenge.captchaId)
    } catch (error) {
      log(`[loomy-desktop] ${clipText(error?.message ?? error, 200)}，回退到人工验证`)
      return null
    }
    try {
      await client.verifyReward({ verificationId: challenge.verificationId, ...materials })
    } catch (error) {
      if (isAuthError(error)) return { kind: 'auth-expired', message: 'Loomy 登录态已失效，请重新登录' }
      log(`[loomy-desktop] Geetest 验证材料提交失败：${clipText(error?.message ?? error, 200)}，回退到人工验证`)
      return null
    }
    const retried = await claimWithEvidence({
      auth,
      client,
      businessDate: today,
      verificationId: challenge.verificationId,
      allowEvidence: true,
      allowInteractive,
      expectedAvailable,
    })
    if (retried.kind === 'claimed' || retried.kind === 'done') return retried
    log(`[loomy-desktop] Geetest 自动验证后签到未确认：${clipText(retried.message ?? retried.kind, 200)}`)
    return null
  }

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

  async function autoCheckin(getAuth, _provider, options = {}) {
    const auth = await Promise.resolve().then(() => getAuth()).catch(() => null)
    if (!auth || !auth.access) return { outcome: 'failed', message: 'Loomy：未登录' }
    const cookie = webSessionValue(auth)
    if (!cookie) return { outcome: 'failed', message: NO_WEB_SESSION }
    const date = beijingDateString(new Date(now()))
    const base = String(auth.workspaceBase || WORKSPACE_BASE).replace(/\/+$/, '')
    let res
    try {
      const timeout = AbortSignal.timeout(CHECKIN_TIMEOUT_MS)
      res = await fetchImpl(`${base}/api/workspace/points/daily-check-in`, {
        method: 'POST',
        headers: { Cookie: `${COOKIE_NAME}=${cookie}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ businessDate: date }),
        redirect: 'manual',
        signal: options?.signal ? AbortSignal.any([options.signal, timeout]) : timeout,
      })
    } catch (e) {
      return { outcome: 'failed', message: `每日签到请求失败：${e?.message ?? e}` }
    }
    const text = await res.text().catch(() => '')
    let payload = null
    try { payload = JSON.parse(text) } catch { }
    const said = webSaid(payload, text)
    if (res.status === 401 || (res.status >= 300 && res.status < 400)) {
      return { outcome: 'failed', message: `未签到：Loomy 网页签到返回 HTTP ${res.status}，网页会话 loomy_web_session 多半已失效，请在网页重新登录后复制新的值（Loomy 网页 Cookie 粘贴）${said ? `（${said}）` : ''}` }
    }
    if (res.status === 409 && payload?.code === REWARD_VERIFICATION_REQUIRED) {
      if (solver) {
        const challenge = rewardChallengeFrom(payload)
        let client = null
        try { client = clientFor(auth) } catch { }
        if (client && challenge?.captchaId && challenge?.verificationId) {
          const solved = await solveChallenge({
            auth, client, challenge, today: date, expectedAvailable: false, allowInteractive: false,
          })
          if (solved && (solved.kind === 'claimed' || solved.kind === 'done')) {
            const amount = numberOrNull(solved.amount)
            return {
              outcome: 'done',
              message: `今日（${date}）签到已确认${amount != null ? `：每日赠送 ${amount} 积分` : ''}（已自动通过极验滑块验证）`,
              ...(typeof solved.dailyCheckIn?.resetsAt === 'string' && solved.dailyCheckIn.resetsAt ? { until: solved.dailyCheckIn.resetsAt } : {}),
            }
          }
          if (solved?.kind === 'auth-expired') {
            return { outcome: 'failed', message: '未签到：Loomy 登录态已失效，请重新登录' }
          }
        }
      }
      return {
        outcome: 'captcha',
        until: nextBeijingMidnightIso(now()),
        message: '今日签到需要安全验证（极验 Geetest）：自动求解未成功，请点 Loomy 账号卡片上的「立即签到」打开验证页，滑过后会自动完成今日签到',
      }
    }
    if (!res.ok) return { outcome: 'failed', message: `未签到：Loomy 网页签到返回 HTTP ${res.status}${said ? `：${said}` : ''}` }
    const day = payload?.data?.dailyCheckIn
    if (payload?.success !== true || day?.status !== 'claimed' || day?.businessDate !== date) {
      return { outcome: 'failed', message: `未确认今日（${date}）签到：Loomy 回答 ${text.replace(/\s+/g, ' ').trim().slice(0, 200) || '空'}` }
    }
    const amount = numberOrNull(day.amount)
    return {
      outcome: 'done',
      message: `今日（${date}）签到已确认${amount != null ? `：每日赠送 ${amount} 积分` : ''}`,
      ...(typeof day.resetsAt === 'string' && day.resetsAt ? { until: day.resetsAt } : {}),
    }
  }

  async function manualCheckin(getAuth) {
    const auth = await Promise.resolve().then(() => getAuth()).catch(() => null)
    if (!auth || (!auth.cookie && !auth.refresh && !modelSessionUsable(auth))) {
      return webSessionIssue(auth)
    }
    const client = clientFor(auth)
    const today = beijingDateString(new Date(now()))
    let summary
    try {
      summary = await readSummary(auth)
    } catch (error) {
      if (isAuthError(error)) return webSessionIssue(auth)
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
    if (result.kind === 'auth-expired') return webSessionIssue(auth)
    if (result.kind === 'needs-verification') {
      const solved = await solveChallenge({
        auth, client, challenge: result.challenge, today, expectedAvailable, allowInteractive: true,
      })
      if (solved?.kind === 'claimed') {
        return {
          message: `签到成功，获得 ${solved.amount ?? '?'} 每日积分（已自动通过极验滑块验证）`,
          credit: solved.amount ?? undefined,
        }
      }
      if (solved?.kind === 'done') return { message: `${solved.message}（已自动通过极验滑块验证）` }
      if (solved?.kind === 'auth-expired') return webSessionIssue(auth)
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
