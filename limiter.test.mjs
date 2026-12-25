import { beforeEach, describe, expect, test } from 'bun:test'
import { MODEL_BASE } from './src/constants.mjs'
import { AdaptiveLimiter, getAccountLimiter, resetLimiterRegistry } from './src/limiter.mjs'
import { bodyTooLargeResponse, createModelFetch, retryAfterMsOf } from './src/proxy.mjs'
import { SessionManager } from './src/session.mjs'

const FUTURE = () => Date.now() + 3600_000

function baseAuth(overrides = {}) {
  return {
    type: 'oauth',
    access: 'tok-1',
    refresh: 'loomy_web_session=abc',
    cookie: 'loomy_web_session=abc',
    expires: FUTURE(),
    userId: 'rl-user',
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

function fakeSessions() {
  return new SessionManager({
    client: { auth: { set: async () => {} }, app: { log: async () => {} } },
    fetchImpl: async () => { throw new Error('unexpected workspace call') },
  })
}

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function makeProxy({ fetchImpl, auth = baseAuth(), env = {}, limiterOptions = {} }) {
  return createModelFetch({
    getAuth: async () => auth,
    sessions: fakeSessions(),
    fetchImpl,
    log: () => {},
    env: { LOOMY_DESKTOP_PROMPT_CLEAN: '1', ...env },
    limiterOptions: {
      cooldownBaseMs: 3,
      cooldownMaxMs: 8,
      maxCooldownMs: 20,
      minIntervalMs: 1,
      maxIntervalMs: 4,
      penaltyGapMs: 0,
      maxConcurrency: 8,
      recoverEvery: 100,
      ...limiterOptions,
    },
  })
}

describe('AdaptiveLimiter', () => {
  test('halves concurrency, adds spacing on 429, then recovers after successes', async () => {
    const limiter = new AdaptiveLimiter({
      maxConcurrency: 8,
      minIntervalMs: 2,
      maxIntervalMs: 16,
      cooldownBaseMs: 5,
      cooldownMaxMs: 20,
      maxCooldownMs: 50,
      recoverEvery: 2,
      penaltyGapMs: 0,
      random: () => 0.5,
    })
    expect(limiter.limit).toBe(8)
    expect(limiter.minIntervalMs).toBe(0)
    const cooldown = limiter.onRateLimited({})
    expect(cooldown).toBeGreaterThan(0)
    expect(limiter.limit).toBe(4)
    expect(limiter.minIntervalMs).toBe(2)
    expect(limiter.rateLimitedCount).toBe(1)
    // 恢复：2 次成功 → 并发 +1、间隔归零、penalty 衰减
    limiter.onSuccess()
    expect(limiter.limit).toBe(4)
    limiter.onSuccess()
    expect(limiter.limit).toBe(5)
    expect(limiter.minIntervalMs).toBe(0)
  })

  test('honours Retry-After exactly and caps at maxCooldownMs', () => {
    let now = 1000
    const limiter = new AdaptiveLimiter({ now: () => now, cooldownBaseMs: 100, maxCooldownMs: 60_000 })
    limiter.onRateLimited({ retryAfterMs: 5000 })
    expect(limiter.nextStartAt).toBe(6000)
    expect(limiter.nextWaitMs()).toBe(5000)
    limiter.onRateLimited({ retryAfterMs: 999_999 })
    expect(limiter.nextWaitMs()).toBe(60_000)
  })

  test('burst 429s count as one penalty event but extend the cooldown', () => {
    let now = 1000
    const limiter = new AdaptiveLimiter({ now: () => now, cooldownBaseMs: 100, cooldownMaxMs: 10_000, maxCooldownMs: 60_000, penaltyGapMs: 1000 })
    limiter.onRateLimited({})
    const limitAfterFirst = limiter.limit
    now += 10
    limiter.onRateLimited({ retryAfterMs: 3000 })
    expect(limiter.limit).toBe(limitAfterFirst) // 未再次减半
    expect(limiter.penalty).toBe(1)
    expect(limiter.nextWaitMs()).toBe(3000)
  })

  test('queues beyond the reduced concurrency and resumes on release', async () => {
    const limiter = new AdaptiveLimiter({
      maxConcurrency: 2, initialConcurrency: 2, minIntervalMs: 1, maxIntervalMs: 2,
      cooldownBaseMs: 1, cooldownMaxMs: 2, maxCooldownMs: 5, penaltyGapMs: 0,
    })
    limiter.onRateLimited({})
    expect(limiter.limit).toBe(1)
    const a = await limiter.acquire()
    let bDone = false
    const bPromise = limiter.acquire().then((release) => { bDone = true; release() })
    await wait(20)
    expect(bDone).toBe(false)
    expect(limiter.inFlight).toBe(1)
    a()
    await bPromise
    expect(bDone).toBe(true)
    expect(limiter.inFlight).toBe(0)
  })

  test('abort removes a queued waiter immediately', async () => {
    const limiter = new AdaptiveLimiter({ maxConcurrency: 1, cooldownBaseMs: 1, minIntervalMs: 1, cooldownMaxMs: 1 })
    const a = await limiter.acquire()
    const ac = new AbortController()
    const pending = limiter.acquire(ac.signal)
    ac.abort(new Error('cancel me'))
    await expect(pending).rejects.toThrow('cancel me')
    a()
    expect(limiter.queue.length).toBe(0)
  })
})

describe('rate-limit headers', () => {
  test('parses retry-after seconds, HTTP date and retry-after-ms', () => {
    expect(retryAfterMsOf(new Response('', { headers: { 'retry-after': '2' } }))).toBe(2000)
    expect(retryAfterMsOf(new Response('', { headers: { 'retry-after-ms': '350' } }))).toBe(350)
    const date = new Date(Date.now() + 5000).toUTCString()
    const parsed = retryAfterMsOf(new Response('', { headers: { 'retry-after': date } }))
    expect(parsed).toBeGreaterThan(3000)
    expect(parsed).toBeLessThanOrEqual(6000)
    expect(retryAfterMsOf(new Response(''))).toBeNull()
  })
})

describe('model fetch rate-limit handling', () => {
  beforeEach(() => resetLimiterRegistry())

  test('transient 429 without Retry-After retries within budget and does not penalize limiter', async () => {
    let calls = 0
    const fetchImpl = async () => {
      calls += 1
      if (calls <= 2) {
        return jsonResponse({ error: { message: '模型服务当前繁忙，请稍候', type: 'rate_limit_error', code: 429, metadata: { provider_name: 'iflytek-spark-loomy-2' } } }, { status: 429 })
      }
      return sseResponse('data: {"choices":[{"delta":{"content":"ok"}}]}\n\ndata: [DONE]\n\n')
    }
    const proxyFetch = makeProxy({ fetchImpl, auth: baseAuth({ userId: 'rl-busy' }) })
    const res = await proxyFetch(`${MODEL_BASE}/chat/completions`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'deepseek-v4.1-flash-1214', messages: [{ role: 'user', content: 'hi' }] }),
    })
    expect(res.status).toBe(200)
    expect(calls).toBe(3)
    const limiter = getAccountLimiter('user:rl-busy:deepseek-v4.1-flash-1214')
    expect(limiter.rateLimitedCount).toBe(0)
    expect(limiter.limit).toBe(8)
  })

  test('transient 429 exhausting its retry budget returns the upstream 429', async () => {
    let calls = 0
    const fetchImpl = async () => {
      calls += 1
      return jsonResponse({ error: { message: '模型服务当前繁忙，请稍候', type: 'rate_limit_error', code: 429 } }, { status: 429 })
    }
    const proxyFetch = makeProxy({
      fetchImpl,
      auth: baseAuth({ userId: 'rl-busy2' }),
      env: { LOOMY_DESKTOP_RATE_RETRY_BUDGET_MS: '2000', LOOMY_DESKTOP_MAX_RATE_RETRIES: '8' },
    })
    const res = await proxyFetch(`${MODEL_BASE}/chat/completions`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'deepseek-v4.1-flash-1214', messages: [{ role: 'user', content: 'hi' }] }),
    })
    expect(res.status).toBe(429)
    expect(calls).toBe(2)
    const body = await res.json()
    expect(body.error.message).toContain('模型服务当前繁忙')
    const limiter = getAccountLimiter('user:rl-busy2:deepseek-v4.1-flash-1214')
    expect(limiter.rateLimitedCount).toBe(0)
    expect(limiter.limit).toBe(8)
  })

  test('429 with short Retry-After retries transparently and reduces concurrency', async () => {
    let calls = 0
    const fetchImpl = async () => {
      calls += 1
      if (calls === 1) {
        return jsonResponse({ error: { message: 'too many requests' } }, { status: 429, headers: { 'retry-after-ms': '5' } })
      }
      return sseResponse('data: {"choices":[{"delta":{"content":"ok"}}]}\n\ndata: [DONE]\n\n')
    }
    const proxyFetch = makeProxy({ fetchImpl, auth: baseAuth({ userId: 'rl-short' }) })
    const res = await proxyFetch(`${MODEL_BASE}/chat/completions`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'spark-x', messages: [{ role: 'user', content: 'hi' }] }),
    })
    expect(res.status).toBe(200)
    expect(calls).toBe(2)
    expect(await res.text()).toContain('"content":"ok"')
    const limiter = getAccountLimiter('user:rl-short:spark-x')
    expect(limiter.rateLimitedCount).toBe(1)
    expect(limiter.limit).toBe(4)
  })

  test('rate-limit envelope inside HTTP 200 JSON becomes 429 for the caller', async () => {
    let calls = 0
    const fetchImpl = async () => {
      calls += 1
      return jsonResponse({ code: 'RATE_LIMITED', desc: '操作过于频繁，请稍后再试' })
    }
    const proxyFetch = makeProxy({ fetchImpl, auth: baseAuth({ userId: 'rl-envelope' }) })
    const res = await proxyFetch(`${MODEL_BASE}/chat/completions`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'spark-x', stream: false, messages: [{ role: 'user', content: 'hi' }] }),
    })
    expect(res.status).toBe(429)
    expect(calls).toBe(1)
    const payload = await res.json()
    expect(payload.error.code).toBe('loomy_rate_limited')
    expect(payload.error.message).toContain('操作过于频繁')
  })

  test('transient 429 with retry budget disabled returns 429 immediately', async () => {
    let calls = 0
    const fetchImpl = async () => {
      calls += 1
      return jsonResponse({ error: { message: '模型服务当前繁忙，请稍候' } }, { status: 429 })
    }
    const proxyFetch = makeProxy({
      fetchImpl,
      auth: baseAuth({ userId: 'rl-exhausted' }),
      env: { LOOMY_DESKTOP_RATE_RETRY_BUDGET_MS: '0' },
    })
    const res = await proxyFetch(`${MODEL_BASE}/chat/completions`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'spark-x', messages: [{ role: 'user', content: 'hi' }] }),
    })
    expect(res.status).toBe(429)
    expect(calls).toBe(1)
    expect(getAccountLimiter('user:rl-exhausted:spark-x').rateLimitedCount).toBe(0)
  })

  test('5xx overload retries with backoff then succeeds', async () => {
    let calls = 0
    const fetchImpl = async () => {
      calls += 1
      if (calls === 1) return jsonResponse({ error: { message: 'bad gateway' } }, { status: 503 })
      return sseResponse('data: {"choices":[{"delta":{"content":"ok"}}]}\n\ndata: [DONE]\n\n')
    }
    const proxyFetch = makeProxy({ fetchImpl, auth: baseAuth({ userId: 'rl-503' }) })
    const res = await proxyFetch(`${MODEL_BASE}/chat/completions`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'spark-x', messages: [{ role: 'user', content: 'hi' }] }),
    })
    expect(res.status).toBe(200)
    expect(calls).toBe(2)
  })
})

describe('workspace API rate-limit retry', () => {
  test('GET retries 429 and succeeds; POST is not auto-retried', async () => {
    const { WorkspaceClient } = await import('./src/workspace.mjs')
    let gets = 0
    const getClient = new WorkspaceClient({
      cookie: 'loomy_web_session=x',
      fetchImpl: async () => {
        gets += 1
        if (gets === 1) return jsonResponse({ success: false, code: 'RATE_LIMITED', error: '操作过于频繁' }, { status: 429, headers: { 'retry-after': '0' } })
        return jsonResponse({ success: true, data: { permanent: 1, daily: 2 } })
      },
    })
    const data = await getClient.pointsSummary()
    expect(gets).toBe(2)
    expect(data).toEqual({ permanent: 1, daily: 2 })

    let posts = 0
    const postClient = new WorkspaceClient({
      cookie: 'loomy_web_session=x',
      fetchImpl: async () => {
        posts += 1
        return jsonResponse({ success: false, code: 'RATE_LIMITED', error: '操作过于频繁' }, { status: 429 })
      },
    })
    await expect(postClient.dailyCheckIn({ businessDate: '2026-12-21' })).rejects.toThrow(/频繁/)
    expect(posts).toBe(1)
  })
})

describe('body size cap', () => {
  beforeEach(() => resetLimiterRegistry())

  test('chat body over ~3 MiB returns 413 without calling upstream', async () => {
    let called = 0
    const fetchImpl = async () => { called += 1; return sseResponse('data: [DONE]\n\n') }
    const proxyFetch = makeProxy({ fetchImpl, auth: baseAuth({ userId: 'rl-big' }) })
    const big = 'x'.repeat(3 * 1024 * 1024)
    const res = await proxyFetch(`${MODEL_BASE}/chat/completions`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'spark-x', messages: [{ role: 'user', content: big }] }),
    })
    expect(res.status).toBe(413)
    expect(called).toBe(0)
    const payload = await res.json()
    expect(payload.error.code).toBe('loomy_body_too_large')
    expect(payload.error.message).toContain('3 MB')
    expect(bodyTooLargeResponse(123).status).toBe(413)
  })

  test('upstream misleading 400 size refusal on a near-cap body is rewritten to 413', async () => {
    let called = 0
    const fetchImpl = async () => {
      called += 1
      return jsonResponse({ error: { message: '请求有误，请重试；若多次出现请更新应用版本' } }, { status: 400 })
    }
    const proxyFetch = makeProxy({ fetchImpl, auth: baseAuth({ userId: 'rl-big400' }) })
    // 略低于主动 413 上限（约 3 MiB - 4 KiB），但落在网关 ~3 MiB 边界附近
    const content = 'y'.repeat(3 * 1024 * 1024 - 6000)
    const res = await proxyFetch(`${MODEL_BASE}/chat/completions`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'spark-x', messages: [{ role: 'user', content }] }),
    })
    expect(called).toBe(1)
    expect(res.status).toBe(413)
    const payload = await res.json()
    expect(payload.error.code).toBe('loomy_body_too_large')
    expect(payload.error.message).toContain('请求有误')
  })
})
