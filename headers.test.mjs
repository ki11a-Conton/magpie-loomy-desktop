import { describe, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { MODEL_BASE } from './src/constants.mjs'
import { chromiumHeaders, desktopUserAgent, nodeFetchHeaders } from './src/desktop-headers.mjs'
import {
  deriveMachineDeviceId,
  parseMachineGuid,
  readMachineDeviceId,
} from './src/machine-id.mjs'
import { createModelFetch } from './src/proxy.mjs'
import { SessionManager } from './src/session.mjs'
import { WorkspaceClient, startDesktopLogin } from './src/workspace.mjs'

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
  test('GET/POST carry Chromium Loomy UA, zh-CN, Sec-Fetch defaults and Origin on POST', async () => {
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
    const post = seen[1].headers
    expect(post.get('origin')).toBe('https://loomy.xunfei.cn')
    expect(post.get('content-type')).toBe('application/json')
    expect(post.get('user-agent')).toContain('Loomy/2.0.2')
    expect(post.get('x-loomy-client')).toBe('loomy-desktop/2.0.2')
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
