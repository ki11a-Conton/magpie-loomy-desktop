import { describe, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { MODEL_BASE } from './src/constants.mjs'
import {
  bodyDigest,
  currentSkewMs,
  makeMark,
  markPath,
  markSupported,
  observeServerDate,
  resetMarkClock,
  sessionHash,
  signedTraceparent,
} from './src/client-mark.mjs'
import { createModelFetch } from './src/proxy.mjs'
import { SessionManager } from './src/session.mjs'

const SESSION_HASH = 'a'.repeat(64)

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

function sseResponse(text, headers = {}) {
  return new Response(text, { status: 200, headers: { 'content-type': 'text/event-stream', ...headers } })
}

describe('Loomy 2.0.2 client mark (pure JS)', () => {
  test('reproduces captured + native oracle vectors', () => {
    // 真实桌面端抓包（2026-12-21）
    expect(makeMark(29964200, 'POST', '/api/v1/chat/completions', '4dbc37bcfbdc76830c1d3852a5cb4fb0', 'c3c19679', '6c2573ae7544ad1f0c53ca90977b80248ced3a1d0dbd7d68388fd14ef506ef2c')).toBe('af54bce8')
    // 与 Loomy.exe 内 native mark 对拍的两个受控向量
    expect(makeMark(1, 'GET', '/api/v1/models', '-', '00000000', SESSION_HASH)).toBe('1a356d39')
    expect(makeMark(123456, 'POST', '/api/v1/chat/completions', '0123456789abcdef0123456789abcdef', 'deadbeef', SESSION_HASH)).toBe('0074a283')
    expect(markSupported('2.0.2')).toBe(true)
    expect(markSupported('2.0.3')).toBe(false)
    expect(markPath('https://loomyad.xunfei.cn/api/v1/chat/completions?x=1')).toBe('/api/v1/chat/completions?x=1')
    expect(markPath('/nope')).toBeNull()
    expect(sessionHash('  tok-1  ')).toHaveLength(64)
  })

  test('bodyDigest matches createClientMark rules (empty / string / 64KiB / UTF-16 first)', () => {
    const empty = createHash('sha256').update(Buffer.alloc(0)).digest('hex').slice(0, 32)
    expect(bodyDigest(undefined)).toBe(empty)
    expect(bodyDigest(null)).toBe(empty)
    const s = '{"model":"x"}'
    expect(bodyDigest(s)).toBe(createHash('sha256').update(Buffer.from(s, 'utf8')).digest('hex').slice(0, 32))
    // 超过 65536 字节的 ASCII：只取前 65536 字节
    const long = 'a'.repeat(70000)
    expect(bodyDigest(long)).toBe(createHash('sha256').update(Buffer.from('a'.repeat(65536))).digest('hex').slice(0, 32))
    // 先按 UTF-16 code unit 截 65537 再 UTF-8 编码截 65536 字节：65,537 个汉字会截到 65,536 字节 = 21,845 个完整 + 1 字节
    const cjk = '汉'.repeat(65537)
    const expectedCjk = createHash('sha256').update(Buffer.from(cjk.slice(0, 65537), 'utf8').subarray(0, 65536)).digest('hex').slice(0, 32)
    expect(bodyDigest(cjk)).toBe(expectedCjk)
  })

  test('signedTraceparent builds 00-<traceId>-<random8><mark>-01 and honours server clock skew', () => {
    resetMarkClock()
    const fixedRandom = (n) => Buffer.from(n === 16 ? '11'.repeat(16) : '22'.repeat(4), 'hex')
    const before = Date.now()
    const tp = signedTraceparent({ method: 'post', url: 'https://loomyad.xunfei.cn/api/v1/chat/completions', body: '{"a":1}', session: 'tok-1', random: fixedRandom })
    expect(tp).toMatch(/^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/)
    const parts = tp.split('-')
    expect(parts[1]).toBe('11'.repeat(16))
    expect(parts[2].slice(0, 8)).toBe('22'.repeat(4))
    const minute = Math.floor(before / 60000)
    const expectedMark = [minute - 1, minute, minute + 1].map((y) => makeMark(y, 'POST', '/api/v1/chat/completions', bodyDigest('{"a":1}'), '22222222', sessionHash('tok-1')))
    expect(expectedMark).toContain(parts[2].slice(8))
    // 版本门控
    expect(signedTraceparent({ method: 'POST', url: 'https://x/api/v1/chat/completions', body: '{}', session: 'tok-1', version: '2.0.3', random: fixedRandom })).toBeNull()
    // 无 session / 非 /api/ 路径
    expect(signedTraceparent({ method: 'POST', url: 'https://x/api/v1/chat/completions', body: '{}', session: '', random: fixedRandom })).toBeNull()
    expect(signedTraceparent({ method: 'POST', url: 'https://x/v1/chat/completions', body: '{}', session: 'tok-1', random: fixedRandom })).toBeNull()
    // 服务端时钟偏移：observeServerDate 后 minute 应使用校正后的时间
    const now = Date.now()
    observeServerDate(new Date(now + 120000).toUTCString(), now)
    expect(currentSkewMs()).toBeGreaterThan(60_000)
    const tp2 = signedTraceparent({ method: 'POST', url: 'https://x/api/v1/chat/completions', body: '{}', session: 'tok-1', random: fixedRandom, now })
    const minute2 = Math.floor((now + currentSkewMs()) / 60000)
    const expected2 = [minute2 - 1, minute2, minute2 + 1].map((y) => makeMark(y, 'POST', '/api/v1/chat/completions', bodyDigest('{}'), '22222222', sessionHash('tok-1')))
    expect(expected2).toContain(tp2.split('-')[2].slice(8))
    resetMarkClock()
    expect(currentSkewMs()).toBe(0)
  })
})

describe('model proxy uses signed traceparent', () => {
  test('chat request traceparent carries a valid mark for body + session; disabling env drops it', async () => {
    resetMarkClock()
    const captured = []
    const fetchImpl = async (url, init) => {
      const headers = new Headers(init.headers)
      const body = init.body
      captured.push({ headers, body })
      return sseResponse('data: {"choices":[{"delta":{"content":"ok"}}]}\n\ndata: [DONE]\n\n', { date: new Date().toUTCString() })
    }
    const sessions = new SessionManager({
      client: { auth: { set: async () => {} }, app: { log: async () => {} } },
      fetchImpl: async () => { throw new Error('no workspace') },
    })
    const proxyFetch = createModelFetch({ getAuth: async () => baseAuth(), sessions, fetchImpl, log: () => {} })
    const res = await proxyFetch(`${MODEL_BASE}/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'spark-x', stream: true, messages: [{ role: 'user', content: 'hi' }] }),
    })
    expect(res.status).toBe(200)
    const tp = captured[0].headers.get('traceparent')
    expect(tp).toMatch(/^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/)
    const random8 = tp.split('-')[2].slice(0, 8)
    const mark = tp.split('-')[2].slice(8)
    const digest = bodyDigest(captured[0].body)
    const now = Date.now()
    const minute = Math.floor((now + currentSkewMs()) / 60000)
    const candidates = [minute - 1, minute, minute + 1].map((y) => makeMark(y, 'POST', '/api/v1/chat/completions', digest, random8, sessionHash('tok-1')))
    expect(candidates).toContain(mark)

    // LOOMY_DESKTOP_CLIENT_MARK=0 → 普通 traceparent（非该 mark）
    const captured2 = []
    const fetchImpl2 = async (url, init) => { captured2.push({ headers: new Headers(init.headers), body: init.body }); return sseResponse('data: [DONE]\n\n') }
    const proxyFetch2 = createModelFetch({ getAuth: async () => baseAuth(), sessions, fetchImpl: fetchImpl2, log: () => {}, env: { LOOMY_DESKTOP_PROMPT_CLEAN: '1', LOOMY_DESKTOP_CLIENT_MARK: '0' } })
    await proxyFetch2(`${MODEL_BASE}/chat/completions`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'spark-x', messages: [{ role: 'user', content: 'hi' }] }),
    })
    const tp2 = captured2[0].headers.get('traceparent')
    const r8 = tp2.split('-')[2].slice(0, 8)
    const m2 = tp2.split('-')[2].slice(8)
    const cm2 = [minute - 2, minute - 1, minute, minute + 1, minute + 2].map((y) => makeMark(y, 'POST', '/api/v1/chat/completions', bodyDigest(captured2[0].body), r8, sessionHash('tok-1')))
    expect(cm2).not.toContain(m2)
    resetMarkClock()
  })
})
