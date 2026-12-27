import { expect, test } from 'bun:test'
import { MODEL_BASE, WORKSPACE_BASE } from './src/constants.mjs'
import { startWebLogin } from './src/web-login.mjs'

const FUTURE = () => Date.now() + 3600_000
const COMPLETION = 'C'.repeat(43)

function loginFetch(requests, { setCookie = true, tokenPayload = {} } = {}) {
  return async (url, init = {}) => {
    const path = new URL(url).pathname
    requests.push({ path, method: init.method ?? 'GET', body: init.body ? JSON.parse(init.body) : undefined, headers: new Headers(init.headers) })
    if (path === '/api/auth/desktop/requests') {
      return Response.json({
        success: true,
        data: {
          requestId: 'req-web',
          authorizeUrl: `${WORKSPACE_BASE}/auth/desktop/authorize?request_id=req-web`,
          expiresIn: 600,
        },
      })
    }
    if (path === '/api/auth/desktop/token') {
      const headers = new Headers({ 'content-type': 'application/json' })
      if (setCookie) headers.append('set-cookie', 'loomy_web_session=web-cookie-123; Path=/; HttpOnly; Secure; SameSite=Lax')
      return new Response(JSON.stringify({ success: true, data: { credentialType: 'website_cookie', userId: 'user-1', phone: '13800000000', completionToken: COMPLETION, ...tokenPayload } }), { status: 200, headers })
    }
    if (path === '/api/auth/desktop/complete') return Response.json({ success: true, data: { ok: true } })
    if (path === '/api/workspace/auth/me') return Response.json({ success: true, data: { userId: 'user-1', phone: '13800000000', nickname: 'Tester' } })
    if (path === '/api/workspace/auth/model-session') {
      return Response.json({ success: true, data: { userId: 'user-1', session: 'model-session-1', baseUrl: MODEL_BASE, expiresAt: FUTURE(), deviceId: 'desktop-11111111-2222-4333-8444-555555555555' } })
    }
    throw new Error(`unexpected ${path}`)
  }
}

function fakeForwarder() {
  const forwarded = []
  let restored = 0
  return {
    forwarded,
    get restored() { return restored },
    install: async (url) => {
      forwarded.push(url)
      return () => { restored += 1 }
    },
  }
}

test('web login captures the loomy-desktop callback and exchanges it for the web session cookie', async () => {
  const requests = []
  const forwarder = fakeForwarder()
  const opened = []
  const flow = await startWebLogin({
    fetchImpl: loginFetch(requests),
    openBrowser: (url) => { opened.push(url); return true },
    installForwarder: forwarder.install,
    timeoutMs: 5000,
  })
  expect(flow.method).toBe('auto')
  expect(flow.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/$/)
  expect(opened).toHaveLength(1)
  expect(opened[0]).toContain('/auth/desktop/authorize?request_id=req-web')
  expect(forwarder.forwarded).toEqual([`${flow.url}callback`])
  const state = requests[0].body.state
  const callbackUrl = `loomy-desktop://auth/callback?code=code-1&request_id=req-web&state=${state}`
  const posted = await fetch(`${flow.url}callback`, { method: 'POST', body: callbackUrl })
  expect(posted.status).toBe(200)
  const status = await (await fetch(`${flow.url}_status`)).json()
  expect(status.phase).toBe('waiting')
  const result = await flow.callback()
  expect(result.type).toBe('success')
  expect(result.cookie).toBe('loomy_web_session=web-cookie-123')
  expect(result.access).toBe('model-session-1')
  expect(result.accountId).toBe('13800000000')
  expect(result.deviceId).toBe('desktop-11111111-2222-4333-8444-555555555555')
  expect(forwarder.restored).toBe(1)
  const tokenReq = requests.find((r) => r.path === '/api/auth/desktop/token')
  expect(tokenReq.body).toMatchObject({ requestId: 'req-web', code: 'code-1', clientId: 'loomy-desktop', redirectUri: 'loomy-desktop://auth/callback' })
  const completeReq = requests.find((r) => r.path === '/api/auth/desktop/complete')
  expect(completeReq.body.completionToken).toBe(COMPLETION)
  const meReq = requests.find((r) => r.path === '/api/workspace/auth/me')
  expect(meReq.headers.get('cookie')).toBe('loomy_web_session=web-cookie-123')
})

test('web login refuses a callback with the wrong state and restores the protocol handler', async () => {
  const requests = []
  const forwarder = fakeForwarder()
  const flow = await startWebLogin({
    fetchImpl: loginFetch(requests),
    openBrowser: () => true,
    installForwarder: forwarder.install,
    timeoutMs: 5000,
  })
  await fetch(`${flow.url}callback`, { method: 'POST', body: 'loomy-desktop://auth/callback?code=code-1&request_id=req-web&state=forged' })
  await expect(flow.callback()).rejects.toThrow(/state|令牌/)
  expect(forwarder.restored).toBe(1)
  expect(requests.some((r) => r.path === '/api/auth/desktop/token')).toBe(false)
})

test('web login fails clearly when the token exchange sets no web session cookie', async () => {
  const requests = []
  const forwarder = fakeForwarder()
  const flow = await startWebLogin({
    fetchImpl: loginFetch(requests, { setCookie: false }),
    openBrowser: () => true,
    installForwarder: forwarder.install,
    timeoutMs: 5000,
  })
  const state = requests[0].body.state
  await fetch(`${flow.url}callback`, { method: 'POST', body: `loomy-desktop://auth/callback?code=code-1&request_id=req-web&state=${state}` })
  await expect(flow.callback()).rejects.toThrow(/loomy_web_session/)
  expect(forwarder.restored).toBe(1)
})

test('web login cancel restores the protocol handler and rejects the pending callback', async () => {
  const requests = []
  const forwarder = fakeForwarder()
  const flow = await startWebLogin({
    fetchImpl: loginFetch(requests),
    openBrowser: () => true,
    installForwarder: forwarder.install,
    timeoutMs: 5000,
  })
  await flow.cancel()
  expect(forwarder.restored).toBe(1)
  await expect(flow.callback()).rejects.toThrow(/取消/)
  expect(forwarder.restored).toBe(1)
})

test('web login reports a clear fallback when the protocol handler cannot be taken over', async () => {
  const requests = []
  const opened = []
  const flow = startWebLogin({
    fetchImpl: loginFetch(requests),
    openBrowser: (url) => { opened.push(url); return true },
    installForwarder: async () => { throw new Error('registry denied') },
    timeoutMs: 5000,
  })
  await expect(flow).rejects.toThrow(/令牌粘贴/)
  expect(opened).toHaveLength(0)
})
