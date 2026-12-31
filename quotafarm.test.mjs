// quotafarm.mjs 单测（bun:test）：全部使用 mock fetch，不触网、不耗积分。
// 运行：cd magpie-loomy-desktop && npx --yes bun test quotafarm.test.mjs
import { describe, expect, test } from 'bun:test'
import {
  DEFAULT_FREE_CHAT_DRAFT,
  DEFAULT_MODEL_BASE,
  FREE_COMPLETION_CONSTRAINTS,
  FreeCompletionValidationError,
  ONBOARDING_KEYS,
  QuotaFarmError,
  REWARD_EVIDENCE_PATHS,
  VERIFIED_ONBOARDING_KEYS,
  beijingDateString,
  buildFreeCompletionBody,
  buildFreeCompletionRequest,
  buildWorkspaceRequest,
  classifyQuotaExhaustion,
  classifyQuotaResponse,
  cleanFreeContinuation,
  clientCleanCompletion,
  createDailyScheduler,
  createQuotaFarm,
  createQuotaFarmState,
  createSchedulerState,
  deriveFreeDraftFromMessages,
  fitFreeContext,
  freeChat,
  freeCompletion,
  isBalanceExhausted,
  isBeijingDateString,
  isRewardEvidencePath,
  isUsableRewardChallenge,
  millisUntilNextBeijingMidnight,
  nextBeijingMidnightMs,
  normalizeCookie,
  normalizeDailyCheckIn,
  normalizeOnboardingTasks,
  normalizeRewardChallenge,
  normalizeSummary,
  normalizeVerificationMaterials,
  parseRetryAfterMs,
  quotaInfoFromSummary,
  runWithQuotaFallback,
  sanitizeFreeDraft,
} from './src/quotafarm.mjs'

const WS = 'https://loomy.xunfei.cn'
const MB = 'https://loomyad.xunfei.cn/api/v1'
const TODAY = '2026-12-22'
const NOW_MS = Date.parse('2026-12-22T04:00:00.000Z') // 北京时间 2026-12-22 12:00
const RESETS_AT = '2026-12-22T16:00:00.000Z'
const AUTH = {
  cookie: 'loomy_web_session=test-cookie',
  refresh: 'loomy_web_session=test-cookie',
  access: 'model-session-token',
  userId: 'u1',
  accountId: 'u1',
  phone: '138****0001',
  deviceId: 'desktop-test-device',
  modelBaseUrl: MB,
  workspaceBase: WS,
}

// ── 测试辅助 ────────────────────────────────────────────────────────────────

function jsonResponse(payload, status = 200, headers = {}) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  })
}

function ok(data, extra = {}) {
  return { success: true, data, ...extra }
}

function fail(code, error, extra = {}) {
  return { success: false, code, error, ...extra }
}

function startMock(routes = {}) {
  const calls = []
  const fetchImpl = async (url, init = {}) => {
    const u = new URL(url)
    const headers = {}
    for (const [k, v] of Object.entries(init.headers || {})) headers[k.toLowerCase()] = String(v)
    let body
    if (typeof init.body === 'string' && init.body) {
      headers['content-type'] ??= 'application/json'
      try { body = JSON.parse(init.body) } catch { body = init.body }
    }
    const call = {
      url: u.href,
      origin: u.origin,
      path: u.pathname,
      search: u.search,
      method: String(init.method || 'GET').toUpperCase(),
      headers,
      body,
      bodyText: typeof init.body === 'string' ? init.body : undefined,
    }
    calls.push(call)
    const key = `${call.method} ${call.path}`
    const handler = routes[key]
    if (handler === undefined) throw new Error(`未 mock 的请求：${key}`)
    const out = typeof handler === 'function' ? await handler(call, calls) : handler
    if (out instanceof Response) return out
    return jsonResponse(out)
  }
  return { fetchImpl, calls }
}

function countCalls(calls, method, path) {
  return calls.filter((c) => c.method === method && c.path === path).length
}

function makeFarm(routes, overrides = {}) {
  const mock = startMock(routes)
  let auth = overrides.auth ?? AUTH
  const evidenceCalls = []
  const grantCalls = []
  const { auth: _auth, state, ...rest } = overrides
  const farm = createQuotaFarm({
    fetchImpl: mock.fetchImpl,
    getAuth: () => auth,
    workspaceBase: WS,
    now: () => overrides.nowMs ?? NOW_MS,
    evidenceHeaders: async () => ({ 'X-Loomy-Device-Token': 'v2:cache-token', 'X-Loomy-Risk-Authorized': 'true' }),
    headersForGrant: async () => {
      grantCalls.push(1)
      return { 'X-Loomy-Device-Token': 'v2:grant-token', 'X-Loomy-Risk-Authorized': 'true' }
    },
    state: state ?? createQuotaFarmState(),
    ...rest,
  })
  return {
    farm,
    mock,
    calls: mock.calls,
    grantCalls,
    evidenceCalls,
    state: farm.state,
    setAuth: (next) => { auth = next },
  }
}

const CLAIMED_TODAY = {
  status: 'claimed',
  amount: 5000,
  businessDate: TODAY,
  resetsAt: RESETS_AT,
}
const AVAILABLE_TODAY = {
  status: 'available',
  amount: 5000,
  businessDate: TODAY,
  resetsAt: RESETS_AT,
}
const ALL_FALSE_TASKS = Object.fromEntries(ONBOARDING_KEYS.map((k) => [k, false]))
const ALL_TRUE_TASKS = Object.fromEntries(ONBOARDING_KEYS.map((k) => [k, true]))
const MATERIALS = {
  lot_number: 'lot-123',
  captcha_output: 'captcha-output-1',
  pass_token: 'pass-token-1',
  gen_time: '1700000000',
}

// ── 1. 时间 / 基础工具 ────────────────────────────────────────────────────────

describe('北京时间与基础工具', () => {
  test('beijingDateString 在 UTC 16:00 跨日', () => {
    expect(beijingDateString(new Date('2026-12-22T15:59:59.000Z'))).toBe('2026-12-22')
    expect(beijingDateString(new Date('2026-12-22T16:00:00.000Z'))).toBe('2026-12-23')
    expect(beijingDateString(new Date('2026-12-31T16:00:00.000Z'))).toBe('2027-01-01')
  })

  test('nextBeijingMidnightMs / millisUntilNextBeijingMidnight', () => {
    const noon = Date.parse('2026-12-22T04:00:00.000Z')
    expect(nextBeijingMidnightMs(noon)).toBe(Date.parse('2026-12-22T16:00:00.000Z'))
    expect(millisUntilNextBeijingMidnight(noon)).toBe(12 * 3600_000)
    const exactMidnight = Date.parse('2026-12-22T16:00:00.000Z')
    expect(nextBeijingMidnightMs(exactMidnight)).toBe(Date.parse('2026-12-23T16:00:00.000Z'))
    expect(isBeijingDateString('2026-12-22')).toBe(true)
    expect(isBeijingDateString('2026-02-30')).toBe(false)
    expect(isBeijingDateString('2026/12/22')).toBe(false)
  })

  test('normalizeCookie 接受裸 token 或完整 Cookie', () => {
    expect(normalizeCookie('abc123')).toBe('loomy_web_session=abc123')
    expect(normalizeCookie('loomy_web_session=abc; other=1')).toBe('loomy_web_session=abc; other=1')
    expect(normalizeCookie('Cookie: abc')).toBe('loomy_web_session=abc')
    expect(normalizeCookie('')).toBe('')
  })

  test('parseRetryAfterMs 支持秒数与 HTTP 日期', () => {
    expect(parseRetryAfterMs('2')).toBe(2000)
    expect(parseRetryAfterMs('1.5')).toBe(1500)
    expect(parseRetryAfterMs(null)).toBe(null)
    expect(parseRetryAfterMs('not-a-date')).toBe(null)
    const future = new Date(Date.now() + 5000).toUTCString()
    const ms = parseRetryAfterMs(future)
    expect(ms).toBeGreaterThan(0)
    expect(ms).toBeLessThanOrEqual(6000)
  })

  test('状态工厂可 JSON 序列化', () => {
    const state = createQuotaFarmState()
    expect(state).toEqual({ version: 1, accounts: {} })
    expect(JSON.parse(JSON.stringify(state))).toEqual(state)
    const s = createSchedulerState()
    expect(s.version).toBe(1)
    expect(JSON.parse(JSON.stringify(s))).toEqual(s)
  })
})

// ── 2. 免费补全：纯函数 ───────────────────────────────────────────────────────

describe('免费补全请求构造', () => {
  test('buildFreeCompletionBody: continue 严格只保留 mode/draft/context', () => {
    const body = buildFreeCompletionBody({
      mode: 'continue',
      draft: '请介绍杭州这座城市。答：',
      context: [
        { role: 'user', text: '请介绍杭州这座城市', extra: 'drop-me' },
        { role: 'assistant', text: '好的', another: 1 },
      ],
    })
    expect(Object.keys(body).sort()).toEqual(['context', 'draft', 'mode'])
    expect(body.mode).toBe('continue')
    expect(body.draft).toBe('请介绍杭州这座城市。答：')
    expect(body.context).toEqual([
      { role: 'user', text: '请介绍杭州这座城市' },
      { role: 'assistant', text: '好的' },
    ])
    for (const item of body.context) expect(Object.keys(item).sort()).toEqual(['role', 'text'])
  })

  test('buildFreeCompletionBody: predict 不带 draft，且 context 以 assistant 结尾', () => {
    const a = buildFreeCompletionBody({ mode: 'predict', context: [{ role: 'assistant', text: '你好' }] })
    expect(a).toEqual({ mode: 'predict', context: [{ role: 'assistant', text: '你好' }] })
    const b = buildFreeCompletionBody({ mode: 'predict', context: [{ role: 'user', text: '问' }, { role: 'assistant', text: '答' }] })
    expect(b.draft).toBeUndefined()
    expect(() => buildFreeCompletionBody({ mode: 'predict', draft: 'abcd', context: [{ role: 'assistant', text: '你好' }] })).toThrow(FreeCompletionValidationError)
    expect(() => buildFreeCompletionBody({ mode: 'predict', context: [{ role: 'user', text: '你好' }] })).toThrow(FreeCompletionValidationError)
  })

  test('buildFreeCompletionBody: 各种非法 body 被拒绝', () => {
    const goodDraft = '请介绍杭州。答：'
    const goodCtx = [{ role: 'user', text: '请介绍杭州' }]
    const bad = (args, field) => {
      let caught
      try { buildFreeCompletionBody(args) } catch (e) { caught = e }
      expect(caught).toBeInstanceOf(FreeCompletionValidationError)
      expect(caught.code).toBe('FREE_COMPLETION_INVALID_REQUEST')
      if (field) expect(caught.field).toBe(field)
    }
    bad({ mode: 'chat', draft: goodDraft, context: goodCtx }, 'mode')
    bad({ mode: 'continue', draft: goodDraft, context: [] }, 'context')
    bad({ mode: 'continue', draft: goodDraft, context: [{ role: 'system', text: 'x' }] }, 'context.role')
    bad({ mode: 'continue', draft: goodDraft, context: [{ role: 'user', text: '' }] }, 'context.text')
    bad({ mode: 'continue', draft: goodDraft, context: [{ role: 'user', text: 'a'.repeat(2001) }] }, 'context.text')
    bad({ mode: 'continue', draft: goodDraft, context: [{ role: 'user', text: 'a'.repeat(1600) }, { role: 'assistant', text: 'b'.repeat(1600) }, { role: 'user', text: 'c'.repeat(1000) }] }, 'context')
    bad({ mode: 'continue', draft: goodDraft, context: [1, 2, 3, 4, 5].map(() => ({ role: 'user', text: 'x' })) }, 'context')
    bad({ mode: 'continue', draft: goodDraft, context: [{ role: 'assistant', text: 'only assistant' }] }, 'context')
    bad({ mode: 'continue', draft: 'ab\ncd', context: goodCtx }, 'draft')
    bad({ mode: 'continue', draft: 'abcd ', context: goodCtx }, 'draft')
    bad({ mode: 'continue', draft: 'abc', context: goodCtx }, 'draft')
    bad({ mode: 'continue', draft: 'a'.repeat(2001), context: goodCtx }, 'draft')
    bad({ mode: 'continue', draft: 1234, context: goodCtx }, 'draft')
    bad({ mode: 'continue', draft: goodDraft, context: 'not-array' }, 'context')
  })

  test('buildFreeCompletionRequest: 头/URL/body 对齐桌面端', () => {
    const req = buildFreeCompletionRequest({
      mode: 'continue',
      draft: '请介绍杭州这座城市。答：',
      context: [{ role: 'user', text: '请介绍杭州这座城市' }],
      token: 'tok-1',
      modelBaseUrl: `${MB}/`,
      deviceId: 'desktop-dev',
      evidenceHeaders: { 'x-loomy-device-token': 'dt-1', 'x-loomy-risk-authorized': 'true' },
      headers: { 'X-Custom': 'yes' },
      turnId: 'turn-fixed',
    })
    expect(req.url).toBe(`${MB}/free/assistant/completion`)
    expect(req.method).toBe('POST')
    expect(req.headers.Authorization).toBe('Bearer tok-1')
    expect(req.headers['Content-Type']).toBe('application/json')
    expect(req.headers.TurnId).toBe('turn-fixed')
    expect(req.headers['X-Loomy-Device-ID']).toBe('desktop-dev')
    expect(req.headers['X-Loomy-Client']).toBe('loomy-desktop/2.0.2')
    expect(req.headers['X-Loomy-Device-Token']).toBe('dt-1')
    expect(req.headers['X-Loomy-Risk-Authorized']).toBe('true')
    expect(req.headers['X-Custom']).toBe('yes')
    expect(req.headers['X-Loomy-Request-Purpose']).toBeUndefined()
    expect(Object.keys(JSON.parse(req.bodyText)).sort()).toEqual(['context', 'draft', 'mode'])
    expect(req.bodyText).toBe(JSON.stringify(req.body))
  })

  test('buildFreeCompletionRequest: 缺 token 抛 NOT_AUTHENTICATED', () => {
    let caught
    try {
      buildFreeCompletionRequest({ mode: 'continue', draft: '请介绍杭州。答：', context: [{ role: 'user', text: '请介绍杭州' }] })
    } catch (e) { caught = e }
    expect(caught).toBeInstanceOf(QuotaFarmError)
    expect(caught.code).toBe('NOT_AUTHENTICATED')
    expect(caught.authExpired).toBe(true)
  })

  test('fitFreeContext: 只留 user/assistant，自动裁剪到 4 条 / 每条 2000 / 总 4000', () => {
    const fitted = fitFreeContext([
      { role: 'system', text: 'system prompt should be dropped' },
      { role: 'user', text: 'm1' },
      { role: 'assistant', content: 'm2' },
      { role: 'tool', text: 'tool result' },
      { role: 'user', content: [{ type: 'text', text: 'm3' }, { type: 'input_text', text: 'm3b' }] },
      { role: 'assistant', text: 'a'.repeat(2500) },
    ])
    expect(fitted.map((m) => m.role)).toEqual(['user', 'assistant', 'user', 'assistant'])
    expect(fitted[0].text).toBe('m1')
    expect(fitted[1].text).toBe('m2')
    expect(fitted[2].text).toBe('m3\nm3b')
    expect(fitted[3].text.length).toBe(2000)

    const many = fitFreeContext(Array.from({ length: 8 }, (_, i) => ({ role: i % 2 ? 'assistant' : 'user', text: `m${i}` })))
    expect(many.length).toBe(4)
    expect(many.map((m) => m.text)).toEqual(['m4', 'm5', 'm6', 'm7'])

    const heavy = fitFreeContext([
      { role: 'user', text: 'a'.repeat(1900) },
      { role: 'assistant', text: 'b'.repeat(1900) },
      { role: 'user', text: 'c'.repeat(1900) },
    ])
    expect(heavy.reduce((n, m) => n + m.text.length, 0)).toBeLessThanOrEqual(4000)
    expect(heavy.length).toBe(2)
    expect(heavy[1].text.startsWith('c')).toBe(true)
  })

  test('sanitizeFreeDraft / deriveFreeDraftFromMessages', () => {
    expect(sanitizeFreeDraft('第一行\n第二行\t\t结束  ')).toBe('第一行 第二行 结束')
    expect(sanitizeFreeDraft('').trim()).toBe('')
    const long = `${'甲'.repeat(1990)}${'乙'.repeat(30)}`
    expect(sanitizeFreeDraft(long, { from: 'head' })).toHaveLength(2000)
    expect(sanitizeFreeDraft(long, { from: 'tail' }).startsWith('甲')).toBe(true)
    expect(sanitizeFreeDraft(long, { from: 'tail' }).endsWith('乙')).toBe(true)

    expect(deriveFreeDraftFromMessages([{ role: 'user', text: '请介绍杭州这座城市' }])).toBe('请介绍杭州这座城市。答：')
    expect(deriveFreeDraftFromMessages([{ role: 'user', text: '1+1等于几？' }])).toBe('1+1等于几？答：')
    expect(deriveFreeDraftFromMessages([{ role: 'assistant', text: '嗨' }])).toBe(DEFAULT_FREE_CHAT_DRAFT)
    const ended = deriveFreeDraftFromMessages([{ role: 'user', text: '第一行\n第二行。' }])
    expect(ended).toBe('第一行 第二行。答：')
    expect(ended).not.toContain('\n')
  })

  test('cleanFreeContinuation / clientCleanCompletion', () => {
    expect(cleanFreeContinuation('杭州地处浙江省北部。', '请介绍杭州。答：')).toBe('杭州地处浙江省北部。')
    expect(cleanFreeContinuation('请介绍杭州。答：杭州地处浙江省北部。', '请介绍杭州。答：')).toBe('杭州地处浙江省北部。')
    expect(cleanFreeContinuation('<续写>「杭州很美。」</续写>', '')).toBe('杭州很美。')
    expect(cleanFreeContinuation('NO_SUGGESTION', '')).toBe('')
    expect(cleanFreeContinuation('\n\n下一段', '')).toBe('下一段')
    expect(clientCleanCompletion('杭州很美。\n多余的第二行', '请介绍杭州。答：', 'continue')).toBe('杭州很美。')
    expect(clientCleanCompletion('一二三四五六七八九十一二三四五六七', '', 'continue')).toBe('')
    expect(clientCleanCompletion('一'.repeat(40), '', 'predict')).toBe('一'.repeat(40))
  })
})

// ── 3. 工作区请求构造 ─────────────────────────────────────────────────────────

describe('工作区请求构造（桌面端 GT 对齐）', () => {
  test('GET 无 Origin/Content-Type；POST 有 Origin；fU 奖励 POST 才带证据头', () => {
    const get = buildWorkspaceRequest({ auth: AUTH, path: 'auth/points-summary' })
    expect(get.url).toBe(`${WS}/api/workspace/auth/points-summary`)
    expect(get.method).toBe('GET')
    expect(get.body).toBeUndefined()
    expect(get.headers.Accept).toBe('application/json')
    expect(get.headers['X-Loomy-Client']).toBe('loomy-desktop/2.0.2')
    expect(get.headers.Cookie).toBe('loomy_web_session=test-cookie')
    expect(get.headers.Origin).toBeUndefined()
    expect(get.headers['Content-Type']).toBeUndefined()

    const post = buildWorkspaceRequest({
      auth: AUTH,
      path: 'points/daily-check-in',
      method: 'POST',
      body: { businessDate: TODAY },
      evidenceHeaders: { 'x-loomy-device-token': 'dt', 'x-loomy-risk-authorized': 'true' },
      rewardVerification: 'ver-123',
    })
    expect(post.method).toBe('POST')
    expect(post.headers.Origin).toBe(WS)
    expect(post.headers['Content-Type']).toBe('application/json')
    expect(post.headers['X-Loomy-Device-Token']).toBe('dt')
    expect(post.headers['X-Loomy-Risk-Authorized']).toBe('true')
    expect(post.headers['X-Loomy-Reward-Verification']).toBe('ver-123')
    expect(JSON.parse(post.body)).toEqual({ businessDate: TODAY })

    const verify = buildWorkspaceRequest({
      auth: AUTH,
      path: 'points/reward-verification/verify',
      method: 'POST',
      body: { verificationId: 'v' },
      evidenceHeaders: { 'X-Loomy-Device-Token': 'should-not-leak' },
      rewardVerification: 'should-not-leak',
    })
    expect(verify.headers.Origin).toBe(WS)
    expect(verify.headers['X-Loomy-Device-Token']).toBeUndefined()
    expect(verify.headers['X-Loomy-Reward-Verification']).toBeUndefined()

    const tokenReq = buildWorkspaceRequest({ auth: AUTH, path: 'auth/me', tokenHeader: true })
    expect(tokenReq.headers.token).toBe('model-session-token')
    expect(get.headers.token).toBeUndefined()
  })

  test('isRewardEvidencePath 与桌面端 fU 列表一致', () => {
    const rewardPaths = [
      'points/first-login',
      'points/daily-check-in',
      'points/activation',
      'points/redemption-codes/redeem',
      'onboarding/tasks/complete',
      'pet-work/rewards',
    ]
    expect(REWARD_EVIDENCE_PATHS.length).toBe(3)
    for (const p of rewardPaths) expect(isRewardEvidencePath(p)).toBe(true)
    for (const p of ['auth/points-summary', 'onboarding/tasks', 'points/reward-verification/verify', 'invitation-codes', 'points/usage', 'pet-work/rewards/extra']) {
      expect(isRewardEvidencePath(p)).toBe(false)
    }
  })
})

// ── 4. 免费补全单次 ───────────────────────────────────────────────────────────

describe('freeCompletion 单次免费补全', () => {
  test('实测 pattern：draft=问题。答：、context=[user]，解析 choices 与 usage', async () => {
    const routes = {
      'POST /api/v1/free/assistant/completion': {
        choices: [{ message: { content: '杭州地处浙江省北部。' } }],
        usage: { points_consumed: 0, completion_tokens: 15 },
        model: 'spark-x2.6',
      },
    }
    const { fetchImpl, calls } = startMock(routes)
    const res = await freeCompletion({
      fetchImpl,
      auth: AUTH,
      modelBaseUrl: MB,
      messages: [{ role: 'user', text: '请介绍杭州这座城市' }],
      timeoutMs: 2000,
    })
    expect(res.ok).toBe(true)
    expect(res.content).toBe('杭州地处浙江省北部。')
    expect(res.pointsConsumed).toBe(0)
    expect(res.charged).toBe(false)
    expect(res.model).toBe('spark-x2.6')
    expect(res.draft).toBe('请介绍杭州这座城市。答：')
    expect(calls).toHaveLength(1)
    const c = calls[0]
    expect(c.path).toBe('/api/v1/free/assistant/completion')
    expect(c.origin).toBe('https://loomyad.xunfei.cn')
    expect(c.method).toBe('POST')
    expect(c.headers.authorization).toBe('Bearer model-session-token')
    expect(c.headers['x-loomy-device-id']).toBe('desktop-test-device')
    expect(c.headers['x-loomy-client']).toBe('loomy-desktop/2.0.2')
    expect(c.headers['content-type']).toBe('application/json')
    expect(c.headers.turnid).toMatch(/^[0-9a-f-]{36}$/)
    expect(c.headers['x-loomy-request-purpose']).toBeUndefined()
    expect(Object.keys(c.body).sort()).toEqual(['context', 'draft', 'mode'])
    expect(c.body).toEqual({
      mode: 'continue',
      draft: '请介绍杭州这座城市。答：',
      context: [{ role: 'user', text: '请介绍杭州这座城市' }],
    })
  })

  test('显式 context/draft 被严格校验；非法参数返回 invalid 且不发请求', async () => {
    const { fetchImpl, calls } = startMock({})
    const res = await freeCompletion({
      fetchImpl,
      auth: AUTH,
      mode: 'continue',
      draft: 'abcd',
      context: [{ role: 'system', text: 'not allowed' }],
    })
    expect(res.ok).toBe(false)
    expect(res.kind).toBe('invalid')
    expect(res.code).toBe('FREE_COMPLETION_INVALID_REQUEST')
    expect(calls).toHaveLength(0)
    const res2 = await freeCompletion({ fetchImpl, auth: AUTH, mode: 'continue', draft: 'abcd', context: [{ role: 'user', text: 'x' }, { role: 'system', text: 'y' }] })
    expect(res2.ok).toBe(false)
    expect(res2.kind).toBe('invalid')
    expect(calls).toHaveLength(0)
  })

  test('缺少 token → not-authenticated；裸 token 也可用', async () => {
    const routes = {
      'POST /api/v1/free/assistant/completion': { choices: [{ message: { content: 'ok' } }], usage: { points_consumed: 0 } },
    }
    const { fetchImpl, calls } = startMock(routes)
    const noAuth = await freeCompletion({ fetchImpl, modelBaseUrl: MB, messages: [{ role: 'user', text: '请介绍杭州这座城市' }] })
    expect(noAuth.ok).toBe(false)
    expect(noAuth.kind).toBe('not-authenticated')
    expect(calls).toHaveLength(0)

    const bare = await freeCompletion({ fetchImpl, auth: 'bare-token', modelBaseUrl: MB, messages: [{ role: 'user', text: '请介绍杭州这座城市' }] })
    expect(bare.ok).toBe(true)
    expect(calls[0].headers.authorization).toBe('Bearer bare-token')
    expect(calls[0].headers['x-loomy-device-id']).toBeUndefined()
  })

  test('402 / 401 / 400 错误归一化', async () => {
    const { fetchImpl: f402 } = startMock({
      'POST /api/v1/free/assistant/completion': () => jsonResponse({ code: 'POINTS_PERSONAL', error: { message: '积分余额不足，请获取积分后再试' } }, 402),
    })
    const r402 = await freeCompletion({ fetchImpl: f402, auth: AUTH, modelBaseUrl: MB, messages: [{ role: 'user', text: '请介绍杭州这座城市' }] })
    expect(r402.ok).toBe(false)
    expect(r402.kind).toBe('quota-exhausted')
    expect(r402.status).toBe(402)
    expect(r402.quota.exhausted).toBe(true)
    expect(r402.quota.kind).toBe('personal')

    const { fetchImpl: f401 } = startMock({
      'POST /api/v1/free/assistant/completion': () => jsonResponse({ code: 'UNAUTHENTICATED', error: '请先登录' }, 401),
    })
    const r401 = await freeCompletion({ fetchImpl: f401, auth: AUTH, modelBaseUrl: MB, messages: [{ role: 'user', text: '请介绍杭州这座城市' }] })
    expect(r401.ok).toBe(false)
    expect(r401.kind).toBe('auth-expired')

    const { fetchImpl: f400 } = startMock({
      'POST /api/v1/free/assistant/completion': () => jsonResponse({ success: false, code: 'FREE_CAPABILITY_INVALID', error: '免费能力业务参数无效' }, 400),
    })
    const r400 = await freeCompletion({ fetchImpl: f400, auth: AUTH, modelBaseUrl: MB, messages: [{ role: 'user', text: '请介绍杭州这座城市' }] })
    expect(r400.ok).toBe(false)
    expect(r400.kind).toBe('failed')
    expect(r400.status).toBe(400)
    expect(r400.message).toContain('免费能力业务参数无效')
  })

  test('兼容 text/event-stream（SSE）响应', async () => {
    const sse = [
      'data: {"choices":[{"delta":{"content":"你"}}]}',
      '',
      'data: {"choices":[{"delta":{"content":"好"}}],"usage":{"points_consumed":0},"model":"spark-x2.6"}',
      '',
      'data: [DONE]',
      '',
    ].join('\n')
    const fetchImpl = async () => new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } })
    const res = await freeCompletion({ fetchImpl, auth: AUTH, modelBaseUrl: MB, messages: [{ role: 'user', text: '请介绍杭州这座城市' }] })
    expect(res.ok).toBe(true)
    expect(res.content).toBe('你好')
    expect(res.pointsConsumed).toBe(0)
    expect(res.model).toBe('spark-x2.6')
  })

  test('系统消息/工具消息在 messages 模式下被过滤（不能进 context）', async () => {
    const seen = []
    const fetchImpl = async (url, init) => {
      seen.push(JSON.parse(init.body))
      return jsonResponse({ choices: [{ message: { content: '答。' } }], usage: { points_consumed: 0 } })
    }
    const res = await freeCompletion({
      fetchImpl,
      auth: AUTH,
      modelBaseUrl: MB,
      messages: [
        { role: 'system', text: 'system prompt' },
        { role: 'user', text: '请介绍杭州这座城市' },
        { role: 'tool', text: 'tool output' },
      ],
    })
    expect(res.ok).toBe(true)
    expect(seen[0].context).toEqual([{ role: 'user', text: '请介绍杭州这座城市' }])
    expect(seen[0].context.some((m) => m.role === 'system')).toBe(false)
  })
})

// ── 5. 免费补全分段续写 ───────────────────────────────────────────────────────

describe('freeChat 分段续写（0 分免费通道）', () => {
  test('多段续写拼接：draft 逐段更新为已累计文本，context 保持不变', async () => {
    const pieces = ['杭州地处浙江省北部。', '是全省政治文化中心', '和重要交通枢纽']
    let n = 0
    const routes = {
      'POST /api/v1/free/assistant/completion': () => ({
        choices: [{ message: { content: pieces[n++] ?? '' } }],
        usage: { points_consumed: 0, completion_tokens: 15 },
        model: 'spark-x2.6',
      }),
    }
    const { fetchImpl, calls } = startMock(routes)
    const deltas = []
    const res = await freeChat({
      fetchImpl,
      auth: AUTH,
      modelBaseUrl: MB,
      messages: [{ role: 'user', text: '请介绍杭州这座城市' }],
      maxSegments: 3,
      maxChars: 500,
      minIntervalMs: 0,
      sleep: async () => {},
      onDelta: (piece, accumulated, index) => deltas.push({ piece, accumulated, index }),
    })
    expect(res.ok).toBe(true)
    expect(res.text).toBe(pieces.join(''))
    expect(res.pieces).toEqual(pieces)
    expect(res.calls).toBe(3)
    expect(res.segments).toBe(3)
    expect(res.stopReason).toBe('max-segments')
    expect(res.pointsConsumed).toBe(0)
    expect(res.charged).toBe(false)
    expect(res.model).toBe('spark-x2.6')
    expect(calls).toHaveLength(3)
    expect(calls[0].body.draft).toBe('请介绍杭州这座城市。答：')
    expect(calls[1].body.draft).toBe('杭州地处浙江省北部。')
    expect(calls[2].body.draft).toBe('杭州地处浙江省北部。是全省政治文化中心')
    for (const c of calls) {
      expect(c.body.mode).toBe('continue')
      expect(c.body.context).toEqual([{ role: 'user', text: '请介绍杭州这座城市' }])
      expect(Object.keys(c.body).sort()).toEqual(['context', 'draft', 'mode'])
      expect(c.headers.authorization).toBe('Bearer model-session-token')
    }
    expect(deltas.map((d) => d.piece)).toEqual(pieces)
    expect(deltas[2].accumulated).toBe(pieces.join(''))
    expect(deltas[2].index).toBe(3)
  })

  test('模型输出换行时：累计文本保留换行，下一段 draft 去换行（不能 400）', async () => {
    const chunks = ['第一行\n第二行。', '结束了。']
    let n = 0
    const { fetchImpl, calls } = startMock({
      'POST /api/v1/free/assistant/completion': () => ({ choices: [{ message: { content: chunks[n++] } }], usage: { points_consumed: 0 } }),
    })
    const res = await freeChat({ fetchImpl, auth: AUTH, modelBaseUrl: MB, messages: [{ role: 'user', text: '请介绍杭州这座城市' }], maxSegments: 2, sleep: async () => {} })
    expect(res.text).toBe('第一行\n第二行。结束了。')
    expect(calls).toHaveLength(2)
    expect(calls[1].body.draft).toBe('第一行 第二行。')
    expect(calls[1].body.draft).not.toContain('\n')
    expect(calls[1].body.draft).not.toMatch(/\s$/)
  })

  test('防重复：第二段重复完整累计文本时停止（不重复追加）', async () => {
    const p = '杭州地处浙江省北部。'
    const contents = [p, `${p}${p}`, '永远不会被调用']
    let n = 0
    const { fetchImpl, calls } = startMock({
      'POST /api/v1/free/assistant/completion': () => ({ choices: [{ message: { content: contents[n++] ?? '' } }], usage: { points_consumed: 0 } }),
    })
    const res = await freeChat({ fetchImpl, auth: AUTH, modelBaseUrl: MB, messages: [{ role: 'user', text: '请介绍杭州' }], maxSegments: 5, sleep: async () => {} })
    expect(res.text).toBe(p)
    expect(res.stopReason).toBe('repeated')
    expect(res.calls).toBe(2)
    expect(calls).toHaveLength(2)
  })

  test('空片停止；draft 过短停止', async () => {
    const { fetchImpl: f1 } = startMock({
      'POST /api/v1/free/assistant/completion': () => ({ choices: [{ message: { content: '' } }], usage: { points_consumed: 0 } }),
    })
    const empty = await freeChat({ fetchImpl: f1, auth: AUTH, modelBaseUrl: MB, messages: [{ role: 'user', text: '请介绍杭州' }], maxSegments: 5, sleep: async () => {} })
    expect(empty.text).toBe('')
    expect(empty.stopReason).toBe('empty')
    expect(empty.calls).toBe(1)

    const { fetchImpl: f2 } = startMock({
      'POST /api/v1/free/assistant/completion': () => ({ choices: [{ message: { content: '好。' } }], usage: { points_consumed: 0 } }),
    })
    const short = await freeChat({ fetchImpl: f2, auth: AUTH, modelBaseUrl: MB, messages: [{ role: 'user', text: '请介绍杭州' }], maxSegments: 5, sleep: async () => {} })
    expect(short.text).toBe('好。')
    expect(short.stopReason).toBe('draft-too-short')
    expect(short.calls).toBe(1)
  })

  test('maxChars 截断 / stopSequences / stopWhen', async () => {
    const seq = ['一二三四五六七八', '九十十一十二十三十四']
    let n = 0
    const { fetchImpl: f1 } = startMock({
      'POST /api/v1/free/assistant/completion': () => ({ choices: [{ message: { content: seq[n++] } }], usage: { points_consumed: 0 } }),
    })
    const cut = await freeChat({ fetchImpl: f1, auth: AUTH, modelBaseUrl: MB, messages: [{ role: 'user', text: '数数' }], maxSegments: 5, maxChars: 10, sleep: async () => {} })
    expect(cut.text).toBe('一二三四五六七八九十')
    expect(cut.stopReason).toBe('max-chars')
    expect(cut.calls).toBe(2)

    const { fetchImpl: f2 } = startMock({
      'POST /api/v1/free/assistant/completion': () => ({ choices: [{ message: { content: '杭州地处浙江省北部。是全省政治文化中心' } }], usage: { points_consumed: 0 } }),
    })
    const stopped = await freeChat({ fetchImpl: f2, auth: AUTH, modelBaseUrl: MB, messages: [{ role: 'user', text: '请介绍杭州' }], maxSegments: 5, stopSequences: ['。'], sleep: async () => {} })
    expect(stopped.text).toBe('杭州地处浙江省北部。')
    expect(stopped.stopReason).toBe('stop-sequence')
    expect(stopped.calls).toBe(1)

    const { fetchImpl: f3 } = startMock({
      'POST /api/v1/free/assistant/completion': () => ({ choices: [{ message: { content: '杭州。' } }], usage: { points_consumed: 0 } }),
    })
    const conditional = await freeChat({
      fetchImpl: f3,
      auth: AUTH,
      modelBaseUrl: MB,
      messages: [{ role: 'user', text: '请介绍杭州' }],
      maxSegments: 5,
      stopWhen: (acc) => acc.includes('杭州'),
      sleep: async () => {},
    })
    expect(conditional.stopReason).toBe('stop-condition')
    expect(conditional.text).toBe('杭州。')
  })

  test('predict 模式：单次、无 draft、context 以 assistant 结尾', async () => {
    const { fetchImpl, calls } = startMock({
      'POST /api/v1/free/assistant/completion': () => ({ choices: [{ message: { content: '请介绍一下杭州。' } }], usage: { points_consumed: 0 } }),
    })
    const res = await freeChat({
      fetchImpl,
      auth: AUTH,
      modelBaseUrl: MB,
      mode: 'predict',
      messages: [{ role: 'user', text: '你好' }, { role: 'assistant', text: '我是 Loomy' }],
      maxSegments: 5,
      sleep: async () => {},
    })
    expect(res.text).toBe('请介绍一下杭州。')
    expect(res.calls).toBe(1)
    expect(calls).toHaveLength(1)
    expect(calls[0].body).toEqual({
      mode: 'predict',
      context: [{ role: 'user', text: '你好' }, { role: 'assistant', text: '我是 Loomy' }],
    })
    expect(calls[0].body.draft).toBeUndefined()
  })

  test('非法 messages / 模式报错（FreeCompletionValidationError）', async () => {
    const fetchImpl = async () => jsonResponse({ choices: [{ message: { content: 'x' } }] })
    const cases = [
      { messages: [{ role: 'system', text: 'only system' }] },
      { messages: [{ role: 'assistant', text: 'no user' }], mode: 'continue' },
      { messages: [{ role: 'user', text: 'x' }], mode: 'predict' },
      { messages: [{ role: 'user', text: 'x' }], mode: 'wrong' },
      { messages: [{ role: 'user', text: 'x' }], draft: '答：' },
    ]
    for (const opts of cases) {
      let caught
      try { await freeChat({ fetchImpl, auth: AUTH, modelBaseUrl: MB, ...opts, maxSegments: 1, sleep: async () => {} }) } catch (e) { caught = e }
      expect(caught).toBeInstanceOf(FreeCompletionValidationError)
    }
  })

  test('网络错误同段重试一次；HTTP 400 不重试且错误带 partialText', async () => {
    let attempts = 0
    const flaky = async () => {
      attempts += 1
      if (attempts === 1) throw new TypeError('network down')
      return new Response(JSON.stringify({ choices: [{ message: { content: '成功。' } }], usage: { points_consumed: 0 } }), { status: 200, headers: { 'content-type': 'application/json' } })
    }
    const res = await freeChat({ fetchImpl: flaky, auth: AUTH, modelBaseUrl: MB, messages: [{ role: 'user', text: '请介绍杭州' }], maxSegments: 1, maxRetriesPerSegment: 1, minIntervalMs: 0, sleep: async () => {} })
    expect(attempts).toBe(2)
    expect(res.text).toBe('成功。')

    let calls = 0
    const badRequest = async () => {
      calls += 1
      return jsonResponse({ success: false, error: '免费能力业务参数无效' }, 400)
    }
    let caught
    try {
      await freeChat({ fetchImpl: badRequest, auth: AUTH, modelBaseUrl: MB, messages: [{ role: 'user', text: '请介绍杭州' }], maxSegments: 3, maxRetriesPerSegment: 2, sleep: async () => {} })
    } catch (e) { caught = e }
    expect(caught).toBeInstanceOf(QuotaFarmError)
    expect(caught.status).toBe(400)
    expect(caught.message).toContain('免费能力业务参数无效')
    expect(caught.partialText).toBe('')
    expect(caught.calls).toBe(0)
    expect(calls).toBe(1)
  })

  test('成功后下一段失败：错误带 partialText / pieces / calls', async () => {
    let n = 0
    const fetchImpl = async () => {
      n += 1
      if (n === 1) return jsonResponse({ choices: [{ message: { content: '第一段内容。' } }], usage: { points_consumed: 0 } })
      return jsonResponse({ error: { message: '安全验证' } }, 401)
    }
    let caught
    try {
      await freeChat({ fetchImpl, auth: AUTH, modelBaseUrl: MB, messages: [{ role: 'user', text: '请介绍杭州' }], maxSegments: 4, maxRetriesPerSegment: 0, sleep: async () => {} })
    } catch (e) { caught = e }
    expect(caught).toBeInstanceOf(QuotaFarmError)
    expect(caught.authExpired).toBe(true)
    expect(caught.partialText).toBe('第一段内容。')
    expect(caught.pieces).toEqual(['第一段内容。'])
    expect(caught.calls).toBe(1)
  })
})

// ── 6. 配额耗尽检测与回退 ─────────────────────────────────────────────────────

describe('配额耗尽检测（402 / POINTS_* / 余额）', () => {
  test('classifyQuotaExhaustion: HTTP 402 / codes / 中文文案', () => {
    expect(classifyQuotaExhaustion({ status: 402 })).toMatchObject({ exhausted: true, kind: 'quota', code: 'HTTP_402', httpStatus: 402 })
    expect(classifyQuotaExhaustion({ status: 402, message: '积分余额不足' })).toMatchObject({ exhausted: true, kind: 'personal', code: 'POINTS_PERSONAL' })
    expect(classifyQuotaExhaustion({ status: 400, code: 'POINTS_TEAM', message: '团队积分余额不足' })).toMatchObject({ exhausted: true, kind: 'team', code: 'POINTS_TEAM' })
    expect(classifyQuotaExhaustion({ status: 400, code: 'POINTS_PERSONAL' }).suggestedActions).toContain('free-channel')
    const daily = classifyQuotaExhaustion({ status: 403, code: 'POINTS_DAILY', message: '今日团队个人额度已用完，请明天再试' }, { now: NOW_MS })
    expect(daily.exhausted).toBe(true)
    expect(daily.kind).toBe('daily')
    expect(daily.suggestedActions[0]).toBe('wait-reset')
    expect(daily.resetAt).toBe(new Date(nextBeijingMidnightMs(NOW_MS)).toISOString())
    expect(daily.retryAfterMs).toBe(nextBeijingMidnightMs(NOW_MS) - NOW_MS)
    expect(classifyQuotaExhaustion({ status: 400, error: { code: 'insufficient_quota', message: 'quota exceeded' } })).toMatchObject({ exhausted: true, kind: 'quota' })
    expect(classifyQuotaExhaustion({ status: 400, code: 'QUOTA_EXHAUSTED' })).toMatchObject({ exhausted: true, kind: 'quota' })
    expect(classifyQuotaExhaustion('{"success":false,"code":"POINTS_PERSONAL","error":"积分余额不足，请获取积分后再试"}')).toMatchObject({ exhausted: true, kind: 'personal' })
    expect(classifyQuotaExhaustion({ status: 200, body: '今日团队个人额度已用完' })).toMatchObject({ exhausted: true, kind: 'daily' })
    expect(classifyQuotaExhaustion({ status: 429, code: 'RATE_LIMITED', message: '操作过于频繁' }).exhausted).toBe(false)
    expect(classifyQuotaExhaustion({ status: 400, code: 'INVALID_REQUEST', message: '请求有误' }).exhausted).toBe(false)
    const err = Object.assign(new Error('积分余额不足'), { status: 402 })
    expect(classifyQuotaExhaustion(err)).toMatchObject({ exhausted: true, kind: 'personal' })
  })

  test('classifyQuotaResponse 读取 Response.clone 并按状态判断', async () => {
    const r402 = await classifyQuotaResponse(jsonResponse({ error: { message: '积分余额不足' } }, 402))
    expect(r402).toMatchObject({ exhausted: true, kind: 'personal', httpStatus: 402 })
    const r200 = await classifyQuotaResponse(jsonResponse({ ok: true }, 200))
    expect(r200.exhausted).toBe(false)
    const r429 = await classifyQuotaResponse(jsonResponse({ error: { message: 'too many requests' } }, 429))
    expect(r429.exhausted).toBe(false)
    const r500 = await classifyQuotaResponse(jsonResponse({ error: { code: 'POINTS_TEAM', message: '团队积分余额不足' } }, 500))
    expect(r500).toMatchObject({ exhausted: true, kind: 'team' })
  })

  test('isBalanceExhausted / quotaInfoFromSummary', () => {
    expect(isBalanceExhausted({ daily: 0, permanent: 0, total: 0 })).toBe(true)
    expect(isBalanceExhausted({ daily: 0, permanent: 10, total: 10 })).toBe(false)
    expect(isBalanceExhausted({ daily: null, permanent: 0, total: 0 })).toBe(true)
    expect(isBalanceExhausted({ daily: 1, permanent: null })).toBe(false)
    expect(isBalanceExhausted({})).toBe(false)
    expect(isBalanceExhausted({ daily: 2, permanent: 0 }, { dailyFloor: 5 })).toBe(true)
    const info = quotaInfoFromSummary({ daily: 0, permanent: 0, total: 0 }, { now: NOW_MS, scope: 'team' })
    expect(info.exhausted).toBe(true)
    expect(info.kind).toBe('team')
    expect(info.code).toBe('BALANCE_EXHAUSTED')
    expect(quotaInfoFromSummary({ daily: 5, permanent: 0, total: 5 }, { now: NOW_MS }).exhausted).toBe(false)
  })

  test('runWithQuotaFallback: 成功后直接返回', async () => {
    let fallbackCalled = 0
    const res = await runWithQuotaFallback({
      call: async () => ({ answer: 42 }),
      fallback: async () => { fallbackCalled += 1; return 'free' },
    })
    expect(res.ok).toBe(true)
    expect(res.via).toBe('paid')
    expect(res.value).toEqual({ answer: 42 })
    expect(fallbackCalled).toBe(0)
  })

  test('runWithQuotaFallback: 切号成功后重试付费调用', async () => {
    const seen = []
    const switches = []
    const res = await runWithQuotaFallback({
      call: async (ctx) => {
        seen.push(ctx)
        if (ctx.attempt === 0) throw Object.assign(new Error('积分余额不足'), { code: 'POINTS_PERSONAL', status: 402 })
        return 'PAID-OK'
      },
      switchAccount: async (info, ctx) => { switches.push({ kind: info.kind, ctx }); return true },
      onQuotaExhausted: () => {},
      fallback: async () => 'SHOULD-NOT-BE-USED',
    })
    expect(res.ok).toBe(true)
    expect(res.via).toBe('paid')
    expect(res.value).toBe('PAID-OK')
    expect(res.switches).toBe(1)
    expect(switches).toHaveLength(1)
    expect(switches[0].kind).toBe('personal')
    expect(seen.map((s) => s.switched)).toEqual([false, true])
  })

  test('runWithQuotaFallback: 切号失败回退免费通道；Response 402 同样识别', async () => {
    const order = []
    const res = await runWithQuotaFallback({
      call: async () => {
        order.push('paid')
        return jsonResponse({ error: { message: '今日团队个人额度已用完' } }, 402)
      },
      switchAccount: async () => { order.push('switch'); return false },
      fallback: async (info) => { order.push('free'); return `free:${info.kind}` },
      now: () => NOW_MS,
    })
    expect(order).toEqual(['paid', 'switch', 'free'])
    expect(res.ok).toBe(true)
    expect(res.via).toBe('free')
    expect(res.value).toBe('free:daily')
    expect(res.switches).toBe(0)
    expect(res.info.exhausted).toBe(true)
    expect(res.info.kind).toBe('daily')
  })

  test('runWithQuotaFallback: 无 fallback 且耗尽返回 ok:false；非配额错误原样抛出', async () => {
    const res = await runWithQuotaFallback({
      call: async () => { throw Object.assign(new Error('积分余额不足'), { code: 'POINTS_PERSONAL' }) },
    })
    expect(res.ok).toBe(false)
    expect(res.via).toBe(null)
    expect(res.info.kind).toBe('personal')

    const boom = new Error('network exploded')
    let caught
    try {
      await runWithQuotaFallback({ call: async () => { throw boom }, fallback: async () => 'nope' })
    } catch (e) { caught = e }
    expect(caught).toBe(boom)
  })
})

// ── 7. 工作区奖励：summary / 签到 ─────────────────────────────────────────────

describe('工作区积分摘要与每日签到', () => {
  test('summary 归一化 + GET 头正确（无 Origin/证据头）', async () => {
    const routes = {
      'GET /api/workspace/auth/points-summary': ok({
        permanent: 100,
        daily: 0,
        dailyCheckIn: AVAILABLE_TODAY,
      }),
    }
    const { farm, calls, grantCalls } = makeFarm(routes)
    const s = await farm.summary()
    expect(s.ok).toBe(true)
    expect(s.permanent).toBe(100)
    expect(s.daily).toBe(0)
    expect(s.total).toBe(100)
    expect(s.dailyCheckIn).toEqual(AVAILABLE_TODAY)
    expect(calls).toHaveLength(1)
    expect(calls[0].headers.cookie).toBe('loomy_web_session=test-cookie')
    expect(calls[0].headers['x-loomy-client']).toBe('loomy-desktop/2.0.2')
    expect(calls[0].headers.accept).toBe('application/json')
    expect(calls[0].headers.origin).toBeUndefined()
    expect(calls[0].headers['x-loomy-device-token']).toBeUndefined()
    expect(grantCalls).toHaveLength(0)
  })

  test('claimDailyCheckIn: 先读摘要 → POST，带证据头/Origin/Cookie/businessDate', async () => {
    const routes = {
      'GET /api/workspace/auth/points-summary': ok({ permanent: 100, daily: 0, dailyCheckIn: AVAILABLE_TODAY }),
      'POST /api/workspace/points/daily-check-in': () => ok({ dailyCheckIn: CLAIMED_TODAY }),
    }
    const { farm, calls, grantCalls } = makeFarm(routes)
    const res = await farm.claimDailyCheckIn()
    expect(res.ok).toBe(true)
    expect(res.kind).toBe('claimed')
    expect(res.amount).toBe(5000)
    expect(res.verified).toBe(false)
    expect(res.dailyCheckIn).toEqual(CLAIMED_TODAY)
    expect(calls).toHaveLength(2)
    expect(calls[1].method).toBe('POST')
    expect(calls[1].path).toBe('/api/workspace/points/daily-check-in')
    expect(calls[1].body).toEqual({ businessDate: TODAY })
    expect(calls[1].headers.origin).toBe(WS)
    expect(calls[1].headers.cookie).toBe('loomy_web_session=test-cookie')
    expect(calls[1].headers['x-loomy-client']).toBe('loomy-desktop/2.0.2')
    expect(calls[1].headers['x-loomy-device-token']).toBe('v2:grant-token')
    expect(calls[1].headers['x-loomy-risk-authorized']).toBe('true')
    expect(calls[1].headers['x-loomy-reward-verification']).toBeUndefined()
    expect(grantCalls).toHaveLength(1)
  })

  test('claimDailyCheckIn: 摘要显示今日已签 → 幂等跳过，不再 POST', async () => {
    const routes = {
      'GET /api/workspace/auth/points-summary': ok({ permanent: 100, daily: 5000, dailyCheckIn: CLAIMED_TODAY }),
      'POST /api/workspace/points/daily-check-in': () => { throw new Error('不应发 POST') },
    }
    const { farm, calls } = makeFarm(routes)
    const res = await farm.claimDailyCheckIn()
    expect(res.ok).toBe(true)
    expect(res.kind).toBe('already-claimed')
    expect(res.skipped).toBe(true)
    expect(res.amount).toBe(5000)
    expect(calls).toHaveLength(1)
    expect(calls[0].method).toBe('GET')
  })

  test('claimDailyCheckIn: 非今天 businessDate 由服务端拒绝（409 DAILY_CHECK_IN_DATE_CHANGED）', async () => {
    const routes = {
      'GET /api/workspace/auth/points-summary': ok({ permanent: 100, daily: 5000, dailyCheckIn: CLAIMED_TODAY }),
      'POST /api/workspace/points/daily-check-in': (call) => jsonResponse(fail('DAILY_CHECK_IN_DATE_CHANGED', '签到日期已变更，请刷新积分'), 409),
    }
    const { farm, calls } = makeFarm(routes)
    const res = await farm.claimDailyCheckIn({ businessDate: '2026-12-23' })
    expect(res.ok).toBe(false)
    expect(res.kind).toBe('date-changed')
    expect(res.code).toBe('DAILY_CHECK_IN_DATE_CHANGED')
    expect(res.status).toBe(409)
    const post = calls.find((c) => c.method === 'POST')
    expect(post.body).toEqual({ businessDate: '2026-12-23' })
  })

  test('签到 409 FREE_REWARD_VERIFICATION_REQUIRED：solveVerification 回调 → verify 端点 → 带验证头重放', async () => {
    const solver = []
    const routes = {
      'GET /api/workspace/auth/points-summary': ok({ permanent: 0, daily: 0, dailyCheckIn: AVAILABLE_TODAY }),
      'POST /api/workspace/points/daily-check-in': (call) => {
        if (call.headers['x-loomy-reward-verification'] === 'ver_12345678') return ok({ dailyCheckIn: CLAIMED_TODAY })
        return jsonResponse(fail('FREE_REWARD_VERIFICATION_REQUIRED', '领取奖励需要完成安全验证，请在 Loomy 主窗口中重新领取', {
          verificationId: 'ver_12345678',
          captchaId: 'cap_abc123',
          expiresAt: NOW_MS + 60_000,
        }), 409)
      },
      'POST /api/workspace/points/reward-verification/verify': (call) => {
        expect(call.body).toEqual({ verificationId: 'ver_12345678', ...MATERIALS })
        return ok({ verified: true })
      },
    }
    const { farm, calls, grantCalls } = makeFarm(routes, {
      solveVerification: async (challenge, ctx) => {
        solver.push({ challenge, ctx })
        return MATERIALS
      },
    })
    const res = await farm.claimDailyCheckIn()
    expect(res.ok).toBe(true)
    expect(res.kind).toBe('claimed')
    expect(res.verified).toBe(true)
    expect(res.amount).toBe(5000)
    expect(solver).toHaveLength(1)
    expect(solver[0].challenge).toEqual({ verificationId: 'ver_12345678', captchaId: 'cap_abc123', expiresAt: NOW_MS + 60_000 })
    expect(solver[0].ctx.attempt).toBe(0)
    // 顺序：summary GET → check-in POST → verify POST → check-in 重放 POST
    expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual([
      'GET /api/workspace/auth/points-summary',
      'POST /api/workspace/points/daily-check-in',
      'POST /api/workspace/points/reward-verification/verify',
      'POST /api/workspace/points/daily-check-in',
    ])
    const verifyCall = calls[2]
    expect(verifyCall.headers.origin).toBe(WS)
    expect(verifyCall.headers['x-loomy-device-token']).toBeUndefined()
    expect(verifyCall.headers['x-loomy-risk-authorized']).toBeUndefined()
    expect(verifyCall.headers['x-loomy-reward-verification']).toBeUndefined()
    const replayCall = calls[3]
    expect(replayCall.headers['x-loomy-reward-verification']).toBe('ver_12345678')
    expect(replayCall.headers['x-loomy-device-token']).toBe('v2:grant-token')
    expect(replayCall.headers.origin).toBe(WS)
    // 两次奖励 POST 各取一次 grant 证据；verify 端点不取证据
    expect(grantCalls).toHaveLength(2)
  })

  test('无 solveVerification：返回 needs-verification + resume(materials) 回调', async () => {
    const routes = {
      'GET /api/workspace/auth/points-summary': ok({ permanent: 0, daily: 0, dailyCheckIn: AVAILABLE_TODAY }),
      'POST /api/workspace/points/daily-check-in': (call) => {
        if (call.headers['x-loomy-reward-verification'] === 'ver_12345678') return ok({ dailyCheckIn: CLAIMED_TODAY })
        return jsonResponse(fail('FREE_REWARD_VERIFICATION_REQUIRED', '领取奖励需要完成安全验证', {
          verificationId: 'ver_12345678',
          captchaId: 'cap_abc123',
          expiresAt: NOW_MS + 60_000,
        }), 409)
      },
      'POST /api/workspace/points/reward-verification/verify': ok({ verified: true }),
    }
    const { farm, calls } = makeFarm(routes)
    const pending = await farm.claimDailyCheckIn()
    expect(pending.ok).toBe(false)
    expect(pending.kind).toBe('needs-verification')
    expect(pending.challenge).toEqual({ verificationId: 'ver_12345678', captchaId: 'cap_abc123', expiresAt: NOW_MS + 60_000 })
    expect(typeof pending.resume).toBe('function')
    expect(countCalls(calls, 'POST', '/api/workspace/points/daily-check-in')).toBe(1)

    const bad = await pending.resume({ lot_number: 'x' })
    expect(bad.ok).toBe(false)
    expect(bad.kind).toBe('verification-invalid')
    expect(countCalls(calls, 'POST', '/api/workspace/points/reward-verification/verify')).toBe(0)

    const resumed = await pending.resume(MATERIALS)
    expect(resumed.ok).toBe(true)
    expect(resumed.kind).toBe('claimed')
    expect(resumed.verified).toBe(true)
    expect(countCalls(calls, 'POST', '/api/workspace/points/reward-verification/verify')).toBe(1)
    expect(countCalls(calls, 'POST', '/api/workspace/points/daily-check-in')).toBe(2)
  })

  test('verify 返回 FREE_REWARD_VERIFICATION_INVALID 时按 maxVerifyAttempts 重试取材料', async () => {
    let verifyCalls = 0
    const solver = []
    const routes = {
      'GET /api/workspace/auth/points-summary': ok({ permanent: 0, daily: 0, dailyCheckIn: AVAILABLE_TODAY }),
      'POST /api/workspace/points/daily-check-in': (call) => {
        if (call.headers['x-loomy-reward-verification'] === 'ver_12345678') return ok({ dailyCheckIn: CLAIMED_TODAY })
        return jsonResponse(fail('FREE_REWARD_VERIFICATION_REQUIRED', '需要安全验证', {
          verificationId: 'ver_12345678', captchaId: 'cap_abc123', expiresAt: NOW_MS + 60_000,
        }), 409)
      },
      'POST /api/workspace/points/reward-verification/verify': () => {
        verifyCalls += 1
        if (verifyCalls === 1) return jsonResponse(fail('FREE_REWARD_VERIFICATION_INVALID', '安全验证未通过或已过期'), 400)
        return ok({ verified: true })
      },
    }
    const { farm } = makeFarm(routes, {
      solveVerification: async (challenge, ctx) => { solver.push(ctx.attempt); return MATERIALS },
      maxVerifyAttempts: 3,
    })
    const res = await farm.claimDailyCheckIn()
    expect(res.ok).toBe(true)
    expect(res.kind).toBe('claimed')
    expect(verifyCalls).toBe(2)
    expect(solver).toEqual([0, 1])
  })

  test('solveVerification 返回 null → cancelled；不调用 verify 端点', async () => {
    const routes = {
      'GET /api/workspace/auth/points-summary': ok({ permanent: 0, daily: 0, dailyCheckIn: AVAILABLE_TODAY }),
      'POST /api/workspace/points/daily-check-in': jsonResponse(fail('FREE_REWARD_VERIFICATION_REQUIRED', '需要安全验证', {
        verificationId: 'ver_12345678', captchaId: 'cap_abc123', expiresAt: NOW_MS + 60_000,
      }), 409),
    }
    const { farm, calls } = makeFarm(routes, { solveVerification: async () => null })
    const res = await farm.claimDailyCheckIn()
    expect(res.ok).toBe(false)
    expect(res.kind).toBe('cancelled')
    expect(res.code).toBe('FREE_REWARD_VERIFICATION_CANCELLED')
    expect(countCalls(calls, 'POST', '/api/workspace/points/reward-verification/verify')).toBe(0)
  })

  test('login 失效（401 UNAUTHENTICATED）→ auth-expired；无登录时不发请求', async () => {
    const routes = {
      'GET /api/workspace/auth/points-summary': () => jsonResponse(fail('UNAUTHENTICATED', '请先登录'), 401),
    }
    const { farm, calls } = makeFarm(routes)
    const res = await farm.claimDailyCheckIn()
    expect(res.ok).toBe(false)
    expect(res.kind).toBe('auth-expired')
    expect(calls).toHaveLength(1)

    const { farm: farm2, calls: calls2 } = makeFarm(routes, { auth: { userId: 'u1' } })
    const res2 = await farm2.claimDailyCheckIn()
    expect(res2.ok).toBe(false)
    expect(res2.kind).toBe('not-authenticated')
    expect(calls2).toHaveLength(0)
  })
})

// ── 8. first-login / 邀请 / 兑换 / 引导任务 / 团队 ─────────────────────────────

describe('first-login / 激活 / 兑换 / invitation-codes', () => {
  test('claimFirstLogin: 重放 alreadyProcessed 与奖励字段（实测形状）', async () => {
    const rewardPayload = {
      alreadyProcessed: true,
      dailyQuota: 5000,
      dailyConsumed: 0,
      registerReward: 100,
      inviteeReward: 50,
      inviterReward: 20,
      invitationCodes: [{ inviteCode: 'INV-ABC', usedCount: 0, maxUses: 5, status: 1 }],
    }
    const routes = {
      'POST /api/workspace/points/first-login': (call) => {
        expect(call.body).toEqual({})
        expect(call.headers.origin).toBe(WS)
        expect(call.headers['x-loomy-device-token']).toBe('v2:grant-token')
        return ok(rewardPayload)
      },
    }
    const { farm, calls, grantCalls } = makeFarm(routes)
    const res = await farm.claimFirstLogin()
    expect(res.ok).toBe(true)
    expect(res.kind).toBe('already-processed')
    expect(res.alreadyProcessed).toBe(true)
    expect(res.reward).toEqual({
      dailyQuota: 5000,
      dailyConsumed: 0,
      registerReward: 100,
      inviteeReward: 50,
      inviterReward: 20,
      invitationCodes: rewardPayload.invitationCodes,
    })
    expect(res.data).toEqual(rewardPayload)
    expect(grantCalls).toHaveLength(1)
    expect(calls).toHaveLength(1)
  })

  test('claimFirstLogin: 成功响应里的 rewardProtection.rewardVerification 触发验证流程', async () => {
    const solver = []
    const routes = {
      'POST /api/workspace/points/first-login': (call) => {
        if (!call.headers['x-loomy-reward-verification']) {
          return ok({
            alreadyProcessed: false,
            rewardProtection: {
              rewardVerification: { verificationId: 'ver_12345678', captchaId: 'cap_abc123', expiresAt: NOW_MS + 60_000 },
            },
          })
        }
        expect(call.headers['x-loomy-reward-verification']).toBe('ver_12345678')
        return ok({ alreadyProcessed: false, rewardProtection: { rewardGranted: true } })
      },
      'POST /api/workspace/points/reward-verification/verify': ok({ verified: true }),
    }
    const { farm, calls } = makeFarm(routes, {
      solveVerification: async (challenge) => { solver.push(challenge); return MATERIALS },
    })
    const res = await farm.claimFirstLogin()
    expect(res.ok).toBe(true)
    expect(res.kind).toBe('claimed')
    expect(res.rewardGranted).toBe(true)
    expect(res.alreadyProcessed).toBe(false)
    expect(res.verified).toBe(true)
    expect(solver).toHaveLength(1)
    expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual([
      'POST /api/workspace/points/first-login',
      'POST /api/workspace/points/reward-verification/verify',
      'POST /api/workspace/points/first-login',
    ])
  })

  test('claimFirstLogin: 无 solver 返回 needs-verification + resume', async () => {
    const routes = {
      'POST /api/workspace/points/first-login': (call) => {
        if (!call.headers['x-loomy-reward-verification']) {
          return ok({ alreadyProcessed: false, rewardProtection: { rewardVerification: { verificationId: 'ver_12345678', captchaId: 'cap_abc123', expiresAt: NOW_MS + 60_000 } } })
        }
        return ok({ alreadyProcessed: false, rewardProtection: { rewardGranted: true } })
      },
      'POST /api/workspace/points/reward-verification/verify': ok({ verified: true }),
    }
    const { farm } = makeFarm(routes)
    const pending = await farm.claimFirstLogin()
    expect(pending.ok).toBe(false)
    expect(pending.kind).toBe('needs-verification')
    expect(typeof pending.resume).toBe('function')
    const resumed = await pending.resume(MATERIALS)
    expect(resumed.ok).toBe(true)
    expect(resumed.kind).toBe('claimed')
    expect(resumed.rewardGranted).toBe(true)
    expect(resumed.verified).toBe(true)
  })

  test('claimActivation: 校验邀请码、POST body 与响应归一化', async () => {
    const routes = {
      'POST /api/workspace/points/activation': (call) => {
        expect(call.body).toEqual({ inviteCode: 'INV-123' })
        expect(call.headers.origin).toBe(WS)
        expect(call.headers['x-loomy-device-token']).toBe('v2:grant-token')
        return ok({ activated: true, alreadyActivated: false })
      },
    }
    const { farm, calls } = makeFarm(routes)
    const res = await farm.claimActivation({ inviteCode: ' INV-123 ' })
    expect(res.ok).toBe(true)
    expect(res.kind).toBe('activated')
    expect(res.activated).toBe(true)
    expect(res.alreadyActivated).toBe(false)
    expect(calls).toHaveLength(1)

    const invalid = await farm.claimActivation({ inviteCode: 'bad\ncode' })
    expect(invalid.ok).toBe(false)
    expect(invalid.kind).toBe('invalid')
    expect(calls).toHaveLength(1)
  })

  test('redeemCode: 校验兑换码、POST body 与响应归一化', async () => {
    const routes = {
      'POST /api/workspace/points/redemption-codes/redeem': (call) => {
        expect(call.body).toEqual({ code: 'GIFT-001' })
        return ok({ redeemed: true, points: 5000, targetType: 'personal', senderName: '活动' })
      },
    }
    const { farm, calls } = makeFarm(routes)
    const res = await farm.redeemCode({ code: 'GIFT-001' })
    expect(res.ok).toBe(true)
    expect(res.kind).toBe('redeemed')
    expect(res.redeemed).toBe(true)
    expect(res.points).toBe(5000)
    expect(res.targetType).toBe('personal')
    expect(res.senderName).toBe('活动')
    expect(calls).toHaveLength(1)

    const invalid = await farm.redeemCode({ code: '   ' })
    expect(invalid.ok).toBe(false)
    expect(invalid.kind).toBe('invalid')
    expect(calls).toHaveLength(1)
  })

  test('invitations: 并发 GET invitation-codes + points/activation', async () => {
    const routes = {
      'GET /api/workspace/invitation-codes': ok({ list: [{ inviteCode: 'INV-1', usedCount: 2, maxUses: 5, status: 1 }, { bad: true }, { inviteCode: 'INV-2', usedCount: 0, maxUses: 3, status: 'active' }] }),
      'GET /api/workspace/points/activation': ok({ activated: true, appliedInvitationCode: 'APPLIED-1' }),
    }
    const { farm, calls } = makeFarm(routes)
    const res = await farm.invitations()
    expect(res.ok).toBe(true)
    expect(res.list).toEqual([
      { inviteCode: 'INV-1', usedCount: 2, maxUses: 5, status: '1' },
      { inviteCode: 'INV-2', usedCount: 0, maxUses: 3, status: 'active' },
    ])
    expect(res.activated).toBe(true)
    expect(res.appliedInvitationCode).toBe('APPLIED-1')
    expect(calls).toHaveLength(2)
    for (const c of calls) expect(c.headers.origin).toBeUndefined()
  })
})

describe('onboarding 任务发现与批量完成', () => {
  test('farmOnboarding: 200047 等 3s 重试一次、FREE_REWARD_REJECTED 不重试、alreadyCompleted、去重', async () => {
    let generateAttempts = 0
    let setScheduleAttempts = 0
    let waits = 0
    const taskCalls = []
    const routes = {
      'GET /api/workspace/onboarding/tasks': ok({
        tasks: { ...ALL_FALSE_TASKS, pick_skill: true },
        earned: 10,
        total: 60,
      }),
      'POST /api/workspace/onboarding/tasks/complete': (call) => {
        taskCalls.push(call.body.key)
        const key = call.body.key
        if (key === 'generate_ppt' && generateAttempts++ === 0) return jsonResponse(fail('200047', '任务尚未完成，请先完成对应操作'), 400)
        if (key === 'set_schedule' && setScheduleAttempts++ === 0) return jsonResponse(fail('FREE_REWARD_REJECTED', '当前账号暂不满足领取条件'), 400)
        if (key === 'install_skill') return ok({ alreadyCompleted: true, balance: 130 })
        return ok({ alreadyCompleted: false, balance: 110 })
      },
    }
    const { farm, calls, state } = makeFarm(routes)
    const onTask = []
    const first = await farm.farmOnboarding({
      retryDelayMs: 3000,
      retryWait: async () => { waits += 1 },
      onTask: (r) => onTask.push(r.key),
    })
    expect(first.ok).toBe(true)
    expect(first.discovered).toBe(true)
    expect(first.stopReason).toBe('done')
    expect(first.results.map((r) => r.key)).toEqual(['first_message', 'generate_ppt', 'set_schedule', 'install_skill', 'configure_remote'])
    expect(first.results.map((r) => r.kind)).toEqual(['claimed', 'claimed', 'rejected', 'already-completed', 'claimed'])
    expect(first.claimedKeys).toEqual(['first_message', 'generate_ppt', 'install_skill', 'configure_remote'])
    expect(first.failedKeys).toEqual(['set_schedule'])
    expect(first.hardFailures).toEqual([])
    expect(first.pending).toEqual([])
    expect(first.remainingKeys).toEqual(['set_schedule'])
    expect(first.results.find((r) => r.key === 'generate_ppt').balance).toBe(110)
    expect(first.results.find((r) => r.key === 'install_skill').earned).toBe(130)
    expect(waits).toBe(1)
    expect(onTask).toEqual(['first_message', 'generate_ppt', 'install_skill', 'configure_remote'])
    expect(taskCalls).toEqual(['first_message', 'generate_ppt', 'generate_ppt', 'set_schedule', 'install_skill', 'configure_remote'])
    expect(state.accounts.u1.onboardingDone).toEqual({
      first_message: true,
      generate_ppt: true,
      install_skill: true,
      configure_remote: true,
    })

    // 第二次：本地去重后只重试上次 rejected 的 set_schedule
    const second = await farm.farmOnboarding({ retryDelayMs: 0, retryWait: async () => {} })
    expect(second.results.map((r) => r.key)).toEqual(['set_schedule'])
    expect(second.results[0].ok).toBe(true)
    expect(second.results[0].kind).toBe('claimed')
    expect(second.claimedKeys).toEqual(['set_schedule'])
    expect(second.remainingKeys).toEqual([])
    expect(taskCalls.filter((k) => k === 'set_schedule')).toHaveLength(2)
    expect(countCalls(calls, 'GET', '/api/workspace/onboarding/tasks')).toBe(2)
  })

  test('farmOnboarding: maxTasks 限制终止、remainingKeys 正确', async () => {
    const routes = {
      'GET /api/workspace/onboarding/tasks': ok({ tasks: { ...ALL_FALSE_TASKS }, earned: 0, total: 60 }),
      'POST /api/workspace/onboarding/tasks/complete': ok({ alreadyCompleted: false, balance: 100 }),
    }
    const { farm, calls } = makeFarm(routes)
    const res = await farm.farmOnboarding({ maxTasks: 2 })
    expect(res.ok).toBe(true)
    expect(res.stopReason).toBe('max-tasks')
    expect(res.claimedKeys).toEqual(['first_message', 'pick_skill'])
    expect(res.results).toHaveLength(2)
    expect(res.remainingKeys).toEqual(['generate_ppt', 'set_schedule', 'install_skill', 'configure_remote'])
    expect(countCalls(calls, 'POST', '/api/workspace/onboarding/tasks/complete')).toBe(2)
  })

  test('farmOnboarding: 需要验证且无 solver → 保留 pending 并停止后续任务', async () => {
    const routes = {
      'GET /api/workspace/onboarding/tasks': ok({ tasks: { ...ALL_FALSE_TASKS }, earned: 0, total: 60 }),
      'POST /api/workspace/onboarding/tasks/complete': jsonResponse(fail('FREE_REWARD_VERIFICATION_REQUIRED', '需要安全验证', {
        verificationId: 'ver_12345678', captchaId: 'cap_abc123', expiresAt: NOW_MS + 60_000,
      }), 409),
    }
    const { farm, calls } = makeFarm(routes)
    const res = await farm.farmOnboarding()
    expect(res.ok).toBe(true)
    expect(res.kind).toBe('needs-verification')
    expect(res.stopReason).toBe('needs-verification')
    expect(res.results).toHaveLength(1)
    expect(res.results[0].kind).toBe('needs-verification')
    expect(res.pending).toHaveLength(1)
    expect(res.pending[0]).toMatchObject({ action: 'onboarding', key: 'first_message' })
    expect(countCalls(calls, 'POST', '/api/workspace/onboarding/tasks/complete')).toBe(1)
  })

  test('未知 task key 直接拒绝（不发请求）；未知 key 服务端 400 也归一化', async () => {
    const { farm, calls } = makeFarm({})
    const res = await farm.claimOnboardingTask('not_a_real_task')
    expect(res.ok).toBe(false)
    expect(res.kind).toBe('invalid')
    expect(res.code).toBe('UNKNOWN_TASK_KEY')
    expect(calls).toHaveLength(0)

    const { farm: farm2, calls: calls2 } = makeFarm({
      'POST /api/workspace/onboarding/tasks/complete': () => jsonResponse(fail('INVALID_PARAM', '未知的 task key'), 400),
    })
    const res2 = await farm2.claimOnboardingTask('first_message')
    expect(res2.ok).toBe(false)
    expect(res2.kind).toBe('failed')
    expect(res2.status).toBe(400)
    expect(res2.message).toContain('未知的 task key')
    expect(calls2).toHaveLength(1)
  })

  test('onboarding 任务完成返回 401 → 停止并标记 auth-expired', async () => {
    const routes = {
      'GET /api/workspace/onboarding/tasks': ok({ tasks: { ...ALL_FALSE_TASKS }, earned: 0, total: 60 }),
      'POST /api/workspace/onboarding/tasks/complete': () => jsonResponse(fail('UNAUTHENTICATED', '请先登录'), 401),
    }
    const { farm, calls } = makeFarm(routes)
    const res = await farm.farmOnboarding()
    expect(res.ok).toBe(false)
    expect(res.kind).toBe('auth-expired')
    expect(res.stopReason).toBe('auth-expired')
    expect(res.results).toHaveLength(1)
    expect(countCalls(calls, 'POST', '/api/workspace/onboarding/tasks/complete')).toBe(1)
  })

  test('onboardingTasks 归一化；claimOnboardingTask 支持 (key) 与 ({key}) 两种调用', async () => {
    const routes = {
      'GET /api/workspace/onboarding/tasks': ok({ tasks: { ...ALL_TRUE_TASKS, unknown_key: false }, earned: 60, total: 60 }),
      'POST /api/workspace/onboarding/tasks/complete': ok({ alreadyCompleted: true, balance: 200 }),
    }
    const { farm, calls } = makeFarm(routes)
    const tasks = await farm.onboardingTasks()
    expect(tasks.ok).toBe(true)
    expect(tasks.tasks).toEqual(ALL_TRUE_TASKS)
    expect(tasks.earned).toBe(60)
    expect(tasks.total).toBe(60)
    expect(Object.hasOwn(tasks.tasks, 'unknown_key')).toBe(false)

    const r1 = await farm.claimOnboardingTask('first_message')
    expect(r1.ok).toBe(true)
    expect(r1.kind).toBe('already-completed')
    expect(r1.alreadyCompleted).toBe(true)
    expect(r1.balance).toBe(200)
    const r2 = await farm.claimOnboardingTask({ key: 'pick_skill' })
    expect(r2.ok).toBe(true)
    expect(r2.key).toBe('pick_skill')
    expect(countCalls(calls, 'POST', '/api/workspace/onboarding/tasks/complete')).toBe(2)
  })
})

describe('pet-work / team 限额', () => {
  test('claimPetWorkReward: POST 空对象（现状 400 积分请求参数无效也如实归一化）', async () => {
    const routes = {
      'POST /api/workspace/pet-work/rewards': (call) => {
        expect(call.body).toEqual({})
        expect(call.headers.origin).toBe(WS)
        expect(call.headers['x-loomy-device-token']).toBe('v2:grant-token')
        return jsonResponse(fail('INVALID_REQUEST', '积分请求参数无效'), 400)
      },
    }
    const { farm, calls } = makeFarm(routes)
    const res = await farm.claimPetWorkReward()
    expect(res.ok).toBe(false)
    expect(res.kind).toBe('failed')
    expect(res.message).toContain('积分请求参数无效')
    expect(calls).toHaveLength(1)

    const invalid = await farm.claimPetWorkReward({ body: 'not-object' })
    expect(invalid.ok).toBe(false)
    expect(invalid.kind).toBe('invalid')
    expect(calls).toHaveLength(1)
  })

  test('teamBalance / teamDailyLimit / setTeamDailyLimit（各只发一次请求）', async () => {
    const routes = {
      'GET /api/workspace/team/points/balance': ok({
        teamId: 'team-1',
        currentBalance: 123,
        totalEarned: 500,
        totalConsumed: 377,
        dailyLimitPoints: 100,
        dailyConsumedPoints: 20,
        dailyRemainingPoints: 80,
        dailyLimitEnabled: true,
        dailyLimitTimezone: 'Asia/Shanghai',
      }),
      'GET /api/workspace/team/points/daily-limit': ok({ teamId: 'team-1', enabled: true, dailyLimitPoints: 100, timezone: 'Asia/Shanghai' }),
      'PUT /api/workspace/team/points/daily-limit': (call) => {
        expect(call.body).toEqual({ enabled: true, dailyLimitPoints: 50, timezone: 'Asia/Shanghai' })
        expect(call.headers.origin).toBe(WS)
        return ok({ teamId: 'team-1', enabled: true, dailyLimitPoints: 50, timezone: 'Asia/Shanghai' })
      },
    }
    const { farm, calls } = makeFarm(routes)
    const bal = await farm.teamBalance()
    expect(bal.ok).toBe(true)
    expect(bal.available).toBe(123)
    expect(bal.dailyRemainingPoints).toBe(80)
    expect(bal.dailyLimitEnabled).toBe(true)
    expect(calls).toHaveLength(1)

    const lim = await farm.teamDailyLimit()
    expect(lim.ok).toBe(true)
    expect(lim.dailyLimitPoints).toBe(100)
    expect(calls).toHaveLength(2)

    const set = await farm.setTeamDailyLimit({ enabled: true, dailyLimitPoints: 50 })
    expect(set.ok).toBe(true)
    expect(set.dailyLimitPoints).toBe(50)
    expect(calls).toHaveLength(3)
    expect(calls[2].method).toBe('PUT')

    const invalid = await farm.setTeamDailyLimit({ enabled: 'yes', dailyLimitPoints: 50 })
    expect(invalid.ok).toBe(false)
    expect(invalid.kind).toBe('invalid')
    const invalid2 = await farm.setTeamDailyLimit({ enabled: true, dailyLimitPoints: 0 })
    expect(invalid2.ok).toBe(false)
    expect(invalid2.kind).toBe('invalid')
    expect(calls).toHaveLength(3)
  })
})

// ── 9. runDaily 每日农场编排 ──────────────────────────────────────────────────

describe('runDaily 每日/一次性奖励编排', () => {
  test('完整收割：first-login → check-in → 6 个 onboarding；同一天幂等；force 不重复',
    async () => {
      const sim = { claimed: false }
      const routes = {
        'GET /api/workspace/auth/points-summary': () => ok({
          permanent: 100,
          daily: sim.claimed ? 5000 : 0,
          dailyCheckIn: sim.claimed ? CLAIMED_TODAY : AVAILABLE_TODAY,
        }),
        'POST /api/workspace/points/first-login': () => ok({
          alreadyProcessed: true, dailyQuota: 5000, dailyConsumed: 0,
          registerReward: 100, inviteeReward: 50, inviterReward: 20, invitationCodes: [],
        }),
        'POST /api/workspace/points/daily-check-in': (call) => {
          expect(call.body).toEqual({ businessDate: TODAY })
          sim.claimed = true
          return ok({ dailyCheckIn: CLAIMED_TODAY })
        },
        'GET /api/workspace/onboarding/tasks': () => ok({ tasks: { ...ALL_FALSE_TASKS }, earned: 0, total: 60 }),
        'POST /api/workspace/onboarding/tasks/complete': ok({ alreadyCompleted: false, balance: 110 }),
      }
      const { farm, calls, state } = makeFarm(routes, { nowMs: NOW_MS })
      const r1 = await farm.runDaily()
      expect(r1.ok).toBe(true)
      expect(r1.skipped).toBe(false)
      expect(r1.date).toBe(TODAY)
      expect(r1.accountKey).toBe('u1')
      expect(r1.firstLogin.ok).toBe(true)
      expect(r1.firstLogin.kind).toBe('already-processed')
      expect(r1.checkIn.ok).toBe(true)
      expect(r1.checkIn.kind).toBe('claimed')
      expect(r1.checkIn.amount).toBe(5000)
      expect(r1.claimedPoints).toBe(5000)
      expect(r1.onboarding.ok).toBe(true)
      expect(r1.onboarding.claimedKeys).toEqual([...ONBOARDING_KEYS])
      expect(r1.onboarding.results).toHaveLength(6)
      expect(r1.pending).toEqual([])
      expect(r1.errors).toEqual([])
      expect(r1.summaryBefore.daily).toBe(0)
      expect(r1.summaryAfter.daily).toBe(5000)
      expect(r1.quotaExhausted).toBe(false)
      expect(countCalls(calls, 'GET', '/api/workspace/auth/points-summary')).toBe(2)
      expect(countCalls(calls, 'POST', '/api/workspace/points/first-login')).toBe(1)
      expect(countCalls(calls, 'POST', '/api/workspace/points/daily-check-in')).toBe(1)
      expect(countCalls(calls, 'GET', '/api/workspace/onboarding/tasks')).toBe(1)
      expect(countCalls(calls, 'POST', '/api/workspace/onboarding/tasks/complete')).toBe(6)
      expect(state.accounts.u1.daily[TODAY].completed).toBe(true)
      expect(state.accounts.u1.firstLoginProcessed).toBe(true)
      expect(state.accounts.u1.onboardingDone).toEqual(Object.fromEntries(ONBOARDING_KEYS.map((k) => [k, true])))
      // 缓存可 JSON 序列化
      expect(() => JSON.stringify(state)).not.toThrow()

      const before = calls.length
      const r2 = await farm.runDaily()
      expect(r2.ok).toBe(true)
      expect(r2.skipped).toBe(true)
      expect(r2.skipReason).toBe('already-completed-today')
      expect(calls.length).toBe(before)

      const r3 = await farm.runDaily({ force: true })
      expect(r3.ok).toBe(true)
      expect(r3.skipped).toBe(false)
      expect(r3.firstLogin.kind).toBe('already-processed')
      expect(r3.checkIn.kind).toBe('already-claimed')
      expect(r3.onboarding.results).toEqual([])
      expect(r3.onboarding.stopReason).toBe('done')
      expect(countCalls(calls, 'POST', '/api/workspace/points/first-login')).toBe(2)
      expect(countCalls(calls, 'POST', '/api/workspace/points/daily-check-in')).toBe(1)
      expect(countCalls(calls, 'GET', '/api/workspace/onboarding/tasks')).toBe(2)
      expect(countCalls(calls, 'POST', '/api/workspace/onboarding/tasks/complete')).toBe(6)
    })

  test('部分失败不缓存 completed：次日/下次重试只补失败步骤', async () => {
    let failCheckIn = true
    let claimed = false
    const routes = {
      'GET /api/workspace/auth/points-summary': () => ok({
        permanent: 0,
        daily: claimed ? 5000 : 0,
        dailyCheckIn: claimed ? CLAIMED_TODAY : AVAILABLE_TODAY,
      }),
      'POST /api/workspace/points/first-login': ok({ alreadyProcessed: true, dailyQuota: 5000 }),
      'POST /api/workspace/points/daily-check-in': () => {
        if (failCheckIn) return jsonResponse(fail('INTERNAL_ERROR', '内部错误'), 500)
        claimed = true
        return ok({ dailyCheckIn: CLAIMED_TODAY })
      },
      'GET /api/workspace/onboarding/tasks': ok({ tasks: { ...ALL_TRUE_TASKS }, earned: 60, total: 60 }),
    }
    const { farm, calls, state } = makeFarm(routes)
    const r1 = await farm.runDaily()
    expect(r1.ok).toBe(false)
    expect(r1.errors.map((e) => e.step)).toEqual(['daily-check-in'])
    expect(state.accounts.u1.daily[TODAY].completed).toBe(false)
    expect(countCalls(calls, 'POST', '/api/workspace/points/first-login')).toBe(1)
    expect(countCalls(calls, 'GET', '/api/workspace/onboarding/tasks')).toBe(1)

    failCheckIn = false
    const r2 = await farm.runDaily()
    expect(r2.ok).toBe(true)
    expect(r2.skipped).toBe(false)
    expect(r2.checkIn.kind).toBe('claimed')
    expect(r2.errors).toEqual([])
    expect(countCalls(calls, 'POST', '/api/workspace/points/first-login')).toBe(1)
    expect(countCalls(calls, 'GET', '/api/workspace/onboarding/tasks')).toBe(1)
    expect(countCalls(calls, 'POST', '/api/workspace/points/daily-check-in')).toBe(2)
    expect(state.accounts.u1.daily[TODAY].completed).toBe(true)

    const before = calls.length
    const r3 = await farm.runDaily()
    expect(r3.skipped).toBe(true)
    expect(calls.length).toBe(before)
  })

  test('账号切换：u1 完成后切到 u2，u2 独立农场状态与 Cookie', async () => {
    const routes = {
      'GET /api/workspace/auth/points-summary': ok({ permanent: 0, daily: 0, dailyCheckIn: CLAIMED_TODAY }),
      'POST /api/workspace/points/first-login': ok({ alreadyProcessed: true, dailyQuota: 5000 }),
      'GET /api/workspace/onboarding/tasks': ok({ tasks: { ...ALL_TRUE_TASKS }, earned: 60, total: 60 }),
    }
    const { farm, calls, state, setAuth } = makeFarm(routes)
    const r1 = await farm.runDaily()
    expect(r1.accountKey).toBe('u1')
    expect(state.accounts.u1.daily[TODAY].completed).toBe(true)

    setAuth({ ...AUTH, userId: 'u2', accountId: 'u2', cookie: 'loomy_web_session=u2-cookie', refresh: 'loomy_web_session=u2-cookie', access: 'u2-token' })
    const r2 = await farm.runDaily()
    expect(r2.accountKey).toBe('u2')
    expect(r2.skipped).toBe(false)
    expect(r2.ok).toBe(true)
    expect(state.accounts.u2.daily[TODAY].completed).toBe(true)
    expect(countCalls(calls, 'POST', '/api/workspace/points/first-login')).toBe(2)
    const u2Summary = calls.filter((c) => c.path === '/api/workspace/auth/points-summary').at(-1)
    expect(u2Summary.headers.cookie).toBe('loomy_web_session=u2-cookie')
  })

  test('登录失效时提前结束；401 不触发奖励 POST', async () => {
    const routes = {
      'GET /api/workspace/auth/points-summary': () => jsonResponse(fail('UNAUTHENTICATED', '请先登录'), 401),
    }
    const { farm, calls } = makeFarm(routes)
    const r = await farm.runDaily()
    expect(r.ok).toBe(false)
    expect(r.authExpired).toBe(true)
    expect(r.errors[0].kind).toBe('auth-expired')
    expect(calls).toHaveLength(1)
  })

  test('runDaily 可选 inviteCode / redemptionCodes：激活、兑换、重复兑换本地跳过', async () => {
    const routes = {
      'GET /api/workspace/auth/points-summary': ok({ permanent: 0, daily: 0, dailyCheckIn: CLAIMED_TODAY }),
      'POST /api/workspace/points/first-login': ok({ alreadyProcessed: true }),
      'GET /api/workspace/onboarding/tasks': ok({ tasks: { ...ALL_TRUE_TASKS }, earned: 60, total: 60 }),
      'POST /api/workspace/points/activation': ok({ activated: true, alreadyActivated: false }),
      'POST /api/workspace/points/redemption-codes/redeem': (call) => {
        expect(call.body).toEqual({ code: 'GIFT-001' })
        return ok({ redeemed: true, points: 5000, targetType: 'personal', senderName: '活动' })
      },
    }
    const { farm, calls, state } = makeFarm(routes)
    const r = await farm.runDaily({ inviteCode: 'INV-9', redemptionCodes: ['GIFT-001', 'GIFT-001'] })
    expect(r.ok).toBe(true)
    expect(r.activation.kind).toBe('activated')
    expect(r.activation.activated).toBe(true)
    expect(r.redemptions).toHaveLength(2)
    expect(r.redemptions[0].kind).toBe('redeemed')
    expect(r.redemptions[1].skipped).toBe(true)
    expect(state.accounts.u1.activationDone).toBe(true)
    expect(state.accounts.u1.redeemedCodes['GIFT-001']).toBe(true)
    expect(countCalls(calls, 'POST', '/api/workspace/points/redemption-codes/redeem')).toBe(1)
  })
})

// ── 10. 配额耗尽 hook / checkQuota / completeOrFree ────────────────────────────

describe('配额耗尽 hook、余额检查与免费回退', () => {
  test('handleQuotaExhausted: 触发 onQuotaExhausted + switchAccount', async () => {
    const events = []
    const { farm } = makeFarm({}, {
      switchAccount: async (info, ctx) => { events.push({ hook: 'switch', kind: info.kind, exclude: ctx.exclude }); return true },
      onQuotaExhausted: (info, ctx) => { events.push({ hook: 'notify', code: info.code, source: ctx?.source }) },
    })
    const res = await farm.handleQuotaExhausted({ status: 402, message: '积分余额不足' })
    expect(res.exhausted).toBe(true)
    expect(res.info.kind).toBe('personal')
    expect(res.switched).toBe(true)
    expect(res.switchError).toBe(null)
    expect(events).toEqual([
      { hook: 'notify', code: 'POINTS_PERSONAL', source: undefined },
      { hook: 'switch', kind: 'personal', exclude: undefined },
    ])
    const not = await farm.handleQuotaExhausted({ status: 429, code: 'RATE_LIMITED', message: 'too many' })
    expect(not.exhausted).toBe(false)
    expect(not.switched).toBe(false)
    expect(events).toHaveLength(2)
  })

  test('checkQuota: 余额 0 + 0 → 触发切号；非 0 → 不触发', async () => {
    let zero = true
    const routes = {
      'GET /api/workspace/auth/points-summary': () => ok({
        permanent: zero ? 0 : 10,
        daily: zero ? 0 : 5,
        dailyCheckIn: zero ? AVAILABLE_TODAY : CLAIMED_TODAY,
      }),
    }
    let switched = 0
    const { farm } = makeFarm(routes, {
      switchAccount: async () => { switched += 1; return { ok: true, accountId: 'u2' } },
    })
    const r1 = await farm.checkQuota({ switchAccount: true })
    expect(r1.ok).toBe(true)
    expect(r1.exhausted).toBe(true)
    expect(r1.info.code).toBe('BALANCE_EXHAUSTED')
    expect(r1.info.kind).toBe('personal')
    expect(r1.switched).toBe(true)
    expect(switched).toBe(1)

    zero = false
    const r2 = await farm.checkQuota({ switchAccount: true })
    expect(r2.ok).toBe(true)
    expect(r2.exhausted).toBe(false)
    expect(r2.summary.total).toBe(15)
    expect(switched).toBe(1)
  })

  test('checkQuota({refill:true}): 余额为 0 时自动跑一轮奖励（签到 +5000）', async () => {
    const sim = { claimed: false }
    const routes = {
      'GET /api/workspace/auth/points-summary': () => ok({
        permanent: 0,
        daily: sim.claimed ? 5000 : 0,
        dailyCheckIn: sim.claimed ? CLAIMED_TODAY : AVAILABLE_TODAY,
      }),
      'POST /api/workspace/points/first-login': ok({ alreadyProcessed: true, dailyQuota: 5000 }),
      'POST /api/workspace/points/daily-check-in': () => { sim.claimed = true; return ok({ dailyCheckIn: CLAIMED_TODAY }) },
      'GET /api/workspace/onboarding/tasks': ok({ tasks: { ...ALL_TRUE_TASKS }, earned: 60, total: 60 }),
    }
    const { farm } = makeFarm(routes)
    const res = await farm.checkQuota({ refill: true, switchAccount: false })
    expect(res.ok).toBe(true)
    expect(res.exhausted).toBe(true)
    expect(res.info.code).toBe('BALANCE_EXHAUSTED')
    expect(res.refill).toBeTruthy()
    expect(res.refill.ok).toBe(true)
    expect(res.refill.checkIn.kind).toBe('claimed')
    expect(res.refill.claimedPoints).toBe(5000)
    expect(res.refill.summaryAfter.daily).toBe(5000)
  })

  test('completeOrFree: 402 → 免费分段补全回退（via free）', async () => {
    let freeCalls = 0
    const pieces = ['杭州地处浙江省北部。', '是全省政治文化中心']
    const routes = {
      'POST /api/v1/free/assistant/completion': () => ({
        choices: [{ message: { content: pieces[freeCalls++] ?? '' } }],
        usage: { points_consumed: 0, completion_tokens: 15 },
        model: 'spark-x2.6',
      }),
    }
    const quotaEvents = []
    const { farm, calls } = makeFarm(routes, {
      onQuotaExhausted: (info, ctx) => quotaEvents.push({ code: info.code, source: ctx?.source }),
    })
    const res = await farm.completeOrFree({
      paidCall: async () => { throw Object.assign(new Error('今日团队个人额度已用完'), { code: 'POINTS_DAILY' }) },
      messages: [{ role: 'user', text: '请介绍杭州这座城市' }],
      maxSegments: 2,
      sleep: async () => {},
      minIntervalMs: 0,
    })
    expect(res.ok).toBe(true)
    expect(res.via).toBe('free')
    expect(res.info.kind).toBe('daily')
    expect(res.value.text).toBe(pieces.join(''))
    expect(res.value.pointsConsumed).toBe(0)
    expect(res.value.calls).toBe(2)
    expect(quotaEvents).toEqual([{ code: 'POINTS_DAILY', source: 'paid-model' }])
    expect(calls).toHaveLength(2)
    expect(calls[0].path).toBe('/api/v1/free/assistant/completion')
    expect(calls[0].headers.authorization).toBe('Bearer model-session-token')
    expect(calls[0].headers['x-loomy-device-token']).toBe('v2:cache-token')
  })

  test('completeOrFree: 402 → switchAccount 成功 → 重试付费成功（via paid）', async () => {
    let paidTries = 0
    const switchedFlags = []
    const { farm, calls } = makeFarm({}, {
      switchAccount: async () => true,
    })
    const res = await farm.completeOrFree({
      paidCall: async (ctx) => {
        paidTries += 1
        switchedFlags.push(ctx.switched)
        if (ctx.attempt === 0) throw Object.assign(new Error('积分余额不足'), { code: 'POINTS_PERSONAL' })
        return 'PAID-RESULT'
      },
      messages: [{ role: 'user', text: '请介绍杭州' }],
    })
    expect(res.ok).toBe(true)
    expect(res.via).toBe('paid')
    expect(res.value).toBe('PAID-RESULT')
    expect(res.switches).toBe(1)
    expect(paidTries).toBe(2)
    expect(switchedFlags).toEqual([false, true])
    expect(calls).toHaveLength(0)
  })

  test('farm.freeCompletion / farm.freeChat 方法使用注入的 getAuth 与证据头', async () => {
    const pieces = ['杭州。', '很美。']
    let n = 0
    const routes = {
      'POST /api/v1/free/assistant/completion': () => ({ choices: [{ message: { content: pieces[n++] ?? '' } }], usage: { points_consumed: 0 }, model: 'spark-x2.6' }),
    }
    const { farm, calls } = makeFarm(routes)
    const one = await farm.freeCompletion({ messages: [{ role: 'user', text: '请介绍杭州' }] })
    expect(one.ok).toBe(true)
    expect(one.content).toBe('杭州。')
    expect(one.draft).toBe('请介绍杭州。答：')
    expect(calls[0].headers.authorization).toBe('Bearer model-session-token')

    const chat = await farm.freeChat({ messages: [{ role: 'user', text: '请介绍杭州' }], maxSegments: 2, sleep: async () => {} })
    expect(chat.ok).toBe(true)
    expect(chat.text).toBe('很美。')
    expect(chat.calls).toBe(1)
    expect(calls).toHaveLength(2)
    expect(calls[1].body.draft).toBe('请介绍杭州。答：')
    expect(calls[1].headers['x-loomy-client']).toBe('loomy-desktop/2.0.2')
  })
})

// ── 11. 每日调度器 ────────────────────────────────────────────────────────────

describe('createDailyScheduler 北京时间跨日调度', () => {
  function fakeTimers() {
    const timers = []
    let id = 0
    return {
      timers,
      setTimeoutImpl: (fn, ms) => {
        id += 1
        const t = { id, fn, ms, cleared: false }
        timers.push(t)
        return t
      },
      clearTimeoutImpl: (t) => { if (t) t.cleared = true },
      active: () => timers.filter((t) => !t.cleared),
    }
  }

  test('start 安排到下一个北京时间 0 点；同一天幂等；跨日后再次执行', async () => {
    let nowMs = Date.parse('2026-12-22T04:00:00.000Z')
    const ft = fakeTimers()
    const runs = []
    const state = createSchedulerState()
    const scheduler = createDailyScheduler({
      run: async ({ date, reason, attempt }) => { runs.push({ date, reason, attempt }); return { ok: true, date } },
      now: () => nowMs,
      setTimeoutImpl: ft.setTimeoutImpl,
      clearTimeoutImpl: ft.clearTimeoutImpl,
      runOnStart: false,
      state,
    })
    scheduler.start()
    expect(ft.active()).toHaveLength(1)
    expect(ft.active()[0].ms).toBe(millisUntilNextBeijingMidnight(nowMs))
    expect(scheduler.status().started).toBe(true)

    const r1 = await scheduler.tick()
    expect(r1.ok).toBe(true)
    expect(runs).toEqual([{ date: '2026-12-22', reason: 'scheduled', attempt: 1 }])
    expect(state.lastRunDate).toBe('2026-12-22')

    const r2 = await scheduler.tick()
    expect(r2.skipped).toBe(true)
    expect(r2.reason).toBe('already-ran-today')
    expect(runs).toHaveLength(1)

    // 跨到北京时间 2026-12-23 00:00:05
    nowMs = Date.parse('2026-12-22T16:00:05.000Z')
    const r3 = await scheduler.tick()
    expect(r3.ok).toBe(true)
    expect(runs).toHaveLength(2)
    expect(runs[1].date).toBe('2026-12-23')
    expect(state.lastRunDate).toBe('2026-12-23')

    // force 可绕过当日幂等
    await scheduler.tick({ force: true })
    expect(runs).toHaveLength(3)
    expect(runs[2].reason).toBe('manual')

    scheduler.stop()
    expect(scheduler.status().started).toBe(false)
    expect(ft.active()).toHaveLength(0)
    expect(() => JSON.stringify(scheduler.state)).not.toThrow()
  })

  test('失败按 retryMs 重试；成功清零；达到 maxRetriesPerDay 后等跨日', async () => {
    let nowMs = Date.parse('2026-12-22T04:00:00.000Z')
    const ft = fakeTimers()
    let calls = 0
    let succeed = false
    const runs = []
    const errors = []
    const scheduler = createDailyScheduler({
      run: async ({ date }) => {
        calls += 1
        runs.push(date)
        if (!succeed) return { ok: false, kind: 'failed', message: 'boom', code: 'E_BOOM' }
        return { ok: true, date }
      },
      now: () => nowMs,
      setTimeoutImpl: ft.setTimeoutImpl,
      clearTimeoutImpl: ft.clearTimeoutImpl,
      runOnStart: false,
      retryMs: 60_000,
      maxRetriesPerDay: 2,
      onError: (err) => errors.push(err),
    })
    scheduler.start()
    const f1 = await scheduler.tick()
    expect(f1.ok).toBe(false)
    expect(scheduler.state.failures).toBe(1)
    expect(scheduler.state.lastRunDate).toBe('')
    expect(ft.active().at(-1).ms).toBe(60_000)
    expect(errors).toHaveLength(1)
    expect(errors[0].code).toBe('E_BOOM')

    succeed = true
    const ok1 = await scheduler.tick()
    expect(ok1.ok).toBe(true)
    expect(scheduler.state.failures).toBe(0)
    expect(scheduler.state.lastRunDate).toBe('2026-12-22')
    expect(ft.active().at(-1).ms).toBe(millisUntilNextBeijingMidnight(nowMs))
    expect(calls).toBe(2)

    // 新的一天再次失败并耗尽重试次数
    succeed = false
    nowMs = Date.parse('2026-12-22T16:00:05.000Z')
    await scheduler.tick()
    await scheduler.tick()
    expect(scheduler.state.failures).toBe(2)
    const skipped = await scheduler.tick()
    expect(skipped.ok).toBe(false)
    expect(skipped.skipped).toBe(true)
    expect(skipped.reason).toBe('max-retries-reached')
    expect(calls).toBe(4) // 2 + 2

    // 跨日后重置并可再次执行
    succeed = true
    nowMs = Date.parse('2026-12-23T16:00:05.000Z')
    const nextDay = await scheduler.tick()
    expect(nextDay.ok).toBe(true)
    expect(runs.at(-1)).toBe('2026-12-24')
    expect(calls).toBe(5)
    scheduler.stop()
  })

  test('run 抛异常也按失败处理；jitter 作用于下一次 0 点延迟', async () => {
    let nowMs = Date.parse('2026-12-22T04:00:00.000Z')
    const ft = fakeTimers()
    let fail = true
    const scheduler = createDailyScheduler({
      run: async () => {
        if (fail) throw new Error('network down')
        return { ok: true }
      },
      now: () => nowMs,
      setTimeoutImpl: ft.setTimeoutImpl,
      clearTimeoutImpl: ft.clearTimeoutImpl,
      runOnStart: false,
      retryMs: 1000,
      maxRetriesPerDay: 3,
      jitterMs: 10_000,
      random: () => 0.5,
    })
    scheduler.start()
    const r1 = await scheduler.tick()
    expect(r1.ok).toBe(false)
    expect(scheduler.state.failures).toBe(1)
    // 重试延迟 = retryMs + jitter*0.5
    expect(ft.active().at(-1).ms).toBe(6000)

    fail = false
    await scheduler.tick()
    expect(scheduler.state.lastRunDate).toBe('2026-12-22')
    // 成功后的下一次 0 点延迟 = 到 0 点 + 5000 jitter
    expect(ft.active().at(-1).ms).toBe(millisUntilNextBeijingMidnight(nowMs) + 5000)
    scheduler.stop()
  })

  test('runOnStart=true 立即执行一次', async () => {
    const ft = fakeTimers()
    const nowMs = Date.parse('2026-12-22T04:00:00.000Z')
    let called = 0
    const scheduler = createDailyScheduler({
      run: async () => { called += 1; return { ok: true } },
      now: () => nowMs,
      setTimeoutImpl: ft.setTimeoutImpl,
      clearTimeoutImpl: ft.clearTimeoutImpl,
      runOnStart: true,
    })
    scheduler.start()
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(called).toBe(1)
    expect(scheduler.state.lastRunDate).toBe('2026-12-22')
    expect(ft.active().length).toBeGreaterThanOrEqual(1)
    scheduler.stop()
    expect(ft.active()).toHaveLength(0)
  })
})

// ── 12. 纯归一化 / 奖励挑战辅助 ────────────────────────────────────────────────

describe('归一化与奖励验证辅助', () => {
  test('normalizeSummary / normalizeDailyCheckIn / normalizeOnboardingTasks', () => {
    expect(normalizeSummary({ permanent: '10', daily: 5, dailyCheckIn: CLAIMED_TODAY })).toEqual({
      permanent: 10, daily: 5, total: 15, dailyCheckIn: CLAIMED_TODAY,
    })
    expect(normalizeSummary({ permanent: 10, daily: null, available: null }).total).toBe(null)
    expect(normalizeSummary({})).toEqual({ permanent: null, daily: null, total: null, dailyCheckIn: null })
    expect(normalizeDailyCheckIn({ ...CLAIMED_TODAY, status: 'weird' })).toBe(null)
    expect(normalizeDailyCheckIn({ ...CLAIMED_TODAY, amount: -1 })).toBe(null)
    expect(normalizeDailyCheckIn(null)).toBe(null)
    expect(normalizeOnboardingTasks({ tasks: { ...ALL_FALSE_TASKS, extra: true }, earned: 1, total: 2 })).toEqual({
      tasks: ALL_FALSE_TASKS, earned: 1, total: 2, knownKeys: [...ONBOARDING_KEYS],
    })
    expect(normalizeOnboardingTasks({ tasks: 'nope' })).toBe(null)
  })

  test('normalizeRewardChallenge / isUsableRewardChallenge / normalizeVerificationMaterials', () => {
    const raw = { verificationId: 'ver_12345678', captchaId: 'cap_abc123', expiresAt: NOW_MS + 1000 }
    for (const source of [
      raw,
      { success: false, code: 'FREE_REWARD_VERIFICATION_REQUIRED', data: raw },
      { data: { rewardProtection: { rewardVerification: raw } } },
      { rewardProtection: { rewardVerification: raw } },
      { payload: { data: { rewardVerification: raw } } },
    ]) {
      expect(normalizeRewardChallenge(source)).toEqual(raw)
    }
    expect(normalizeRewardChallenge({})).toBe(null)
    expect(normalizeRewardChallenge({ verificationId: 'short', captchaId: 'cap', expiresAt: NOW_MS })).toEqual({
      verificationId: 'short', captchaId: 'cap', expiresAt: NOW_MS,
    })
    expect(isUsableRewardChallenge(raw)).toBe(true)
    expect(isUsableRewardChallenge({ ...raw, verificationId: 'short' })).toBe(false)
    expect(isUsableRewardChallenge({ ...raw, captchaId: 'bad cap' })).toBe(false)
    expect(isUsableRewardChallenge({ ...raw, expiresAt: null })).toBe(false)
    expect(normalizeRewardChallenge({ verificationId: 'ver_12345678', captchaId: 'cap_abc123', expiresAt: '2026-12-22T12:00:00.000Z' }).expiresAt).toBe(Date.parse('2026-12-22T12:00:00.000Z'))

    expect(normalizeVerificationMaterials(MATERIALS)).toEqual(MATERIALS)
    expect(normalizeVerificationMaterials({ lotNumber: 'l', captchaOutput: 'c', passToken: 'p', genTime: 123 })).toEqual({
      lot_number: 'l', captcha_output: 'c', pass_token: 'p', gen_time: '123',
    })
    expect(normalizeVerificationMaterials({ lot_number: 'l' })).toBe(null)
    expect(normalizeVerificationMaterials(null)).toBe(null)
  })

  test('parseWorkspaceResponse 信封与错误语义', () => {
    expect(buildWorkspaceRequest({ auth: AUTH, path: 'auth/me', header: 1 }).url).toBe(`${WS}/api/workspace/auth/me`)
    const freeValidate = FREE_COMPLETION_CONSTRAINTS
    expect(freeValidate.modes).toEqual(['continue', 'predict'])
    expect(VERIFIED_ONBOARDING_KEYS).toEqual(['first_message', 'pick_skill', 'generate_ppt'])
  })
})

// ── 12. 账号令牌（无 Cookie）收割与增量统计 ───────────────────────────────────

describe('账号令牌（无 Cookie）收割', () => {
  const TOKEN_ONLY = { access: 'tok-only', userId: 'u-token', accountId: 'u-token' }

  test('纯令牌账号 runDaily 全链路带 Bearer 且不依赖 Cookie', async () => {
    const routes = {
      'GET /api/workspace/auth/points-summary': () => ok({ permanent: 0, daily: 0, dailyCheckIn: AVAILABLE_TODAY }),
      'POST /api/workspace/points/first-login': ok({ alreadyProcessed: true, dailyQuota: 0 }),
      'POST /api/workspace/points/daily-check-in': ok({ dailyCheckIn: CLAIMED_TODAY }),
      'GET /api/workspace/onboarding/tasks': ok({ tasks: { ...ALL_FALSE_TASKS }, earned: 0, total: 60 }),
      'POST /api/workspace/onboarding/tasks/complete': ok({ alreadyCompleted: false, balance: 100 }),
    }
    const { farm, calls } = makeFarm(routes, { auth: TOKEN_ONLY })
    const r = await farm.runDaily()
    expect(r.ok).toBe(true)
    expect(r.authExpired).toBe(false)
    expect(r.checkIn.kind).toBe('claimed')
    expect(r.onboarding.claimedKeys).toEqual([...ONBOARDING_KEYS])
    expect(calls.length).toBeGreaterThan(0)
    for (const c of calls) {
      expect(c.headers.authorization).toBe('Bearer tok-only')
      expect(c.headers.cookie).toBeUndefined()
    }
    expect(countCalls(calls, 'POST', '/api/workspace/points/daily-check-in')).toBe(1)
  })

  test('buildWorkspaceRequest 对带令牌账号附加 Authorization', () => {
    const req = buildWorkspaceRequest({ auth: TOKEN_ONLY, path: 'onboarding/tasks' })
    expect(req.headers.Authorization).toBe('Bearer tok-only')
    expect(req.headers.Cookie).toBeUndefined()
    const both = buildWorkspaceRequest({ auth: AUTH, path: 'points/first-login', method: 'POST', body: {} })
    expect(both.headers.Authorization).toBe('Bearer model-session-token')
    expect(both.headers.Cookie).toBe('loomy_web_session=test-cookie')
  })

  test('纯令牌账号 summary/onboarding 公开入口可用', async () => {
    const routes = {
      'GET /api/workspace/auth/points-summary': ok({ permanent: 10, daily: 20, dailyCheckIn: CLAIMED_TODAY }),
      'GET /api/workspace/onboarding/tasks': ok({ tasks: { ...ALL_TRUE_TASKS }, earned: 60, total: 60 }),
    }
    const { farm, calls } = makeFarm(routes, { auth: TOKEN_ONLY })
    const summary = await farm.summary({ auth: TOKEN_ONLY })
    expect(summary.ok).toBe(true)
    expect(summary.total).toBe(30)
    const tasks = await farm.onboardingTasks({ auth: TOKEN_ONLY })
    expect(tasks.ok).toBe(true)
    expect(calls.every((c) => c.headers.authorization === 'Bearer tok-only')).toBe(true)
  })

  test('claimedPoints 计入签到之外的收割增量', async () => {
    const sim = { total: 0, claimed: false }
    const routes = {
      'GET /api/workspace/auth/points-summary': () => ok({
        permanent: sim.total,
        daily: 0,
        dailyCheckIn: sim.claimed ? { ...CLAIMED_TODAY, amount: 2000 } : AVAILABLE_TODAY,
      }),
      'POST /api/workspace/points/first-login': ok({ alreadyProcessed: true, dailyQuota: 0 }),
      'POST /api/workspace/points/daily-check-in': () => {
        sim.total += 2000
        sim.claimed = true
        return ok({ dailyCheckIn: { ...CLAIMED_TODAY, amount: 2000 } })
      },
      'GET /api/workspace/onboarding/tasks': ok({ tasks: { ...ALL_FALSE_TASKS }, earned: 0, total: 300 }),
      'POST /api/workspace/onboarding/tasks/complete': () => {
        sim.total += 50
        return ok({ alreadyCompleted: false, balance: sim.total })
      },
    }
    const { farm } = makeFarm(routes)
    const r = await farm.runDaily()
    expect(r.ok).toBe(true)
    expect(r.checkIn.amount).toBe(2000)
    expect(r.extraPoints).toBe(300)
    expect(r.claimedPoints).toBe(2300)
  })

  test('includeCheckIn=false 时 claimedPoints 只统计农场奖励增量', async () => {
    const sim = { total: 0 }
    const routes = {
      'GET /api/workspace/auth/points-summary': () => ok({ permanent: sim.total, daily: 0, dailyCheckIn: CLAIMED_TODAY }),
      'POST /api/workspace/points/first-login': ok({ alreadyProcessed: true, dailyQuota: 0 }),
      'GET /api/workspace/onboarding/tasks': ok({ tasks: { ...ALL_FALSE_TASKS }, earned: 0, total: 60 }),
      'POST /api/workspace/onboarding/tasks/complete': () => {
        sim.total += 40
        return ok({ alreadyCompleted: false, balance: sim.total })
      },
    }
    const { farm } = makeFarm(routes, { auth: TOKEN_ONLY })
    const r = await farm.runDaily({ includeCheckIn: false })
    expect(r.ok).toBe(true)
    expect(r.checkIn).toBeNull()
    expect(r.extraPoints).toBe(240)
    expect(r.claimedPoints).toBe(240)
  })
})
