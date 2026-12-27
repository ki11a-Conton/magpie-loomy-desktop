import { describe, expect, test } from 'bun:test'
import plugin from './index.mjs'
import { normalizeSummary, buildUsageWindows, createPointsService } from './src/points.mjs'
import { SessionManager } from './src/session.mjs'
import { createModelFetch } from './src/proxy.mjs'

describe('magpie contract normalization', () => {
  test('upstream HTTP failures retain status headers and original body', async () => {
    for (const status of [403, 429, 500, 503]) {
      const body = '{"error":{"message":"vendor original"}}'
      const proxy = createModelFetch({
        getAuth: () => ({ access: 'test', userId: `status-${status}` }),
        sessions: { ensureModelSession: async (value) => value },
        gatewayFetch: async () => new Response(body, { status, headers: { 'content-type': 'application/json', 'x-trace-id': 'trace', 'retry-after': '7' } }),
        env: { LOOMY_DESKTOP_MAX_OVERLOAD_RETRIES: '0', LOOMY_DESKTOP_MAX_RATE_RETRIES: '0', LOOMY_DESKTOP_FREE_FALLBACK: '0' },
      })
      const response = await proxy('https://loomyad.xunfei.cn/api/v1/chat/completions', { method: 'POST', body: '{"model":"spark-x","messages":[{"role":"user","content":"hi"}]}' })
      expect(response.status).toBe(status)
      expect(response.headers.get('x-trace-id')).toBe('trace')
      expect(response.headers.get('retry-after')).toBe('7')
      expect(await response.text()).toBe(body)
    }
  })

  test('quota failures do not fall back to consumption records', async () => {
    let requests = 0
    const points = createPointsService({
      clientFor: () => ({ pointsSummary: async () => { throw new Error('temporary outage') } }),
      fetchImpl: async () => { requests += 1; return new Response('{}', { headers: { 'content-type': 'application/json' } }) },
    })
    expect((await points.usage({ access: 'test' })).signIn).toBe('kept')
    expect(requests).toBe(0)
  })

  test('request-path renewal never writes the account store', async () => {
    let writes = 0
    const sessions = new SessionManager({ client: { auth: { set: async () => { writes += 1 } } } })
    sessions.renewModelSession = async (account) => ({ ...account, access: 'new', expires: Date.now() + 60000 })
    expect((await sessions.ensureModelSession({ access: 'old', refresh: 'cookie' }, { force: true })).access).toBe('new')
    expect(writes).toBe(0)
  })

  test('local model catalog never requests upstream even with credentials', async () => {
    const original = globalThis.fetch
    let calls = 0
    globalThis.fetch = async () => { calls += 1; throw new Error('unexpected upstream request') }
    try {
      const hooks = plugin()
      const models = { sample: { id: 'sample' } }
      expect(await hooks.provider.models({ models }, { auth: { access: 'test' }, local: true })).toEqual(models)
      expect(calls).toBe(0)
    } finally { globalThis.fetch = original }
  })

  test('missing balance fields stay unknown rather than becoming zero', () => {
    expect(normalizeSummary({ permanent: null, daily: '', available: null })).toMatchObject({ permanent: null, daily: null, total: null })
  })

  test('total balance participates in routing and components stay aside', () => {
    const { windows } = buildUsageWindows(normalizeSummary({ permanent: 10, daily: 5, available: 15 }))
    expect(windows[0].aside).toBe(true)
    expect(windows[1].aside).toBe(true)
    expect(windows[2].aside).not.toBe(true)
  })

  test('export is first among at most four card actions', async () => {
    const hooks = plugin({ magpie: { cardActions: true } })
    const result = await hooks.auth.usage(() => null, {})
    expect(result.actions[0].id).toBe('export-accounts')
    expect(result.actions.length).toBeLessThanOrEqual(4)
  })
})
