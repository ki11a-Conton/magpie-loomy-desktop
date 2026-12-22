import { describe, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { MODEL_BASE } from './src/constants.mjs'
import { chromiumHeaders, desktopUserAgent, nodeFetchHeaders } from './src/desktop-headers.mjs'
import {
  deriveMachineDeviceId,
  parseMachineGuid,
  readMachineDeviceId,
} from './src/machine-id.mjs'
import { createModelFetch, modelHeaders, rateLimitSignalFromText } from './src/proxy.mjs'
import { sanitizeChatBody } from './src/prompt-clean.mjs'
import { SessionManager } from './src/session.mjs'
import { WorkspaceClient, completeDesktopLogin, pickDeviceId, startDesktopLogin } from './src/workspace.mjs'

function baseAuth(overrides = {}) {
  return {
    type: 'oauth',
    access: 'tok-1',
    refresh: 'loomy_web_session=abc',
    cookie: 'loomy_web_session=abc',
    expires: Date.now() + 3600_000,
    userId: 'u-1',
    accountId: '13800000000',
    phone: '13800000000',
    modelBaseUrl: MODEL_BASE,
    workspaceBase: 'https://loomy.xunfei.cn',
    deviceId: 'desktop-d677a48a-95ca-443c-8e88-ddd79f251bac',
    ...overrides,
  }
}

function jsonResponse(payload, { status = 200, headers = {} } = {}) {
  return new Response(JSON.stringify(payload), { status, headers: { 'content-type': 'application/json', ...headers } })
}

function sseResponse(text) {
  return new Response(text, { status: 200, headers: { 'content-type': 'text/event-stream' } })
}

describe('wire header profiles (captured 2026-12-22)', () => {
  test('Chromium UA for Loomy 2.0.2 matches the real desktop session.fetch wire UA', () => {
    expect(desktopUserAgent('win32')).toBe('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Loomy/2.0.2 Chrome/144.0.7559.236 Electron/40.8.2 Safari/537.36')
    expect(desktopUserAgent('darwin')).toContain('Macintosh; Intel Mac OS X')
    const c = chromiumHeaders({ Accept: 'application/json' })
    expect(c['User-Agent']).toContain('Loomy/2.0.2')
    expect(c['Accept-Language']).toBe('zh-CN')
    expect(c['Accept-Encoding']).toBe('gzip, deflate, br, zstd')
    expect(c['Sec-Fetch-Site']).toBe('none')
    expect(c['Sec-Fetch-Mode']).toBe('no-cors')
    expect(c['Sec-Fetch-Dest']).toBe('empty')
    expect(c.Accept).toBe('application/json')
  })

  test('Node/undici defaults for model requests are explicit (fixing Bun UA / Accept / Accept-Encoding)', () => {
    const n = nodeFetchHeaders({ 'X-Test': '1' })
    expect(n['User-Agent']).toBe('node')
    expect(n.Accept).toBe('*/*')
    expect(n['Accept-Language']).toBe('*')
    expect(n['Sec-Fetch-Mode']).toBe('cors')
    expect(n['Accept-Encoding']).toBe('gzip, deflate')
    expect(n['X-Test']).toBe('1')
  })
})

describe('machine device id', () => {
  const guid = '12345678-1234-1234-1234-123456789abc'

  test('parses MachineGuid and derives desktop-machine-<sha256("loomy-device:"+guid)[:32]>', async () => {
    expect(parseMachineGuid(`\r\nHKEY_LOCAL_MACHINE\\SOFTWARE\\Microsoft\\Cryptography\r\n    MachineGuid    REG_SZ    ${guid}\r\n`)).toBe(guid)
    expect(parseMachineGuid('no guid here')).toBe('')
    const expected = `desktop-machine-${createHash('sha256').update(`loomy-device:${guid}`).digest('hex').slice(0, 32)}`
    expect(deriveMachineDeviceId(guid.toUpperCase())).toBe(expected)
    const id = await readMachineDeviceId({
      platform: 'win32',
      env: { SystemRoot: 'C:\\Windows' },
      exec: async (exe, args) => {
        expect(exe).toContain('reg.exe')
        expect(args).toContain('MachineGuid')
        return { stdout: `    MachineGuid    REG_SZ    ${guid}` }
      },
      useCache: false,
    })
    expect(id).toBe(expected)
    expect(await readMachineDeviceId({ platform: 'win32', env: { LOOMY_MACHINE_ID_DISABLED: 'true' }, useCache: false })).toBe('')
    expect(await readMachineDeviceId({ platform: 'darwin', env: {}, exec: async () => ({ stdout: '' }), useCache: false })).toBe('')
    expect(await readMachineDeviceId({ platform: 'win32', env: {}, exec: async () => { throw new Error('no reg') }, useCache: false })).toBe('')
  })
})

describe('login request body / header fidelity', () => {
  const okPayload = (requestId) => ({
    success: true,
    data: { requestId, authorizeUrl: `https://loomy.xunfei.cn/auth/desktop/authorize?request_id=${requestId}`, expiresIn: 300 },
  })
  const rid = 'req_ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789'

  test('sends Chromium defaults + Accept/JSON/X-Loomy-Client; tries deviceId then falls back', async () => {
    const calls = []
    const fetchImpl = async (url, init) => {
      const body = JSON.parse(init.body)
      calls.push({ url, headers: new Headers(init.headers), body })
      if (calls.length === 1) return jsonResponse({ success: false, code: 'INVALID_REQUEST', error: 'bad device' }, { status: 400 })
      return jsonResponse(okPayload(rid))
    }
    const result = await startDesktopLogin({ fetchImpl, deviceId: 'desktop-machine-abc', readMachineDeviceId: null })
    expect(result.requestId).toBe(rid)
    expect(calls).toHaveLength(2)
    expect(calls[0].body.deviceId).toBe('desktop-machine-abc')
    expect(calls[0].body.deviceEvidence).toEqual({ version: 1 })
    expect(calls[1].body.deviceId).toBeUndefined()
    expect(calls[1].body.deviceEvidence).toEqual({ version: 1 })
    const h = calls[0].headers
    expect(h.get('accept')).toBe('application/json')
    expect(h.get('content-type')).toBe('application/json')
    expect(h.get('x-loomy-client')).toBe('loomy-desktop/2.0.2')
    expect(h.get('user-agent')).toContain('Loomy/2.0.2')
    expect(h.get('accept-language')).toBe('zh-CN')
    expect(h.get('sec-fetch-site')).toBe('none')
    expect(h.get('sec-fetch-mode')).toBe('no-cors')
    expect(h.get('sec-fetch-dest')).toBe('empty')
    expect(h.get('origin')).toBeNull()
  })

  test('falls back to no-deviceEvidence when the server rejects deviceEvidence too', async () => {
    const calls = []
    const fetchImpl = async (url, init) => {
      const body = JSON.parse(init.body)
      calls.push(body)
      if (calls.length <= 2) return jsonResponse({ success: false, code: 'INVALID_REQUEST', error: 'bad body' }, { status: 400 })
      return jsonResponse(okPayload(rid))
    }
    const result = await startDesktopLogin({ fetchImpl, deviceId: 'desktop-machine-abc', readMachineDeviceId: null })
    expect(result.requestId).toBe(rid)
    expect(calls).toHaveLength(3)
    expect(calls[0].body?.deviceId ?? calls[0].deviceId).toBe('desktop-machine-abc')
    expect(calls[1].deviceId).toBeUndefined()
    expect(calls[1].deviceEvidence).toEqual({ version: 1 })
    expect(calls[2].deviceEvidence).toBeUndefined()
    expect(calls[2].clientId).toBe('loomy-desktop')
  })
})

describe('workspace request header fidelity', () => {
  test('GET/model-session/points POST match desktop Origin & Chromium defaults', async () => {
    const seen = []
    const client = new WorkspaceClient({
      cookie: 'loomy_web_session=test-cookie',
      fetchImpl: async (url, init) => {
        seen.push({ url, headers: new Headers(init.headers), method: init.method })
        return jsonResponse({ success: true, data: {} })
      },
    })
    await client.pointsSummary()
    await client.modelSession()
    await client.dailyCheckIn({ businessDate: '2026-12-22' })
    const get = seen[0].headers
    expect(get.get('user-agent')).toContain('Loomy/2.0.2')
    expect(get.get('accept')).toBe('application/json')
    expect(get.get('accept-language')).toBe('zh-CN')
    expect(get.get('accept-encoding')).toBe('gzip, deflate, br, zstd')
    expect(get.get('sec-fetch-site')).toBe('none')
    expect(get.get('sec-fetch-mode')).toBe('no-cors')
    expect(get.get('sec-fetch-dest')).toBe('empty')
    expect(get.get('x-loomy-client')).toBe('loomy-desktop/2.0.2')
    expect(get.get('cookie')).toBe('loomy_web_session=test-cookie')
    expect(get.get('origin')).toBeNull()
    expect(get.get('content-type')).toBeNull()
    // 桌面端 auth/model-session 走 AuthClient：带 X-Loomy-Client，但不带 Origin
    const sessionPost = seen[1].headers
    expect(sessionPost.get('origin')).toBeNull()
    expect(sessionPost.get('content-type')).toBe('application/json')
    expect(sessionPost.get('x-loomy-client')).toBe('loomy-desktop/2.0.2')
    expect(sessionPost.get('user-agent')).toContain('Loomy/2.0.2')
    // 桌面端 points/daily-check-in 走 GT：POST 带 Origin
    const pointsPost = seen[2].headers
    expect(pointsPost.get('origin')).toBe('https://loomy.xunfei.cn')
    expect(pointsPost.get('content-type')).toBe('application/json')
    expect(pointsPost.get('x-loomy-client')).toBe('loomy-desktop/2.0.2')
  })
})

describe('endpoint-specific model header profiles (surface audit A1/A2/A4)', () => {
  const EV = { 'X-Loomy-Device-Token': `v2:${'x'.repeat(10)}`, 'X-Loomy-Risk-Authorized': 'true' }
  const base = { auth: baseAuth(), token: 'tok-1', evidenceHeaders: EV, requestId: 'req-1', traceparentValue: '00-11111111111111111111111111111111-2222222222222222-01' }

  test('chat has Kernel/Request-Id/traceparent/TurnId/Device-ID/evidence', () => {
    const h = new Headers(modelHeaders({ ...base, profile: 'chat', chatId: 'chat-1', msgId: 'msg-1', turnId: 'turn-1' }))
    expect(h.get('x-loomy-kernel')).toBe('pi/1.4.0')
    expect(h.get('x-loomy-request-id')).toBe('req-1')
    expect(h.get('traceparent')).toBe(base.traceparentValue)
    expect(h.get('turnid')).toBe('turn-1')
    expect(h.get('chatid')).toBe('chat-1')
    expect(h.get('msgid')).toBe('msg-1')
    expect(h.get('x-loomy-device-id')).toBeTruthy()
    expect(h.get('x-loomy-device-token')).toBe(EV['X-Loomy-Device-Token'])
    expect(h.get('x-loomy-request-purpose')).toBeNull()
  })

  test('images keep purpose/Device-ID/evidence, drop Kernel/Request-Id/traceparent', () => {
    const h = new Headers(modelHeaders({ ...base, profile: 'images', purpose: 'image_generate' }))
    expect(h.get('content-type')).toBe('application/json')
    expect(h.get('x-loomy-request-purpose')).toBe('image_generate')
    expect(h.get('x-loomy-device-id')).toBeTruthy()
    expect(h.get('x-loomy-device-token')).toBe(EV['X-Loomy-Device-Token'])
    expect(h.get('x-loomy-risk-authorized')).toBe('true')
    expect(h.get('x-loomy-kernel')).toBeNull()
    expect(h.get('x-loomy-request-id')).toBeNull()
    expect(h.get('traceparent')).toBeNull()
    expect(h.get('turnid')).toBeNull()
  })

  test('videos-create keeps Client/Idempotency/evidence, drops purpose/Kernel/Request-Id/traceparent/Device-ID', () => {
    const h = new Headers(modelHeaders({ ...base, profile: 'videos-create', extra: { 'Idempotency-Key': 'idem-1' } }))
    expect(h.get('content-type')).toBe('application/json')
    expect(h.get('idempotency-key')).toBe('idem-1')
    expect(h.get('x-loomy-device-token')).toBe(EV['X-Loomy-Device-Token'])
    expect(h.get('x-loomy-request-purpose')).toBeNull()
    expect(h.get('x-loomy-kernel')).toBeNull()
    expect(h.get('x-loomy-request-id')).toBeNull()
    expect(h.get('traceparent')).toBeNull()
    expect(h.get('x-loomy-device-id')).toBeNull()
    expect(h.get('turnid')).toBeNull()
  })

  test('videos-get only has Node defaults + Authorization + Client; no content-type/evidence/purpose', () => {
    const h = new Headers(modelHeaders({ ...base, profile: 'videos-get' }))
    expect(h.get('authorization')).toBe('Bearer tok-1')
    expect(h.get('x-loomy-client')).toBe('loomy-desktop/2.0.2')
    expect(h.get('user-agent')).toBe('node')
    expect(h.get('accept')).toBe('*/*')
    expect(h.get('content-type')).toBeNull()
    expect(h.get('x-loomy-device-token')).toBeNull()
    expect(h.get('x-loomy-risk-authorized')).toBeNull()
    expect(h.get('x-loomy-request-purpose')).toBeNull()
    expect(h.get('x-loomy-kernel')).toBeNull()
    expect(h.get('x-loomy-device-id')).toBeNull()
  })
})

describe('images/videos proxy profiles & body normalization (A1/A2/A4)', () => {
  test('images body normalized to {model,prompt,n:1}; videos have no video_generate/Device-ID; GET has no evidence', async () => {
    const EV = { 'X-Loomy-Device-Token': `v2:${'x'.repeat(285)}`, 'X-Loomy-Risk-Authorized': 'true' }
    const calls = []
    const fetchImpl = async (url, init) => {
      calls.push({ url, headers: new Headers(init.headers), body: typeof init.body === 'string' ? init.body : '' })
      if (url.includes('/images/generations')) return jsonResponse({ data: [{ url: 'https://cdn/x.png' }] })
      if (url.endsWith('/videos')) return jsonResponse({ id: 'video-abc', status: 'queued' })
      if (url.endsWith('/videos/video-abc')) return jsonResponse({ id: 'video-abc', status: 'completed' })
      if (url.includes('/videos/video-abc/content')) return new Response(new Uint8Array([1, 2, 3]), { status: 200, headers: { 'content-type': 'video/mp4' } })
      throw new Error(`unexpected ${url}`)
    }
    const evidenceCalls = []
    const evidence = { headersFor: () => ({ ...EV }), kick: () => { evidenceCalls.push('kick') } }
    const sessions = new SessionManager({ client: { auth: { set: async () => {} }, app: { log: async () => {} } }, fetchImpl: async () => { throw new Error('no workspace') } })
    const proxyFetch = createModelFetch({ getAuth: async () => baseAuth(), sessions, evidence, fetchImpl, log: () => {} })
    const img = await proxyFetch(`${MODEL_BASE}/images/generations`, { method: 'POST', body: JSON.stringify({ model: 'doubao-seedream-5.5', prompt: 'a cat', size: '1024x1024', quality: 'high', response_format: 'b64_json', n: 4 }) })
    expect(img.status).toBe(200)
    expect(JSON.parse(calls[0].body)).toEqual({ model: 'doubao-seedream-5.5', prompt: 'a cat', n: 1 })
    expect(calls[0].headers.get('content-type')).toBe('application/json')
    expect(calls[0].headers.get('x-loomy-request-purpose')).toBe('image_generate')
    expect(calls[0].headers.get('x-loomy-device-token')).toBe(EV['X-Loomy-Device-Token'])
    expect(calls[0].headers.get('x-loomy-kernel')).toBeNull()
    expect(calls[0].headers.get('x-loomy-request-id')).toBeNull()
    expect(calls[0].headers.get('traceparent')).toBeNull()
    const made = await proxyFetch(`${MODEL_BASE}/videos`, { method: 'POST', body: JSON.stringify({ model: 'seedance-1', prompt: 'wave', seconds: '8', size: '720p' }) })
    expect(made.status).toBe(200)
    expect(calls[1].headers.get('idempotency-key')).toBeTruthy()
    expect(calls[1].headers.get('x-loomy-request-purpose')).toBeNull()
    expect(calls[1].headers.get('x-loomy-kernel')).toBeNull()
    expect(calls[1].headers.get('x-loomy-request-id')).toBeNull()
    expect(calls[1].headers.get('traceparent')).toBeNull()
    expect(calls[1].headers.get('x-loomy-device-id')).toBeNull()
    expect(calls[1].headers.get('x-loomy-device-token')).toBe(EV['X-Loomy-Device-Token'])
    const task = await proxyFetch(`${MODEL_BASE}/videos/video-abc`, { method: 'GET' })
    expect(task.status).toBe(200)
    expect(calls[2].headers.get('x-loomy-device-token')).toBeNull()
    expect(calls[2].headers.get('x-loomy-kernel')).toBeNull()
    expect(calls[2].headers.get('x-loomy-device-id')).toBeNull()
    expect(calls[2].headers.get('content-type')).toBeNull()
    const content = await proxyFetch(`${MODEL_BASE}/videos/video-abc/content`, { method: 'GET' })
    expect(content.status).toBe(200)
    expect(calls[3].headers.get('x-loomy-device-token')).toBeNull()
    expect(calls[3].headers.get('content-type')).toBeNull()
    // evidence kick 只应在 POST gU 路径触发；GET 视频不触发（3 次 POST 之外的 GET 都没触发）
    expect(evidenceCalls.length).toBeGreaterThanOrEqual(1)
  })
})

describe('rate-limit envelope codes/text (A3)', () => {
  test('recognizes desktop rate-limit codes and Chinese messages', () => {
    for (const code of ['RATE_LIMIT_RPM', 'RATE_LIMIT_TPM', 'RATE_LIMIT_CONCURRENCY', 'RATE_LIMIT_DAILY', 'ACCOUNT_RATE_LIMITED', 'REQUEST_BUDGET']) {
      expect(rateLimitSignalFromText(JSON.stringify({ code, message: 'slow down' }))).not.toBeNull()
    }
    for (const message of ['每分钟请求次数达到上限，请降低请求频率后重试', '每分钟 token 用量达到上限', '并发请求数达到上限，请稍后再试', '当日请求用量达到上限']) {
      expect(rateLimitSignalFromText(JSON.stringify({ code: 'REQUEST_FAILED', error: message }))).not.toBeNull()
    }
    expect(rateLimitSignalFromText(JSON.stringify({ code: 'INVALID_REQUEST', error: 'prompt 不能为空' }))).toBeNull()
  })
})

describe('body/header micro-alignment (A8/A9/challenge)', () => {
  test('loomy_auto caps: prev_user_text 500, attachments 16 strings × 128', () => {
    const long = 'x'.repeat(700)
    const raw = {
      model: 'auto',
      messages: [{ role: 'user', content: 'hi' }],
      loomy_auto: { user_text: 'u', prev_user_text: long, attachments: [...Array(20)].map((_, i) => `${long}${i}`) },
    }
    const out = sanitizeChatBody(raw, { rewrite: false })
    expect(out.body.loomy_auto.prev_user_text).toHaveLength(500)
    expect(out.body.loomy_auto.attachments).toHaveLength(16)
    expect(out.body.loomy_auto.attachments.every((s) => s.length === 128)).toBe(true)
    // non-string attachments dropped
    const out2 = sanitizeChatBody({ model: 'auto', messages: [{ role: 'user', content: 'hi' }], loomy_auto: { user_text: 'u', attachments: [{ url: 'x' }, 'ok'] } }, { rewrite: false })
    expect(out2.body.loomy_auto.attachments).toEqual(['ok'])
  })

  test('pickDeviceId accepts deviceId/loomyId/loomy_id with format validation', () => {
    expect(pickDeviceId({ deviceId: 'abc123' })).toBe('abc123')
    expect(pickDeviceId({ loomyId: 'loomy-id_1' })).toBe('loomy-id_1')
    expect(pickDeviceId({ loomy_id: 'loomy_id_2' })).toBe('loomy_id_2')
    expect(pickDeviceId({ deviceId: 'bad id!' })).toBeUndefined()
    expect(pickDeviceId({ deviceId: 'x'.repeat(65) })).toBeUndefined()
    expect(pickDeviceId({})).toBeUndefined()
  })

  test('completeDesktopLogin posts Chromium headers + body, retries, skips invalid token', async () => {
    const seen = []
    const okFetch = async (url, init) => {
      seen.push({ url, headers: new Headers(init.headers), body: JSON.parse(init.body) })
      return jsonResponse({ success: true, data: { ok: true } })
    }
    const rid = 'A'.repeat(43)
    const verifier = 'B'.repeat(43)
    const completion = 'C'.repeat(43)
    const res = await completeDesktopLogin({ requestId: rid, codeVerifier: verifier, completionToken: completion, fetchImpl: okFetch })
    expect(res.ok).toBe(true)
    expect(seen[0].url).toBe('https://loomy.xunfei.cn/api/auth/desktop/complete')
    expect(seen[0].body).toEqual({ requestId: rid, codeVerifier: verifier, completionToken: completion })
    expect(seen[0].headers.get('user-agent')).toContain('Loomy/2.0.2')
    expect(seen[0].headers.get('x-loomy-client')).toBe('loomy-desktop/2.0.2')
    expect(seen[0].headers.get('origin')).toBeNull()
    const skipped = await completeDesktopLogin({ requestId: rid, codeVerifier: verifier, completionToken: 'short', fetchImpl: okFetch })
    expect(skipped.skipped).toBe(true)
    expect(seen).toHaveLength(1)
    // retries on failure (attempts=2), then succeeds
    let n = 0
    const flaky = async () => {
      n += 1
      if (n === 1) return jsonResponse({ success: false, code: 'TEMPORARY', error: 'try again' }, { status: 500 })
      return jsonResponse({ success: true, data: {} })
    }
    const retried = await completeDesktopLogin({ requestId: rid, codeVerifier: verifier, completionToken: completion, fetchImpl: flaky, attempts: 2 })
    expect(retried.ok).toBe(true)
    expect(n).toBe(2)
  })
})

describe('model request header / body fidelity', () => {
  test('chat uses Node defaults (UA node, accept */*) and max_completion_tokens (no max_tokens)', async () => {
    const seen = []
    const fetchImpl = async (url, init) => {
      seen.push({ headers: new Headers(init.headers), body: JSON.parse(init.body) })
      return sseResponse('data: {"choices":[{"delta":{"content":"ok"}}]}\n\ndata: [DONE]\n\n')
    }
    const sessions = new SessionManager({
      client: { auth: { set: async () => {} }, app: { log: async () => {} } },
      fetchImpl: async () => { throw new Error('no workspace') },
    })
    const proxyFetch = createModelFetch({ getAuth: async () => baseAuth(), sessions, fetchImpl, log: () => {} })
    const res = await proxyFetch(`${MODEL_BASE}/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'spark-x', stream: true, max_tokens: 123, messages: [{ role: 'user', content: 'hi' }] }),
    })
    expect(res.status).toBe(200)
    const h = seen[0].headers
    expect(h.get('user-agent')).toBe('node')
    expect(h.get('accept')).toBe('*/*')
    expect(h.get('accept-language')).toBe('*')
    expect(h.get('sec-fetch-mode')).toBe('cors')
    expect(h.get('accept-encoding')).toBe('gzip, deflate')
    expect(h.get('token')).toBeNull()
    expect(h.get('x-loomy-request-purpose')).toBeNull()
    expect(seen[0].body.max_completion_tokens).toBe(123)
    expect(seen[0].body.max_tokens).toBeUndefined()
  })
})

describe('images/edits + video cancel (0.4.0)', () => {
  function makeProxy(calls, responder) {
    const sessions = new SessionManager({ client: { auth: { set: async () => {} }, app: { log: async () => {} } }, fetchImpl: async () => { throw new Error('no workspace') } })
    const evidence = { headersFor: () => ({ 'X-Loomy-Device-Token': 'v2:test', 'X-Loomy-Risk-Authorized': 'true' }), kick: () => {} }
    return createModelFetch({ getAuth: async () => baseAuth(), sessions, evidence, log: () => {}, fetchImpl: async (url, init) => {
      calls.push({ url, headers: new Headers(init.headers), body: init.body, method: init.method })
      return responder(url, init)
    } })
  }

  test('multipart /images/edits is forwarded raw with boundary, purpose=image_edit, evidence; no chat-only headers', async () => {
    const calls = []
    const proxyFetch = makeProxy(calls, async () => jsonResponse({ created: 1, data: [{ url: 'https://cdn/edited.png' }], usage: { points_consumed: 3 } }))
    const form = new FormData()
    form.append('model', 'doubao-seedream-5.5')
    form.append('prompt', 'make it blue')
    form.append('n', '1')
    form.append('image', new Blob([new Uint8Array([137, 80, 78, 71, 1, 2, 3])], { type: 'image/png' }), 'in.png')
    const res = await proxyFetch(`${MODEL_BASE}/images/edits`, { method: 'POST', body: form })
    expect(res.status).toBe(200)
    expect((await res.json()).data[0].url).toBe('https://cdn/edited.png')
    const c = calls[0]
    expect(c.url).toBe(`${MODEL_BASE}/images/edits`)
    expect(c.headers.get('content-type')).toMatch(/^multipart\/form-data; boundary=/)
    expect(c.headers.get('x-loomy-request-purpose')).toBe('image_edit')
    expect(c.headers.get('x-loomy-device-id')).toBeTruthy()
    expect(c.headers.get('x-loomy-device-token')).toBe('v2:test')
    expect(c.headers.get('x-loomy-kernel')).toBeNull()
    expect(c.headers.get('x-loomy-request-id')).toBeNull()
    expect(c.headers.get('traceparent')).toBeNull()
    const bytes = c.body instanceof Uint8Array ? c.body : new Uint8Array(await new Response(c.body).arrayBuffer())
    const text = Buffer.from(bytes).toString('latin1')
    expect(text).toContain('name="model"')
    expect(text).toContain('doubao-seedream-5.5')
    expect(text).toContain('make it blue')
    expect(text).toContain('filename="in.png"')
  })

  test('JSON /images/edits normalizes body to {model,prompt,n:1,image}', async () => {
    const calls = []
    const proxyFetch = makeProxy(calls, async () => jsonResponse({ data: [{ b64_json: 'AAAA' }] }))
    const res = await proxyFetch(`${MODEL_BASE}/images/edits`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'doubao-seedream-5.5', prompt: 'edit it', image: 'data:image/png;base64,AAAA', size: '1024x1024', quality: 'high', n: 3 }),
    })
    expect(res.status).toBe(200)
    expect(calls[0].headers.get('x-loomy-request-purpose')).toBe('image_edit')
    expect(calls[0].headers.get('content-type')).toBe('application/json')
    expect(JSON.parse(calls[0].body)).toEqual({ model: 'doubao-seedream-5.5', prompt: 'edit it', n: 1, image: 'data:image/png;base64,AAAA' })
  })

  test('POST /videos/{id}/cancel forwards with only Authorization + Client', async () => {
    const calls = []
    const proxyFetch = makeProxy(calls, async () => jsonResponse({ id: 'video-abc', status: 'cancelled', seconds: 8 }))
    const res = await proxyFetch(`${MODEL_BASE}/videos/video-abc/cancel`, { method: 'POST' })
    expect(res.status).toBe(200)
    const body = await res.json()
    // OpenAI 风格把 Loomy 的 cancelled 映射为 failed；任务 id 保留
    expect(body.id).toBe('video-abc')
    expect(['failed', 'cancelled']).toContain(body.status)
    const h = calls[0].headers
    expect(calls[0].url).toBe(`${MODEL_BASE}/videos/video-abc/cancel`)
    expect(h.get('content-type')).toBeNull()
    expect(h.get('x-loomy-device-token')).toBeNull()
    expect(h.get('x-loomy-kernel')).toBeNull()
    expect(h.get('x-loomy-device-id')).toBeNull()
    expect(h.get('idempotency-key')).toBeNull()
  })
})
