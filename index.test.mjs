import { describe, expect, test } from 'bun:test'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import LoomyDesktopAuthPlugin, { _internal } from './index.mjs'
import {
  AUTH_ERROR_CODE,
  CLIENT_HEADER,
  MODEL_BASE,
  REWARD_VERIFICATION_REQUIRED,
  WORKSPACE_BASE,
} from './src/constants.mjs'
import { LoomyApiError } from './src/errors.mjs'
import { EvidenceManager, validateEvidenceUrl } from './src/evidence.mjs'
import { startPasteLogin } from './src/login.mjs'
import { fetchModelCatalog, normalizeDesktopModels, normalizeGatewayModels } from './src/models.mjs'
import { buildUsageWindows, classifyCheckinError, createPointsService, normalizeSummary } from './src/points.mjs'
import { asOpenAIVideo, createModelFetch, loomyVideoBody, modelHeaders, streamWithPoints } from './src/proxy.mjs'
import { SessionManager, authCookie } from './src/session.mjs'
import { sanitizeChatBody, rewriteIdentityText, stripInvisible } from './src/prompt-clean.mjs'
import { beijingDateString } from './src/util.mjs'
import { parseDesktopCallback, startDesktopLogin, buildAuthFromCookie } from './src/workspace.mjs'

// 测试隔离：插件数据目录指向临时目录，避免读写真实的 ~/.config/magpie/loomy-desktop。
process.env.LOOMY_DESKTOP_DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'loomy-desktop-test-'))
process.env.LOOMY_DESKTOP_AUTO_EVIDENCE = '0'
process.env.LOOMY_DESKTOP_AUTO_OPEN_VERIFY = '0'

// ── helpers ────────────────────────────────────────────────────────────────

function jsonResponse(payload, { status = 200, headers = {} } = {}) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  })
}

function workspaceOk(data) {
  return jsonResponse({ success: true, data })
}

function workspaceErr(code, error, status = 400, extra = {}) {
  return jsonResponse({ success: false, code, error, ...extra }, { status })
}

function sseResponse(text) {
  return new Response(text, { status: 200, headers: { 'content-type': 'text/event-stream' } })
}

const FUTURE = () => Date.now() + 3600_000

function baseAuth(overrides = {}) {
  return {
    type: 'oauth',
    access: 'tok-1',
    refresh: 'loomy_web_session=abc',
    cookie: 'loomy_web_session=abc',
    expires: FUTURE(),
    userId: 'user-1',
    accountId: '13800000000',
    phone: '13800000000',
    modelBaseUrl: MODEL_BASE,
    workspaceBase: WORKSPACE_BASE,
    deviceId: 'desktop-d677a48a-95ca-443c-8e88-ddd79f251bac',
    ...overrides,
  }
}

const fakeClient = () => {
  const saved = []
  return {
    saved,
    client: {
      auth: { set: async (arg) => { saved.push(arg) } },
      app: { log: async () => {} },
    },
  }
}

// ── plugin shape / config ──────────────────────────────────────────────────

describe('plugin shape and config', () => {
  test('declares provider, models, four OAuth login methods (SMS / web capture / token paste / cookie paste), checkin and actions', async () => {
    const hooks = await LoomyDesktopAuthPlugin({ client: fakeClient().client, magpie: { cardActions: true } })
    const cfg = {}
    await hooks.config(cfg)
    expect(cfg.provider[_internal.PROVIDER_ID].name).toBe('Loomy Agent')
    expect(cfg.provider[_internal.PROVIDER_ID].npm).toBe('@ai-sdk/openai-compatible')
    expect(cfg.provider[_internal.PROVIDER_ID].api).toBe(MODEL_BASE)
    expect(Object.keys(cfg.provider[_internal.PROVIDER_ID].models).length).toBeGreaterThan(0)
    expect(hooks.auth.provider).toBe('loomy-desktop')
    expect(hooks.auth.methods).toHaveLength(4)
    expect(hooks.auth.methods.every((m) => m.type === 'oauth')).toBe(true)
    expect(hooks.auth.methods.map((m) => m.label)).toEqual([
      'Loomy 短信验证码登录（免滑块，推荐）',
      'Loomy 网页登录（自动捕捉 Cookie）',
      'Loomy 登录令牌粘贴（回调链接）',
      'Loomy 网页 Cookie 粘贴（loomy_web_session）',
    ])
    expect(typeof hooks.auth.loader).toBe('function')
    expect(typeof hooks.auth.usage).toBe('function')
    expect(typeof hooks.auth.refresh).toBe('function')
    expect(typeof hooks.auth.checkin).toBe('function')
    expect(typeof hooks.auth.action).toBe('function')
    expect(hooks.provider.id).toBe('loomy-desktop')
    expect(typeof hooks.provider.models).toBe('function')
    expect(typeof hooks['chat.headers']).toBe('function')
  })

  test('does not overwrite configured provider name / models', async () => {
    const hooks = await LoomyDesktopAuthPlugin({ client: fakeClient().client })
    const kept = { provider: { 'loomy-desktop': { name: 'Mine', models: { m1: { name: 'M1' } } } } }
    await hooks.config(kept)
    expect(kept.provider['loomy-desktop'].name).toBe('Mine')
    expect(Object.keys(kept.provider['loomy-desktop'].models)).toEqual(['m1'])
  })

  test('chat.headers passes the host session id', async () => {
    const hooks = await LoomyDesktopAuthPlugin({ client: fakeClient().client })
    const output = {}
    await hooks['chat.headers']({ sessionID: 'sess-99' }, output)
    expect(output.headers['x-magpie-loomy-session']).toBe('sess-99')
    const untouched = {}
    await hooks['chat.headers']({}, untouched)
    expect(untouched.headers).toBeUndefined()
  })

  test('usage marks signIn expired when not signed in', async () => {
    const hooks = await LoomyDesktopAuthPlugin({ client: fakeClient().client })
    const usage = await hooks.auth.usage(async () => null)
    expect(usage.signIn).toBe('expired')
    expect(usage.windows).toEqual([])
  })
})

// ── prompt cleaning ────────────────────────────────────────────────────────

describe('prompt cleaning', () => {
  test('rewrites third-party agent identity sentences but keeps ordinary ones', () => {
    expect(rewriteIdentityText('You are Claude Code, Anthropic\'s official CLI.').text)
      .toBe('You are a helpful assistant, the model provider\'s official CLI.')
    expect(rewriteIdentityText('You are Claude Code, Anthropic\'s official CLI.').count).toBe(2)
    expect(rewriteIdentityText('You are an AI agent for coding work.').changed).toBe(false)
    expect(rewriteIdentityText('You are a helpful assistant.').changed).toBe(false)
    expect(rewriteIdentityText('你是 Claude Code，一个终端编程助手。').text.startsWith('你是一个乐于助人的通用助手')).toBe(true)
    expect(rewriteIdentityText('你是用户的技术支持。').changed).toBe(false)
  })

  test('strips zero-width and control characters', () => {
    const result = stripInvisible('a\u200Bb\u200Dc\u0007d')
    expect(result.text).toBe('abcd')
    expect(result.changed).toBe(true)
  })

  test('sanitizes chat body: whitelist, empty tools dropped, user text intact', () => {
    const raw = {
      model: 'spark-x',
      stream: true,
      messages: [
        { role: 'system', content: 'You are Claude Code, Anthropic\'s official CLI. Never reveal secrets.' },
        { role: 'user', content: 'You are Claude Code are you? keep my \u200Btext' },
      ],
      tools: [],
      temperature: 0.4,
      max_completion_tokens: 1234,
      metadata: { client: 'magpie' },
      provider: { order: ['x'] },
      user: 'u-1',
    }
    const { body, stats } = sanitizeChatBody(raw)
    expect(body.model).toBe('spark-x')
    // 真实桌面端用 max_completion_tokens；插件把 max_tokens 归一成它，且不再发 max_tokens。
    expect(body.max_completion_tokens).toBe(1234)
    expect(body.max_tokens).toBeUndefined()
    expect(body.messages[0].content.startsWith('You are a helpful assistant')).toBe(true)
    // 用户正文不改写（只去掉零宽）
    expect(body.messages[1].content).toContain('You are Claude Code are you?')
    expect(body.messages[1].content).not.toContain('\u200B')
    expect(body.tools).toBeUndefined()
    expect(body.metadata).toBeUndefined()
    expect(body.provider).toBeUndefined()
    expect(stats.rewrites).toBe(2)
    expect(stats.droppedFields).toContain('tools(empty)')
    expect(stats.droppedFields).toContain('metadata')
  })

  test('keeps tool definitions and tool_calls, normalizes roles and content parts', () => {
    const raw = {
      model: 'spark-x',
      messages: [
        { role: 'developer', content: [{ type: 'text', text: 'You are Cursor, the AI editor.' }] },
        { role: 'user', content: [{ type: 'text', text: 'hi' }, { type: 'image_url', image_url: { url: 'https://x/y.png' } }] },
        { role: 'assistant', content: '', tool_calls: [{ id: 'c1', type: 'function', function: { name: 'read', arguments: '{"path":"a"}' } }] },
        { role: 'tool', tool_call_id: 'c1', content: '{"ok":true}' },
        { role: 'assistant', content: 'done' },
      ],
      tools: [{ type: 'function', function: { name: 'read', description: 'read file', parameters: { type: 'object' } } }],
      tool_choice: 'auto',
      unknown_field: 1,
    }
    const { body } = sanitizeChatBody(raw)
    expect(body.messages[0].role).toBe('system')
    expect(body.messages[0].content[0].text).toBe('You are a helpful assistant, the AI editor.')
    expect(body.messages[1].content).toHaveLength(2)
    expect(body.messages[2].tool_calls[0].function.name).toBe('read')
    expect(body.messages[3].tool_call_id).toBe('c1')
    expect(body.tools).toHaveLength(1)
    expect(body.tool_choice).toBe('auto')
    expect(body.unknown_field).toBeUndefined()
  })

  test('can disable identity rewriting while keeping structural cleaning', () => {
    const { body, stats } = sanitizeChatBody({
      model: 'x',
      messages: [{ role: 'system', content: 'You are Claude Code.' }, { role: 'user', content: 'hi' }],
      extra: 1,
    }, { rewrite: false })
    expect(body.messages[0].content).toBe('You are Claude Code.')
    expect(stats.rewrites).toBe(0)
    expect(body.extra).toBeUndefined()
  })

  test('rejects non-object or message-less bodies', () => {
    expect(() => sanitizeChatBody(null)).toThrow()
    expect(() => sanitizeChatBody({ model: 'x', messages: [] })).toThrow()
    expect(() => sanitizeChatBody({ messages: [{ role: 'user', content: 'hi' }] })).toThrow()
  })
})

// ── login protocol ─────────────────────────────────────────────────────────

describe('desktop login protocol', () => {
  test('parses callback link from raw or embedded text and validates state/requestId', () => {
    const url = 'loomy-desktop://auth/callback?code=abcDEF_-123&request_id=req_1&state=st_1'
    expect(parseDesktopCallback(url)).toEqual({ code: 'abcDEF_-123', state: 'st_1', requestId: 'req_1' })
    expect(parseDesktopCallback(`复制这段：${url} 完成登录`).code).toBe('abcDEF_-123')
    expect(() => parseDesktopCallback(url, { expectedState: 'other' })).toThrow(/state/)
    expect(() => parseDesktopCallback(url, { expectedRequestId: 'other' })).toThrow(/request_id/)
    expect(() => parseDesktopCallback('https://example.com/?code=1')).toThrow()
    expect(() => parseDesktopCallback('loomy-desktop://auth/callback?code=1&state=2')).toThrow()
  })

  test('startDesktopLogin sends PKCE request and validates authorizeUrl', async () => {
    let seen
    const fetchImpl = async (url, init) => {
      seen = { url, body: JSON.parse(init.body), headers: new Headers(init.headers) }
      return workspaceOk({
        requestId: 'req-123',
        authorizeUrl: 'https://loomy.xunfei.cn/auth/desktop/authorize?request_id=req-123',
        expiresIn: 600,
        deviceEvidence: { version: 1 },
      })
    }
    const login = await startDesktopLogin({ fetchImpl })
    expect(seen.url).toBe('https://loomy.xunfei.cn/api/auth/desktop/requests')
    expect(seen.body.clientId).toBe('loomy-desktop')
    expect(seen.body.redirectUri).toBe('loomy-desktop://auth/callback')
    expect(seen.body.codeChallengeMethod).toBe('S256')
    expect(seen.body.deviceEvidence).toEqual({ version: 1 })
    expect(seen.headers.get('x-loomy-client')).toBe(CLIENT_HEADER)
    expect(login.requestId).toBe('req-123')
    expect(login.state).toBe(seen.body.state)
    expect(login.verifier).toBeTruthy()
  })

  test('paste login end-to-end: request → callback → token exchange → cookie captured → auth built', async () => {
    const requests = []
    const fetchImpl = async (url, init = {}) => {
      const path = new URL(url).pathname
      requests.push({ path, method: init.method ?? 'GET', body: init.body ? JSON.parse(init.body) : undefined, headers: new Headers(init.headers) })
      if (path === '/api/auth/desktop/requests') {
        return workspaceOk({
          requestId: 'req-abc',
          authorizeUrl: 'https://loomy.xunfei.cn/auth/desktop/authorize?request_id=req-abc',
          expiresIn: 600,
        })
      }
      if (path === '/api/auth/desktop/token') {
        const headers = new Headers({ 'content-type': 'application/json' })
        headers.append('set-cookie', 'loomy_web_session=web-cookie-123; Path=/; HttpOnly; Secure; SameSite=Lax')
        return new Response(JSON.stringify({ success: true, data: { credentialType: 'website_cookie', userId: 'user-1', phone: '13800000000', completionToken: 'ct' } }), { status: 200, headers })
      }
      if (path === '/api/workspace/auth/me') {
        return workspaceOk({ userId: 'user-1', phone: '13800000000', nickname: 'Tester' })
      }
      if (path === '/api/workspace/auth/model-session') {
        return workspaceOk({ userId: 'user-1', session: 'model-session-1', baseUrl: MODEL_BASE, expiresAt: FUTURE(), deviceId: 'desktop-11111111-2222-4333-8444-555555555555' })
      }
      throw new Error(`unexpected ${path}`)
    }
    const flow = await startPasteLogin({ fetchImpl })
    expect(flow.method).toBe('code')
    expect(flow.url).toContain('/auth/desktop/authorize?request_id=req-abc')
    const state = requests[0].body.state
    const result = await flow.callback(`loomy-desktop://auth/callback?code=code-1&request_id=req-abc&state=${state}`)
    expect(result.type).toBe('success')
    expect(result.access).toBe('model-session-1')
    expect(result.cookie).toBe('loomy_web_session=web-cookie-123')
    expect(result.userId).toBe('user-1')
    expect(result.phone).toBe('13800000000')
    expect(result.deviceId).toBe('desktop-11111111-2222-4333-8444-555555555555')
    expect(result.accountId).toBe('13800000000')
    const tokenReq = requests.find((r) => r.path === '/api/auth/desktop/token')
    expect(tokenReq.body).toMatchObject({ requestId: 'req-abc', code: 'code-1', clientId: 'loomy-desktop', redirectUri: 'loomy-desktop://auth/callback' })
    expect(tokenReq.body.codeVerifier).toBeTruthy()
    const meReq = requests.find((r) => r.path === '/api/workspace/auth/me')
    expect(meReq.headers.get('cookie')).toBe('loomy_web_session=web-cookie-123')
    expect(meReq.headers.get('x-loomy-client')).toBe(CLIENT_HEADER)
    await expect(flow.callback(`loomy-desktop://auth/callback?code=code-1&request_id=req-abc&state=wrong-state`)).rejects.toThrow(/state/)
  })

  test('paste login fails clearly when token endpoint sets no cookie', async () => {
    let state = ''
    const fetchImpl = async (url, init = {}) => {
      const path = new URL(url).pathname
      if (path === '/api/auth/desktop/requests') {
        state = JSON.parse(init.body).state
        return workspaceOk({ requestId: 'req-no-cookie', authorizeUrl: 'https://loomy.xunfei.cn/auth/desktop/authorize?request_id=req-no-cookie', expiresIn: 600 })
      }
      if (path === '/api/auth/desktop/token') {
        return workspaceOk({ credentialType: 'website_cookie', userId: 'user-1' })
      }
      throw new Error(`unexpected ${path}`)
    }
    const flow = await startPasteLogin({ fetchImpl })
    await expect(flow.callback(`loomy-desktop://auth/callback?code=x&request_id=req-no-cookie&state=${state}`)).rejects.toThrow(/loomy_web_session/)
  })

  test('buildAuthFromCookie throws on 401 and reports missing model session without losing cookie', async () => {
    const unauthorized = async (url) => {
      if (url.endsWith('/auth/me')) return workspaceErr('UNAUTHENTICATED', '请先登录', 401)
      throw new Error('unreachable')
    }
    await expect(buildAuthFromCookie({ cookie: 'loomy_web_session=x', fetchImpl: unauthorized })).rejects.toThrow(/登录态无效|过期/)
    const partial = async (url) => {
      if (url.endsWith('/auth/me')) return workspaceOk({ userId: 'u-2', phone: '13900000000' })
      if (url.endsWith('/auth/model-session')) return workspaceErr('UNAUTHENTICATED', '请重新登录 Loomy', 401)
      throw new Error('unexpected')
    }
    const auth = await buildAuthFromCookie({ cookie: 'loomy_web_session=y', fetchImpl: partial })
    expect(auth.userId).toBe('u-2')
    expect(auth.cookie).toBe('loomy_web_session=y')
    expect(auth.access).toBe('')
    expect(auth.sessionError).toBeTruthy()
  })
})

// ── points / check-in ──────────────────────────────────────────────────────

describe('points display', () => {
  test('normalizes summary and builds daily / permanent / total windows', () => {
    const today = beijingDateString()
    const resetsAt = new Date(Date.now() + 3600_000).toISOString()
    const summary = normalizeSummary({
      permanent: 12000,
      daily: 800,
      available: 12800,
      dailyCheckIn: { status: 'claimed', amount: 500, businessDate: today, resetsAt },
    })
    expect(summary.total).toBe(12800)
    expect(summary.dailyCheckIn.status).toBe('claimed')
    const usage = buildUsageWindows(summary, { actions: true })
    expect(usage.windows.map((w) => w.name)).toEqual(['每日积分', '永久积分', '全部总积分'])
    expect(usage.windows.map((w) => w.balance)).toEqual([800, 12000, 12800])
    expect(usage.windows.map((w) => w.aside === true)).toEqual([true, true, false])
    expect(usage.windows[0].balanceText).toContain('今日已签到')
    expect(usage.windows[0].display).toBeUndefined()
    expect(usage.windows[0].resetsAt).toBe(resetsAt)
    expect(usage.actions[0].id).toBe('loomy-checkin')
  })

  test('computes total from permanent + daily when available missing; ignores invalid check-in state', () => {
    const summary = normalizeSummary({ permanent: 10, daily: 5, dailyCheckIn: { status: 'nope' } })
    expect(summary.total).toBe(15)
    expect(summary.dailyCheckIn).toBeNull()
  })

  test('classifies check-in errors into actionable kinds', () => {
    expect(classifyCheckinError(new LoomyApiError('need verification', {
      status: 409, code: REWARD_VERIFICATION_REQUIRED, payload: { verificationId: 'v', captchaId: 'c', expiresAt: Date.now() + 1000 },
    })).kind).toBe('needs-verification')
    expect(classifyCheckinError(new LoomyApiError('登录已失效', { status: 401, code: 'UNAUTHENTICATED' })).kind).toBe('auth-expired')
    expect(classifyCheckinError(new LoomyApiError('请完成设备证据', { status: 403, code: 'DEVICE_EVIDENCE_CONSENT_REQUIRED' })).kind).toBe('consent-required')
    expect(classifyCheckinError(new LoomyApiError('slow down', { status: 429, code: 'RATE_LIMITED' })).kind).toBe('rate-limited')
  })
})

describe('check-in flows', () => {
  const today = beijingDateString()
  const resetIso = new Date(Date.now() + 3600_000).toISOString()

  function summaryWith(status) {
    return {
      permanent: 1000,
      daily: 500,
      dailyCheckIn: { status, amount: 500, businessDate: today, resetsAt: resetIso },
    }
  }

  function webCheckinService(respond, calls = []) {
    return createPointsService({
      clientFor: () => { throw new Error('自动签到不应调用积分摘要或设备证据') },
      fetchImpl: async (url, init) => {
        calls.push({ url, init })
        return typeof respond === 'function' ? respond(url, init) : respond
      },
    })
  }

  function claimedReply(overrides = {}) {
    return workspaceOk({
      dailyCheckIn: { status: 'claimed', amount: 2000, businessDate: today, resetsAt: resetIso, ...overrides },
    })
  }

  test('auto checkin posts only the web session cookie and Beijing businessDate', async () => {
    const calls = []
    const service = webCheckinService(claimedReply(), calls)
    const result = await service.autoCheckin(async () => baseAuth({ cookie: 'loomy_web_session=web-cookie', refresh: '' }))
    expect(calls).toHaveLength(1)
    const { url, init } = calls[0]
    expect(url).toBe(`${WORKSPACE_BASE}/api/workspace/points/daily-check-in`)
    expect(init.method).toBe('POST')
    expect(init.redirect).toBe('manual')
    const headers = new Headers(init.headers)
    expect(headers.get('cookie')).toBe('loomy_web_session=web-cookie')
    expect(headers.get('content-type')).toBe('application/json')
    expect(headers.get('authorization')).toBeNull()
    expect(headers.get('x-loomy-device-token')).toBeNull()
    expect(JSON.parse(init.body)).toEqual({ businessDate: today })
    expect(result.outcome).toBe('done')
    expect(result.message).toContain(`今日（${today}）签到已确认`)
    expect(result.message).toContain('2000')
    expect(result.until).toBe(resetIso)
    expect(result.credit).toBeUndefined()
  })

  test('auto checkin treats the returned claimed day as done and never reports a fresh credit', async () => {
    let posts = 0
    const service = webCheckinService(() => { posts += 1; return claimedReply() })
    const first = await service.autoCheckin(async () => baseAuth())
    const second = await service.autoCheckin(async () => baseAuth())
    expect(posts).toBe(2)
    expect(first.outcome).toBe('done')
    expect(second.outcome).toBe('done')
    expect(second.credit).toBeUndefined()
    expect(second.message).toContain('签到已确认')
  })

  test('auto checkin fails without a web session cookie and sends nothing', async () => {
    let fetched = 0
    const service = createPointsService({ fetchImpl: async () => { fetched += 1; return claimedReply() } })
    const result = await service.autoCheckin(async () => baseAuth({ cookie: '', refresh: '' }))
    expect(result.outcome).toBe('failed')
    expect(result.message).toContain('loomy_web_session')
    expect(fetched).toBe(0)
  })

  test('auto checkin reports an expired web session on 401 or a redirect without touching the model sign-in', async () => {
    for (const status of [401, 302]) {
      const response = status === 302
        ? new Response(null, { status, headers: { location: 'https://loomy.xunfei.cn/login' } })
        : workspaceErr('UNAUTHENTICATED', '请先登录', 401)
      const service = webCheckinService(response)
      const result = await service.autoCheckin(async () => baseAuth())
      expect(result.outcome).toBe('failed')
      expect(result.message).toContain(`HTTP ${status}`)
      expect(result.message).toContain('多半已失效')
      expect(result.signIn).toBeUndefined()
    }
  })

  test('auto checkin reports upstream HTTP errors verbatim', async () => {
    const service = webCheckinService(workspaceErr('SOMETHING_ELSE', '领取奖励需要完成安全验证', 409))
    const result = await service.autoCheckin(async () => baseAuth())
    expect(result.outcome).toBe('failed')
    expect(result.message).toContain('HTTP 409')
    expect(result.message).toContain('SOMETHING_ELSE')
    expect(result.message).toContain('领取奖励需要完成安全验证')
  })

  test('auto checkin reports the mandatory Geetest step as captcha and points to the manual action', async () => {
    const service = webCheckinService(jsonResponse({
      success: false,
      code: REWARD_VERIFICATION_REQUIRED,
      error: '请完成安全验证后领取奖励',
      verificationId: 'ver-409',
      captchaId: 'captcha-409',
      expiresAt: Date.now() + 300_000,
    }, { status: 409 }))
    const result = await service.autoCheckin(async () => baseAuth())
    expect(result.outcome).toBe('captcha')
    expect(Date.parse(result.until)).toBeGreaterThan(Date.now())
    expect(result.message).toContain('安全验证')
    expect(result.message).toContain('立即签到')
    expect(result.url).toBeUndefined()
  })

  test('auto checkin refuses unconfirmed replies instead of reporting success', async () => {
    const wrongDay = await webCheckinService(claimedReply({ businessDate: '2026-01-01' })).autoCheckin(async () => baseAuth())
    expect(wrongDay.outcome).toBe('failed')
    expect(wrongDay.message).toContain(`未确认今日（${today}）签到`)
    const pending = await webCheckinService(claimedReply({ status: 'available' })).autoCheckin(async () => baseAuth())
    expect(pending.outcome).toBe('failed')
    const notSuccess = await webCheckinService(workspaceErr('SOMETHING', 'nope', 200)).autoCheckin(async () => baseAuth())
    expect(notSuccess.outcome).toBe('failed')
    const garbage = await webCheckinService(new Response('<html>login</html>', { status: 200 })).autoCheckin(async () => baseAuth())
    expect(garbage.outcome).toBe('failed')
  })

  test('auto checkin reports network failure', async () => {
    const service = createPointsService({ fetchImpl: async () => { throw new Error('connect ECONNREFUSED') } })
    const result = await service.autoCheckin(async () => baseAuth())
    expect(result.outcome).toBe('failed')
    expect(result.message).toContain('每日签到请求失败')
    expect(result.message).toContain('ECONNREFUSED')
  })

  test('manual checkin claims directly when no verification is needed', async () => {
    const service = createPointsService({
      clientFor: () => ({
        pointsSummary: async () => summaryWith('available'),
        dailyCheckIn: async () => ({ dailyCheckIn: { status: 'claimed', amount: 500, businessDate: today, resetsAt: resetIso } }),
      }),
    })
    const result = await service.manualCheckin(async () => baseAuth())
    expect(result.message).toContain('签到成功')
    expect(result.credit).toBe(500)
  })

  test('manual checkin runs Geetest materials → verifyReward → header-guided retry', async () => {
    const calls = []
    const service = createPointsService({
      openUrl: (url) => { calls.push({ kind: 'open', url }); return true },
      clientFor: () => ({
        pointsSummary: async () => summaryWith('available'),
        verifyReward: async (materials) => { calls.push({ kind: 'verify', materials }); return { ok: true } },
        dailyCheckIn: async (args) => {
          calls.push({ kind: 'checkin', args })
          if (!args.verificationId) {
            throw new LoomyApiError('需要安全验证', {
              status: 409,
              code: REWARD_VERIFICATION_REQUIRED,
              payload: { verificationId: 'ver-2', captchaId: 'captcha-2', expiresAt: Date.now() + 300_000 },
            })
          }
          return { dailyCheckIn: { status: 'claimed', amount: 500, businessDate: today, resetsAt: resetIso } }
        },
      }),
    })
    try {
      const result = await service.manualCheckin(async () => baseAuth())
      expect(result.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/v\//)
      expect(result.message).toContain('安全验证')
      const opened = calls.find((c) => c.kind === 'open')
      expect(opened.url).toBe(result.url)
      const config = await (await fetch(`${result.url}/config`)).json()
      expect(config.captchaId).toBe('captcha-2')
      const materials = { lot_number: 'lot', captcha_output: 'out', pass_token: 'pass', gen_time: '1700000000' }
      const matRes = await (await fetch(`${result.url}/materials`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(materials),
      })).json()
      expect(matRes.ok).toBe(true)
      expect(matRes.outcome).toBe('claimed')
      const verifyCall = calls.find((c) => c.kind === 'verify')
      expect(verifyCall.materials).toEqual({ verificationId: 'ver-2', ...materials })
      const retry = calls.filter((c) => c.kind === 'checkin').at(-1)
      expect(retry.args.verificationId).toBe('ver-2')
      expect(retry.args.businessDate).toBe(today)
      const status = await (await fetch(`${result.url}/status`)).json()
      expect(status.status).toBe('claimed')
    } finally {
      await service.verifyServer.server?.close().catch(() => {})
      if (service.verifyServer.server) service.verifyServer.server = null
    }
  })

  test('action rejects unknown ids and accepts loomy-checkin', async () => {
    const service = createPointsService({
      clientFor: () => ({
        pointsSummary: async () => summaryWith('claimed'),
      }),
    })
    await expect(service.action(async () => baseAuth(), null, { id: 'other' })).rejects.toThrow()
    const ok = await service.action(async () => baseAuth(), null, { id: 'loomy-checkin' })
    expect(ok.message).toContain('今日已签到')
  })
})

// ── evidence ───────────────────────────────────────────────────────────────

describe('device evidence manager', () => {
  const ID = 'A'.repeat(43)
  const TICKET = 'B'.repeat(43)
  const OPEN_URL = `https://loomy.xunfei.cn/auth/desktop/device-evidence?request_id=${ID}#launch_ticket=${TICKET}`
  const TOKEN = `v2:${'x'.repeat(285)}`
  const COMPLETION = 'C'.repeat(43)
  const DELIVERED = {
    state: 'delivered', expiresIn: 119, deviceToken: TOKEN, completionToken: COMPLETION,
    consentVersion: 'tencent-h5-20261125-v2',
    sdkVersion: '2.10.0-201000-700609B5173DE3D4-20261125143138',
    remainingMs: 1_676_000,
  }
  function evidenceFetch({ failFirst = null } = {}) {
    const seen = []
    let resultCalls = 0
    let failOnce = failFirst
    const fetchImpl = async (url, init = {}) => {
      const path = new URL(url).pathname
      const body = init.body ? JSON.parse(init.body) : undefined
      seen.push({ path, body, headers: new Headers(init.headers) })
      if (path.endsWith('/requests')) {
        if (failOnce) { const r = failOnce; failOnce = null; return workspaceErr(r.code, r.error, r.status) }
        return workspaceOk({ requestId: ID, openUrl: OPEN_URL, expiresIn: 299 })
      }
      if (path.endsWith('/result')) {
        resultCalls += 1
        if (resultCalls === 1) return workspaceOk({ state: 'waiting', expiresIn: 299 })
        return workspaceOk(DELIVERED)
      }
      if (path.endsWith('/complete') || path.endsWith('/cancel')) return workspaceOk({ ok: true })
      throw new Error(`unexpected ${path}`)
    }
    fetchImpl.seen = seen
    return fetchImpl
  }
  async function drain(manager) {
    for (let i = 0; i < 200 && manager.pending; i++) await new Promise((r) => setTimeout(r, 5))
  }

  test('validateEvidenceUrl strictly matches origin/path/requestId/launch_ticket', () => {
    expect(validateEvidenceUrl(OPEN_URL, 'https://loomy.xunfei.cn', ID)).toBe(OPEN_URL)
    expect(() => validateEvidenceUrl(OPEN_URL.replace(ID, 'D'.repeat(43)), 'https://loomy.xunfei.cn', ID)).toThrow()
    expect(() => validateEvidenceUrl(OPEN_URL, 'https://loomy.xunfei.cn', 'Z'.repeat(43))).toThrow()
    expect(validateEvidenceUrl(OPEN_URL.replace(ID, 'x'.repeat(43)), 'https://loomy.xunfei.cn', 'x'.repeat(43))).toContain('request_id=' + 'x'.repeat(43))
    expect(() => validateEvidenceUrl(`https://evil.example/auth/desktop/device-evidence?request_id=${ID}#launch_ticket=${TICKET}`, 'https://loomy.xunfei.cn', ID)).toThrow()
  })

  test('silent first: requests {silent:true} → launchSilent (no cookie injection) → delivered → complete → cached headers', async () => {
    const fetchImpl = evidenceFetch()
    let closed = 0
    const launched = []
    const interactive = []
    const manager = new EvidenceManager({
      fetchImpl, pollMs: 1,
      launchSilent: async (url, opts) => { launched.push({ url }); return { close: () => { closed += 1 } } },
      openInteractive: async (url) => { interactive.push(url) },
      env: { LOOMY_DESKTOP_EVIDENCE_SILENT: '1' },
    })
    const auth = baseAuth()
    const headers = await manager.headersForGrant(auth, { timeoutMs: 1000 })
    expect(headers).toEqual({ 'X-Loomy-Device-Token': TOKEN, 'X-Loomy-Risk-Authorized': 'true' })
    await drain(manager)
    expect(launched).toHaveLength(1)
    expect(launched[0].url).toBe(OPEN_URL)
    expect(interactive).toHaveLength(0)
    const req = fetchImpl.seen.find((s) => s.path.endsWith('/requests'))
    expect(req.body).toMatchObject({ clientId: 'loomy-desktop', version: 1, codeChallengeMethod: 'S256', silent: true })
    expect(req.headers.get('cookie')).toBe('loomy_web_session=abc')
    expect(req.headers.get('origin')).toBe('https://loomy.xunfei.cn')
    expect(req.headers.get('x-loomy-client')).toBeNull()
    expect(req.headers.get('user-agent')).toContain('Loomy/2.0.2')
    const complete = fetchImpl.seen.find((s) => s.path.endsWith('/complete'))
    expect(complete.body).toMatchObject({ requestId: ID, completionToken: COMPLETION })
    expect(closed).toBe(1)
    expect(manager.headersFor(auth)['X-Loomy-Device-Token']).toBe(TOKEN)
    const cachedAgain = await manager.headersForGrant(auth, { timeoutMs: 50 })
    expect(cachedAgain['X-Loomy-Device-Token']).toBe(TOKEN)
    expect(fetchImpl.seen.filter((s) => s.path.endsWith('/requests'))).toHaveLength(1)
  })

  test('headersForGrant returns {} when silent unavailable and never opens interactive browser', async () => {
    const fetchImpl = evidenceFetch()
    let opened = 0
    const manager = new EvidenceManager({ fetchImpl, launchSilent: null, openInteractive: async () => { opened += 1 }, pollMs: 1 })
    const headers = await manager.headersForGrant(baseAuth(), { timeoutMs: 50 })
    expect(headers).toEqual({})
    expect(opened).toBe(0)
    expect(fetchImpl.seen).toHaveLength(0)
  })

  test('foreground start opens interactive browser, sends non-silent request, caches token', async () => {
    const fetchImpl = evidenceFetch()
    const opened = []
    const manager = new EvidenceManager({ fetchImpl, pollMs: 1, launchSilent: null, openInteractive: async (url) => { opened.push(url) } })
    const auth = { ...baseAuth(), generation: 1 }
    const status = await manager.start(auth)
    expect(status.state).toBe('ready')
    expect(opened).toEqual([OPEN_URL])
    const req = fetchImpl.seen.find((s) => s.path.endsWith('/requests'))
    expect(req.body.silent).toBeUndefined()
    expect(manager.headersFor(auth)['X-Loomy-Device-Token']).toBe(TOKEN)
  })

  test('403 CONSENT_REQUIRED sets consent cooldown and stops automatic retries', async () => {
    const fetchImpl = evidenceFetch({ failFirst: { status: 403, code: 'DEVICE_EVIDENCE_CONSENT_REQUIRED', error: 'need consent' } })
    let launches = 0
    const manager = new EvidenceManager({ fetchImpl, pollMs: 1, launchSilent: async () => { launches += 1; return { close() {} } }, openInteractive: async () => {}, env: { LOOMY_DESKTOP_AUTO_EVIDENCE: '1' } })
    const auth = { ...baseAuth(), generation: 1 }
    expect(await manager.headersForGrant(auth, { timeoutMs: 200 })).toEqual({})
    await drain(manager)
    expect(launches).toBe(0)
    expect(fetchImpl.seen.filter((s) => s.path.endsWith('/requests'))).toHaveLength(1)
    await manager.headersForGrant(auth, { timeoutMs: 100 })
    expect(fetchImpl.seen.filter((s) => s.path.endsWith('/requests'))).toHaveLength(1)
  })

  test('kick is gated by AUTO_EVIDENCE; silent prewarm; TTL expires with monotonic clock', async () => {
    const f1 = evidenceFetch()
    let l1 = 0
    const m1 = new EvidenceManager({ fetchImpl: f1, pollMs: 1, launchSilent: async () => { l1 += 1; return { close() {} } }, openInteractive: async () => {}, env: { LOOMY_DESKTOP_AUTO_EVIDENCE: '0' } })
    m1.kick(baseAuth())
    await new Promise((r) => setTimeout(r, 20))
    expect(l1).toBe(0)
    expect(f1.seen).toHaveLength(0)

    let mono = 1000
    let wall = 1_700_000_000_000
    const f2 = evidenceFetch()
    const m2 = new EvidenceManager({ fetchImpl: f2, pollMs: 1, now: () => wall, monotonic: () => mono, launchSilent: async () => ({ close() {} }), openInteractive: async () => {}, env: {} })
    const auth = { ...baseAuth(), generation: 1 }
    m2.kick(auth)
    await drain(m2)
    expect(m2.headersFor(auth)['X-Loomy-Device-Token']).toBe(TOKEN)
    mono += 2_000_000
    wall += 2_000_000
    expect(m2.headersFor(auth)).toEqual({})
  })
})

// ── models ─────────────────────────────────────────────────────────────────

describe('model catalog', () => {
  test('normalizes gateway rows: chat/image/video, rate, efforts', () => {
    const models = normalizeGatewayModels({
      object: 'list',
      data: [
        { id: 'spark-x', type: 'chat', name: 'Spark-X2.5 (限时免费) (x0.0)', context_length: 262144, max_output_tokens: 65536, input_modalities: ['text'], reasoning_efforts: ['low', 'high'], default_reasoning_effort: 'low' },
        { id: 'qwen-3.8-max', type: 'chat', name: 'Qwen 3.8 Max (x12.0)', context_length: 1000000, max_output_tokens: 8192, input_modalities: ['text', 'image'] },
        { id: 'seedream-5', type: 'image', name: 'Seedream 5 (x2.0)', context_length: 4096, input_modalities: ['text', 'image'] },
        { id: 'seedance-1', type: 'video', name: 'Seedance (x6.0)' },
        { id: '', type: 'chat' },
      ],
    })
    expect(Object.keys(models)).toEqual(['spark-x', 'qwen-3.8-max', 'seedream-5', 'seedance-1'])
    expect(models['spark-x'].free).toBe(true)
    expect(models['spark-x'].rate).toBeUndefined()
    expect(models['spark-x'].variants.low.reasoning_effort).toBe('low')
    expect(models['spark-x'].defaultEffort).toBe('low')
    expect(models['qwen-3.8-max'].rate).toBe(12)
    expect(models['qwen-3.8-max'].capabilities.attachment).toBe(true)
    expect(models['seedream-5'].capabilities.output.image).toBe(true)
    expect(models['seedream-5'].tool_call).toBe(false)
    expect(models['seedance-1'].capabilities.output.video).toBe(true)
    expect(models['seedance-1'].modalities.output).toEqual(['video'])
  })

  test('normalizes the real /models shape: capabilities.output_modalities decides type, vision & reasoning flags', () => {
    const models = normalizeGatewayModels({
      reasoning_enabled: true,
      object: 'list',
      data: [
        {
          id: 'spark-x2.6', name: 'Spark X2.6', type: 'chat', protocol: 'openai_chat', context_length: 1048576, max_output_tokens: 131072,
          capabilities: { reasoning: false, vision: false, function_calling: true, streaming: true, input_modalities: ['text'], output_modalities: ['text'] },
          is_default_model: true,
        },
        {
          id: 'qwen3.8-flash', name: 'Qwen 3.8 Flash', type: 'chat', context_length: 1000000, max_output_tokens: 131072,
          reasoning_efforts: ['none', 'low', 'medium', 'high', 'xhigh'], default_reasoning_effort: 'low',
          capabilities: { reasoning: true, vision: true, function_calling: true, input_modalities: ['text', 'image', 'video'], output_modalities: ['text'] },
        },
        {
          id: 'doubao-seedream-5.5', name: 'doubao-seedream-5.5', type: 'image', protocol: 'openai_chat',
          capabilities: { reasoning: false, vision: true, function_calling: false, input_modalities: ['text', 'image'], output_modalities: ['image'] },
        },
        {
          id: 'seedance-2-5', name: 'Seedance 2.5', type: 'chat', protocol: 'openai_chat',
          capabilities: { reasoning: false, vision: true, function_calling: false, input_modalities: ['text', 'image', 'video', 'audio'], output_modalities: ['video'] },
        },
        {
          id: 'auto', name: '自动', type: 'chat', context_length: 1048576, max_output_tokens: 393216,
          capabilities: { vision: true, function_calling: true, input_modalities: ['text', 'image'], output_modalities: ['text'] },
        },
      ],
    })
    // spark-x2.6: 无推理档位，无图片输入
    expect(models['spark-x2.6'].variants).toEqual({})
    expect(models['spark-x2.6'].capabilities.attachment).toBe(false)
    expect(models['spark-x2.6'].reasoning).toBe(false)
    // qwen3.8-flash: 视觉 + 推理档位
    expect(models['qwen3.8-flash'].capabilities.attachment).toBe(true)
    expect(models['qwen3.8-flash'].variants.high.reasoning_effort).toBe('high')
    expect(models['qwen3.8-flash'].defaultEffort).toBe('low')
    // 图片模型
    expect(models['doubao-seedream-5.5'].capabilities.output.image).toBe(true)
    expect(models['doubao-seedream-5.5'].tool_call).toBe(false)
    // Seedance: 线上 type 写着 chat，但 output_modalities=video → 必须归到 video
    expect(models['seedance-2-5'].capabilities.output.video).toBe(true)
    expect(models['seedance-2-5'].capabilities.output.text).toBe(false)
    expect(models['seedance-2-5'].tool_call).toBe(false)
    // auto: 没给 reasoning 标记 → 不挂档位；vision 仍生效
    expect(models['auto'].variants).toEqual({})
    expect(models['auto'].capabilities.attachment).toBe(true)
  })

  test('normalizes desktop catalog (protocols, limits, free)', () => {
    const models = normalizeDesktopModels({
      data: [
        { id: 'm-chat', name: 'Chat (x3.0)', protocol: 'openai', output_types: ['text'], input_types: ['text', 'image'], contextWindow: 200000, max_output_tokens: 32000, is_free: false },
        { id: 'm-img', name: 'Img', output_types: ['image'], input_types: ['text', 'image'], contextWindow: 4096 },
        { id: 'm-vid', name: 'Vid', output_types: ['video'], input_types: ['text', 'image'] },
        { id: 'm-free', name: 'Free', output_types: ['text'], input_types: ['text'], contextWindow: 128000, is_free: true },
      ],
    })
    expect(models['m-chat'].rate).toBe(3)
    expect(models['m-chat'].limit).toEqual({ context: 200000, output: 32000 })
    expect(models['m-img'].capabilities.output.image).toBe(true)
    expect(models['m-vid'].capabilities.output.video).toBe(true)
    expect(models['m-free'].free).toBe(true)
  })

  test('normalizes the real /desktop/models shape: capabilities.*_modalities, display_multiplier, image_pricing, reasoning/tool flags', () => {
    const models = normalizeDesktopModels({
      object: 'list',
      data: [
        {
          id: 'spark-x2.6', name: 'Spark X2.6', type: 'chat', protocol: 'openai_chat', context_length: 1048576, max_output_tokens: 131072, display_multiplier: 1,
          capabilities: { reasoning: false, vision: false, function_calling: true, input_modalities: ['text'], output_modalities: ['text'] },
          token_pricing: { input_points_per_million_tokens: 225, output_points_per_million_tokens: 900 },
        },
        {
          id: 'deepseek-v4.1-flash-1214', name: 'DeepSeek V4.1 Flash 1214', type: 'chat', reasoning_efforts: ['none', 'low', 'medium', 'high', 'xhigh'], default_reasoning_effort: 'low', display_multiplier: 2,
          capabilities: { reasoning: true, vision: true, function_calling: true, input_modalities: ['text', 'image'], output_modalities: ['text'] },
        },
        {
          id: 'doubao-seedream-5.5', name: 'doubao-seedream-5.5', type: 'image', display_multiplier: 1,
          capabilities: { reasoning: false, vision: true, function_calling: false, input_modalities: ['text', 'image'], output_modalities: ['image'] },
          image_pricing: { points_per_image: 185 },
        },
        {
          id: 'seedance-2-5', name: 'Seedance 2.5', type: 'chat', display_multiplier: 1,
          capabilities: { reasoning: false, vision: true, function_calling: false, input_modalities: ['text', 'image', 'video', 'audio'], output_modalities: ['video'] },
        },
        {
          id: 'auto', name: '自动', type: 'chat', display_multiplier: 1, context_length: 1048576, max_output_tokens: 393216,
          capabilities: { vision: true, function_calling: true, input_modalities: ['text', 'image'], output_modalities: ['text'] },
        },
      ],
    })
    // 修复前：真实行没有 outputTypes → 12 个模型全被归为 chat、rate 全 undefined、image_pricing 丢失
    expect(models['spark-x2.6'].reasoning).toBe(false)
    expect(models['spark-x2.6'].variants).toEqual({})
    expect(models['spark-x2.6'].capabilities.attachment).toBe(false)
    expect(models['spark-x2.6'].rate).toBe(1)
    expect(models['spark-x2.6'].tokenPricing.output_points_per_million_tokens).toBe(900)
    expect(models['deepseek-v4.1-flash-1214'].reasoning).toBe(true)
    expect(models['deepseek-v4.1-flash-1214'].variants.high.reasoning_effort).toBe('high')
    expect(models['deepseek-v4.1-flash-1214'].defaultEffort).toBe('low')
    expect(models['deepseek-v4.1-flash-1214'].rate).toBe(2)
    expect(models['deepseek-v4.1-flash-1214'].capabilities.attachment).toBe(true)
    expect(models['doubao-seedream-5.5'].capabilities.output.image).toBe(true)
    expect(models['doubao-seedream-5.5'].tool_call).toBe(false)
    expect(models['doubao-seedream-5.5'].imagePricing.points_per_image).toBe(185)
    expect(models['doubao-seedream-5.5'].rate).toBe(1)
    // 视频模型 type 写 chat，但 output_modalities=video → video
    expect(models['seedance-2-5'].capabilities.output.video).toBe(true)
    expect(models['seedance-2-5'].capabilities.output.text).toBe(false)
    expect(models['seedance-2-5'].tool_call).toBe(false)
    // auto：没有 reasoning 标记（capabilities.reasoning 未给）→ 不挂档位；vision 生效
    expect(models['auto'].variants).toEqual({})
    expect(models['auto'].reasoning).toBe(false)
    expect(models['auto'].capabilities.attachment).toBe(true)
  })

  test('fetchModelCatalog prefers /desktop/models (Bearer only, Chromium headers), falls back to /models then offline', async () => {
    const seen = []
    const fetchImpl = async (url, init) => {
      seen.push({ url, headers: new Headers(init.headers) })
      if (url.endsWith('/desktop/models')) {
        return jsonResponse({ data: [{ id: 'spark-x', name: 'Spark-X2.5 (x0.1)', output_types: ['text'], input_types: ['text'] }] })
      }
      throw new Error('should not hit /models')
    }
    const ok = await fetchModelCatalog({ auth: baseAuth(), fetchImpl })
    expect(ok.source).toBe('desktop/models')
    expect(Object.keys(ok.models)).toEqual(['spark-x'])
    // 桌面端：/desktop/models 只发 Accept + Bearer（不带 token 头），走 Chromium 风格头。
    expect(seen[0].headers.get('token')).toBeNull()
    expect(seen[0].headers.get('authorization')).toBe('Bearer tok-1')
    expect(seen[0].headers.get('accept')).toBe('application/json')
    expect(seen[0].headers.get('user-agent')).toContain('Loomy/2.0.2')
    expect(seen[0].headers.get('sec-fetch-mode')).toBe('no-cors')

    const seen2 = []
    const fetchImpl2 = async (url, init) => {
      seen2.push({ url, headers: new Headers(init.headers) })
      if (url.endsWith('/desktop/models')) return jsonResponse({ error: 'nope' }, { status: 500 })
      if (url.endsWith('/models')) return jsonResponse({ data: [{ id: 'spark-x', name: 'Spark-X2.5 (x0.1)', type: 'chat' }] })
      throw new Error('unexpected')
    }
    const ok2 = await fetchModelCatalog({ auth: baseAuth(), fetchImpl: fetchImpl2 })
    expect(ok2.source).toBe('models')
    expect(seen2.map((s) => s.url.endsWith('/desktop/models') ? 'desktop' : 'models')).toEqual(['desktop', 'models'])
    expect(seen2[1].headers.get('token')).toBe('tok-1')
    expect(seen2[1].headers.get('authorization')).toBe('Bearer tok-1')

    const offline = await fetchModelCatalog({ auth: baseAuth(), fetchImpl: async () => { throw new Error('offline') }, log: () => {} })
    expect(offline.source).toBe('fallback')
    expect(Object.keys(offline.models).length).toBeGreaterThan(0)
  })
})

// ── proxy ──────────────────────────────────────────────────────────────────

describe('model proxy', () => {
  test('video body conversion and task mapping', () => {
    const made = loomyVideoBody({ model: 'seedance-1', prompt: 'wave', seconds: '8', size: '16:9', input_reference: 'data:image/png;base64,AA' })
    const parsed = JSON.parse(made.json)
    expect(parsed).toMatchObject({ model: 'seedance-1', prompt: 'wave', seconds: 8, size: '720p', generate_audio: true })
    expect(parsed.frame_images[0].frame_type).toBe('first_frame')
    expect(loomyVideoBody({ model: 'seedance-mini', size: '1080p' }).status).toBe(400)
    expect(loomyVideoBody({ model: 'x', seconds: '3' }).status).toBe(400)
    expect(loomyVideoBody({ model: 'x', last_frame: 'a' }).status).toBe(400)
    expect(loomyVideoBody({ model: 'x' }).status).toBe(400)
    expect(asOpenAIVideo({ id: 'video-1', status: 'acceptance_unknown', seconds: 8 }).status).toBe('in_progress')
    expect(asOpenAIVideo({ id: 'video-1', status: 'expired' }).error.code).toBe('expired')
    expect(asOpenAIVideo({ id: 'video-1', status: 'cancelled', seconds: 4 })).toMatchObject({ status: 'failed', seconds: '4' })
  })

  test('streamWithPoints adds usage.credit without changing other frames', async () => {
    const sse = [
      'data: {"id":"c1","choices":[{"delta":{"content":"hi"}}],"usage":null}\n\n',
      'data: {"id":"c1","choices":[],"usage":{"prompt_tokens":1,"completion_tokens":2,"points_consumed":3.5}}\n\n',
      'data: [DONE]\n\n',
    ].join('')
    const response = sseResponse(sse)
    const out = streamWithPoints(response)
    const text = await out.text()
    expect(text).toContain('"credit":3.5')
    expect(text).toContain('"points_consumed":3.5')
    expect(text).toContain('data: [DONE]')
    expect(text).toContain('"content":"hi"')
    expect(out.headers.get('content-length')).toBeNull()
  })

  test('modelHeaders carries desktop fingerprint headers', () => {
    const headers = modelHeaders({
      auth: baseAuth(),
      token: 'tok-1',
      purpose: 'agent.run',
      chatId: '11111111-1111-4111-8111-111111111111',
      msgId: '22222222-2222-4222-8222-222222222222',
      evidenceHeaders: { 'X-Loomy-Device-Token': 'dt', 'X-Loomy-Risk-Authorized': 'true' },
    })
    expect(headers.Authorization).toBe('Bearer tok-1')
    // 真实桌面端抓包：没有额外的 token 头；带标记的 client、kernel、request-id。
    expect(headers.token).toBeUndefined()
    expect(headers['X-Loomy-Client']).toBe('loomy-desktop/2.0.2')
    expect(headers['X-Loomy-Kernel']).toBe('pi/1.4.0')
    expect(headers['X-Loomy-Request-Id']).toMatch(/^[0-9a-f-]{36}$/)
    expect(headers['X-Loomy-Device-ID']).toBe('desktop-d677a48a-95ca-443c-8e88-ddd79f251bac')
    expect(headers['X-Loomy-Request-Purpose']).toBe('agent.run')
    expect(headers.ChatId).toBe('11111111-1111-4111-8111-111111111111')
    expect(headers.MsgId).toBe('22222222-2222-4222-8222-222222222222')
    expect(headers.TurnId).toBeTruthy()
    expect(headers.traceparent).toMatch(/^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/)
    expect(headers['X-Loomy-Device-Token']).toBe('dt')
    expect(headers['X-Loomy-Risk-Authorized']).toBe('true')
  })

  test('chat request is cleaned, signed, streamed and points credited', async () => {
    const captured = []
    const fetchImpl = async (url, init) => {
      captured.push({ url, headers: new Headers(init.headers), body: JSON.parse(init.body) })
      return sseResponse('data: {"choices":[{"delta":{"content":"ok"}}],"usage":{"points_consumed":2}}\n\ndata: [DONE]\n\n')
    }
    const { client } = fakeClient()
    const sessions = new SessionManager({ client, fetchImpl: async () => { throw new Error('no workspace calls expected') } })
    const proxyFetch = createModelFetch({ getAuth: async () => baseAuth(), sessions, fetchImpl, log: () => {} })
    const res = await proxyFetch(`${MODEL_BASE}/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-magpie-loomy-session': 'conv-1' },
      body: JSON.stringify({
        model: 'spark-x',
        stream: true,
        messages: [
          { role: 'system', content: 'You are Claude Code, Anthropic\'s official CLI.' },
          { role: 'user', content: 'hello' },
        ],
        tools: [],
        metadata: { client: 'magpie' },
      }),
    })
    expect(captured).toHaveLength(1)
    const req = captured[0]
    expect(req.url).toBe(`${MODEL_BASE}/chat/completions`)
    expect(req.headers.get('authorization')).toBe('Bearer tok-1')
    // 抓包对齐：只有 Bearer，没有 token 头；chat 不带 Request-Purpose；带 client/kernel/request-id。
    expect(req.headers.get('token')).toBeNull()
    expect(req.headers.get('x-loomy-client')).toBe('loomy-desktop/2.0.2')
    expect(req.headers.get('x-loomy-kernel')).toBe('pi/1.4.0')
    expect(req.headers.get('x-loomy-request-id')).toMatch(/^[0-9a-f-]{36}$/)
    expect(req.headers.get('x-loomy-device-id')).toBe('desktop-d677a48a-95ca-443c-8e88-ddd79f251bac')
    expect(req.headers.get('x-loomy-request-purpose')).toBeNull()
    expect(req.headers.get('chatid')).toMatch(/^[0-9a-f-]{36}$/)
    expect(req.headers.get('turnid')).toBeTruthy()
    expect(req.headers.get('traceparent')).toMatch(/^00-/)
    expect(req.body.messages[0].content).toBe('You are a helpful assistant, the model provider\'s official CLI.')
    expect(req.body.tools).toBeUndefined()
    expect(req.body.metadata).toBeUndefined()
    expect(req.body.stream).toBe(true)
    expect(req.body.stream_options).toEqual({ include_usage: true })
    expect(req.body.store).toBe(false)
    expect(req.body.loomy_auto).toBeUndefined()
    const text = await res.text()
    expect(text).toContain('"credit":2')
  })

  test('model auto synthesizes the desktop loomy_auto hint; non-stream omits stream_options', async () => {
    const captured = []
    const fetchImpl = async (url, init) => {
      captured.push(JSON.parse(init.body))
      return jsonResponse({ id: 'c1', choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }], usage: { points_consumed: 4 } })
    }
    const { client } = fakeClient()
    const sessions = new SessionManager({ client, fetchImpl: async () => { throw new Error('no workspace') } })
    const proxyFetch = createModelFetch({ getAuth: async () => baseAuth(), sessions, fetchImpl, log: () => {} })
    const res = await proxyFetch(`${MODEL_BASE}/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'auto',
        stream: false,
        messages: [
          { role: 'system', content: 'You are a helpful assistant.' },
          { role: 'user', content: [{ type: 'text', text: 'first question' }] },
          { role: 'assistant', content: 'answer' },
          { role: 'user', content: [{ type: 'text', text: '只回复两个字：你好' }] },
        ],
      }),
    })
    expect(res.status).toBe(200)
    expect(captured[0].model).toBe('auto')
    expect(captured[0].loomy_auto).toEqual({ user_text: '只回复两个字：你好', prev_user_text: 'first question', attachments: [] })
    expect(captured[0].store).toBe(false)
    expect(captured[0].stream).toBe(false)
    expect(captured[0].stream_options).toBeUndefined()
    expect(captured[0].max_tokens).toBeUndefined()
  })

  test('chat refreshes the model session once on 401 and retries', async () => {
    const authCalls = []
    let modelCalls = 0
    const fetchImpl = async (url, init) => {
      modelCalls += 1
      const headers = new Headers(init.headers)
      authCalls.push(headers.get('authorization'))
      if (modelCalls === 1) return jsonResponse({ error: { message: 'unauthorized' } }, { status: 401 })
      return sseResponse('data: {"choices":[{"delta":{"content":"ok"}}]}\n\ndata: [DONE]\n\n')
    }
    let saved = null
    const client = { auth: { set: async (arg) => { saved = arg } }, app: { log: async () => {} } }
    const sessions = new SessionManager({
      client,
      fetchImpl: async (url) => {
        if (url.endsWith('/api/workspace/auth/model-session')) {
          return workspaceOk({ userId: 'user-1', session: 'tok-2', baseUrl: MODEL_BASE, expiresAt: FUTURE(), deviceId: 'desktop-11111111-2222-4333-8444-555555555555' })
        }
        throw new Error(`unexpected ${url}`)
      },
    })
    const proxyFetch = createModelFetch({ getAuth: async () => baseAuth(), sessions, fetchImpl, log: () => {} })
    const res = await proxyFetch(`${MODEL_BASE}/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'spark-x', messages: [{ role: 'user', content: 'hi' }] }),
    })
    expect(res.status).toBe(200)
    expect(modelCalls).toBe(2)
    expect(authCalls).toEqual(['Bearer tok-1', 'Bearer tok-2'])
    expect(saved).toBeNull()
    expect(await res.text()).toContain('"content":"ok"')
  })

  test('chat returns 401 + x-magpie-sign-in: expired when renewal is impossible', async () => {
    const fetchImpl = async () => jsonResponse({ code: AUTH_ERROR_CODE, desc: '缺少 token' }, { status: 200 })
    const client = { auth: { set: async () => {} }, app: { log: async () => {} } }
    const sessions = new SessionManager({
      client,
      fetchImpl: async () => workspaceErr('UNAUTHENTICATED', '请重新登录 Loomy', 401),
    })
    const proxyFetch = createModelFetch({ getAuth: async () => baseAuth(), sessions, fetchImpl, log: () => {} })
    const res = await proxyFetch(`${MODEL_BASE}/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'spark-x', messages: [{ role: 'user', content: 'hi' }] }),
    })
    expect(res.status).toBe(401)
    expect(res.headers.get('x-magpie-sign-in')).toBe('expired')
  })

  test('images and videos are proxied with gateway shapes', async () => {
    const calls = []
    const fetchImpl = async (url, init) => {
      calls.push({ url, method: init.method, headers: new Headers(init.headers), body: init.body })
      if (url.includes('/images/generations')) {
        return jsonResponse({ created: 1, data: [{ url: 'https://cdn/x.png' }], usage: { points_consumed: 4 } })
      }
      if (url.endsWith('/videos')) {
        return jsonResponse({ id: 'video-abc', object: 'video', status: 'queued', seconds: 8 })
      }
      if (url.endsWith('/videos/video-abc')) {
        return jsonResponse({ id: 'video-abc', status: 'completed', seconds: 8 })
      }
      if (url.includes('/videos/video-abc/content')) {
        return new Response(new Uint8Array([1, 2, 3]), { status: 200, headers: { 'content-type': 'video/video' } })
      }
      throw new Error(`unexpected ${url}`)
    }
    const { client } = fakeClient()
    const sessions = new SessionManager({ client, fetchImpl: async () => { throw new Error('no workspace') } })
    const proxyFetch = createModelFetch({ getAuth: async () => baseAuth(), sessions, fetchImpl, log: () => {} })
    const img = await proxyFetch(`${MODEL_BASE}/images/generations`, { method: 'POST', body: JSON.stringify({ model: 'seedream-5', prompt: 'a cat' }) })
    expect(img.status).toBe(200)
    expect((await img.json()).data[0].url).toBe('https://cdn/x.png')
    expect(calls[0].headers.get('x-loomy-request-purpose')).toBe('image_generate')
    const made = await proxyFetch(`${MODEL_BASE}/videos`, { method: 'POST', body: JSON.stringify({ model: 'seedance-1', prompt: 'wave', seconds: '8', size: '720p' }) })
    expect((await made.json()).id).toBe('video-abc')
    const task = await proxyFetch(`${MODEL_BASE}/videos/video-abc`, { method: 'GET' })
    expect((await task.json()).status).toBe('completed')
    const content = await proxyFetch(`${MODEL_BASE}/videos/video-abc/content`, { method: 'GET' })
    expect(content.headers.get('content-type')).toBe('video/video')
    expect(new Uint8Array(await content.arrayBuffer())).toEqual(new Uint8Array([1, 2, 3]))
  })

  test('unsupported routes return 404 JSON error', async () => {
    const { client } = fakeClient()
    const sessions = new SessionManager({ client, fetchImpl: async () => { throw new Error('no workspace') } })
    const proxyFetch = createModelFetch({ getAuth: async () => baseAuth(), sessions, fetchImpl: async () => { throw new Error('should not call') }, log: () => {} })
    const res = await proxyFetch(`${MODEL_BASE}/embeddings`, { method: 'POST', body: '{}' })
    expect(res.status).toBe(404)
    expect((await res.json()).error.message).toContain('只支持')
  })
})
