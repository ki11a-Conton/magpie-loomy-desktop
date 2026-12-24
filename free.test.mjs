import { describe, expect, test } from 'bun:test'
import { MODEL_BASE } from './src/constants.mjs'
import { createModelFetch } from './src/proxy.mjs'
import { SessionManager } from './src/session.mjs'
import { _internal, freeChat, freeChatResponse, freeMessagesOf, isQuotaFailure, nextFreeDraft } from './src/free-channel.mjs'

const FREE_URL = 'https://loomyad.xunfei.cn/api/v1/free/assistant/completion'

function baseAuth(overrides = {}) {
  return {
    type: 'oauth',
    access: 'tok-free',
    refresh: 'loomy_web_session=free',
    cookie: 'loomy_web_session=free',
    expires: Date.now() + 3600_000,
    userId: 'u-free-1',
    accountId: 'u-free-1',
    modelBaseUrl: MODEL_BASE,
    ...overrides,
  }
}

function freeJson(content, { tokens = 3 } = {}) {
  return new Response(JSON.stringify({
    id: 'cht-free',
    object: 'chat.completion',
    choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 10, completion_tokens: tokens, total_tokens: 10 + tokens, points_consumed: 0 },
  }), { status: 200, headers: { 'content-type': 'application/json' } })
}

function jsonRes(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
}

const sessions = () => new SessionManager({ fetchImpl: async () => { throw new Error('unexpected workspace call') } })

describe('free-channel: messages / draft helpers', () => {
  test('freeMessagesOf: 只留 user/assistant，>4 条只取最近 4，q=最后一条 user', () => {
    const { q, context } = freeMessagesOf([
      { role: 'system', content: 'sys' },
      { role: 'user', content: 'u1' },
      { role: 'assistant', content: 'a1' },
      { role: 'user', content: 'u2' },
      { role: 'assistant', content: 'a2' },
      { role: 'user', content: [{ type: 'text', text: 'q final' }] },
    ])
    expect(context.map((m) => m.role)).toEqual(['assistant', 'user', 'assistant', 'user'])
    expect(context[0].text).toBe('a1')
    expect(q).toBe('q final')
    expect(context.at(-1).text).toBe('q final')
  })

  test('freeMessagesOf: 空/超长消息被裁剪，至少留一条 user', () => {
    const long = 'x'.repeat(5000)
    const { q, context } = freeMessagesOf([{ role: 'user', content: long }])
    expect(context.length).toBe(1)
    expect(context[0].text.length).toBeLessThanOrEqual(2000)
    expect(q.length).toBeLessThanOrEqual(1800)
    const empty = freeMessagesOf([])
    expect(empty.context.length).toBe(1)
    expect(empty.context[0].role).toBe('user')
  })

  test('nextFreeDraft: 单行、去空白、>=4 字符；短答案加前缀', () => {
    expect(nextFreeDraft('你好\n世界')).toBe('你好 世界')
    expect(nextFreeDraft('啊')).toBe('回答：啊')
    expect(nextFreeDraft('abc')).toBe('回答：abc')
    expect(nextFreeDraft('这是一个完整句子。')).toBe('这是一个完整句子。')
  })
})

describe('free-channel: 0 积分分段续写', () => {
  test('分段拼接 + NO_SUGGESTION 停止 + draft 递增', async () => {
    const calls = []
    const segments = ['你好，', '世界', 'NO_SUGGESTION']
    const fetchImpl = async (url, init) => {
      calls.push({ url, body: JSON.parse(init.body), headers: init.headers })
      return freeJson(segments[Math.min(calls.length - 1, segments.length - 1)])
    }
    const result = await freeChat({ session: 'tok-free', messages: [{ role: 'user', content: 'hi there' }], fetchImpl })
    expect(result.error).toBeUndefined()
    expect(result.content).toBe('你好，世界')
    expect(result.calls).toBe(3)
    expect(result.usage.points_consumed).toBe(0)
    expect(result.usage.credit).toBe(0)
    expect(calls[0].url).toBe(FREE_URL)
    expect(calls[0].body.mode).toBe('continue')
    expect(calls[0].body.draft).toBe('问：hi there 答：')
    expect(calls[0].body.context).toEqual([{ role: 'user', text: 'hi there' }])
    expect(calls[0].headers.Authorization).toBe('Bearer tok-free')
    expect(calls[1].body.draft).toContain('你好，')
    expect(calls[2].body.draft).toContain('世界')
    // 每段请求都带 TurnId，且不串用
    expect(calls[0].headers.TurnId).not.toBe(calls[1].headers.TurnId)
  })

  test('重复片段停止；空响应停止；不追加 NO_SUGGESTION', async () => {
    let n = 0
    const dup = async () => { n += 1; return freeJson(n === 1 ? '重复内容' : '重复内容') }
    const r1 = await freeChat({ session: 'tok', messages: [{ role: 'user', content: 'hello' }], fetchImpl: dup })
    expect(r1.content).toBe('重复内容')
    expect(r1.calls).toBe(2)

    let m = 0
    const blank = async () => { m += 1; return freeJson(m === 1 ? '第一段内容' : 'NO_SUGGESTION') }
    const r2 = await freeChat({ session: 'tok', messages: [{ role: 'user', content: 'hello' }], fetchImpl: blank })
    expect(r2.content).toBe('第一段内容')
  })

  test('第一段就 NO_SUGGESTION 返回错误；HTTP 400 返回服务端错误；缺 session 返回 401', async () => {
    const ns = await freeChat({ session: 'tok', messages: [{ role: 'user', content: 'hello' }], fetchImpl: async () => freeJson('NO_SUGGESTION') })
    expect(ns.error.status).toBe(502)
    expect(ns.error.message).toContain('NO_SUGGESTION')
    const bad = await freeChat({ session: 'tok', messages: [{ role: 'user', content: 'hello' }], fetchImpl: async () => jsonRes({ error: { message: '免费能力业务参数无效' } }, 400) })
    expect(bad.error.status).toBe(400)
    expect(bad.error.message).toContain('业务参数无效')
    const noTok = await freeChat({ session: '', messages: [] })
    expect(noTok.error.status).toBe(401)
  })

  test('后续分段超时/出错时保留已获得的部分内容（partial:true，不整条失败）', async () => {
    let n = 0
    const fetchImpl = async () => {
      n += 1
      if (n === 1) return freeJson('第一段内容')
      throw new DOMException('The operation was aborted due to timeout', 'TimeoutError')
    }
    const r = await freeChat({ session: 'tok', messages: [{ role: 'user', content: '写长点' }], fetchImpl })
    expect(r.error).toBeUndefined()
    expect(r.content).toBe('第一段内容')
    expect(r.partial).toBe(true)
    expect(r.stopReason).toBe('error')
  })

  test('maxSegments 上限生效：始终返回片段时按上限停止', async () => {
    let i = 0
    const fetchImpl = async () => freeJson(`第${++i}段内容`)
    const r = await freeChat({ session: 'tok', messages: [{ role: 'user', content: '写长点' }], fetchImpl, maxSegments: 3 })
    expect(r.calls).toBe(3)
    expect(r.segments).toHaveLength(3)
  })

  test('数字片段边界自动补空格（防止数字列表被粘成一个大数）', async () => {
    let i = 0
    const fetchImpl = async () => freeJson(['12, 34', '56, 78', '90'].at(i++) || '')
    const r = await freeChat({ session: 'tok', messages: [{ role: 'user', content: '列出数字' }], fetchImpl, maxSegments: 3 })
    expect(r.content).toBe('12, 34 56, 78 90')
  })

  test('英文片段边界自动补空格（防止 walk+in / today.+and 粘连）', async () => {
    let i = 0
    const fetchImpl = async () => freeJson(['The weather is nice today.', "so let's go for a walk", 'in the park'].at(i++) || '')
    const r = await freeChat({ session: 'tok', messages: [{ role: 'user', content: '翻译' }], fetchImpl, maxSegments: 3 })
    expect(r.content).toBe("The weather is nice today. so let's go for a walk in the park")
  })
})

describe('free-channel: 配额错误判定 / 响应形状', () => {
  test('isQuotaFailure: 402 / POINTS_* / 积分不足 → true；普通 429 繁忙 → false', () => {
    expect(isQuotaFailure(402, '')).toBe(true)
    expect(isQuotaFailure(200, JSON.stringify({ code: 'POINTS_DAILY', message: 'daily limit' }))).toBe(true)
    expect(isQuotaFailure(403, JSON.stringify({ code: 'QUOTA_EXHAUSTED' }))).toBe(true)
    expect(isQuotaFailure(400, JSON.stringify({ error: { message: '积分余额不足' } }))).toBe(true)
    expect(isQuotaFailure(429, JSON.stringify({ error: { message: '模型服务当前繁忙，请稍候' } }))).toBe(false)
    expect(isQuotaFailure(400, JSON.stringify({ error: { message: '请求有误' } }))).toBe(false)
  })

  test('freeChatResponse: JSON 形状与 usage.credit=0', async () => {
    const res = freeChatResponse({ content: '回答', usage: { prompt_tokens: 1, completion_tokens: 2, total_tokens: 3, points_consumed: 0, credit: 0 }, stream: false })
    expect(res.status).toBe(200)
    expect(res.headers.get('x-loomy-free-channel')).toBe('1')
    const j = await res.json()
    expect(j.object).toBe('chat.completion')
    expect(j.choices[0].message).toEqual({ role: 'assistant', content: '回答' })
    expect(j.usage.points_consumed).toBe(0)
    expect(j.usage.credit).toBe(0)
  })

  test('freeChatResponse: SSE 形状（delta + usage + [DONE]）', async () => {
    const res = freeChatResponse({ content: '流式回答', stream: true, fallback: true })
    expect(res.headers.get('content-type')).toContain('text/event-stream')
    expect(res.headers.get('x-loomy-free-fallback')).toBe('1')
    const text = await res.text()
    expect(text).toContain('流式回答')
    expect(text).toContain('"finish_reason":"stop"')
    expect(text).toContain('"points_consumed":0')
    expect(text.endsWith('data: [DONE]\n\n')).toBe(true)
  })
})

describe('proxy: 免费模型与配额回退', () => {
  test('loomy-free 走 purpose 免费全量 chat（assistant.completion → spark-x2.6，0 积分）', async () => {
    const calls = []
    const fetchImpl = async (url, init) => {
      calls.push({ url, init })
      return jsonRes({
        id: 'cht-free-purpose', object: 'chat.completion', model: 'spark-x2.6',
        choices: [{ index: 0, message: { role: 'assistant', content: '免费回答' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 5, completion_tokens: 4, total_tokens: 9, points_consumed: 0 },
      })
    }
    const proxyFetch = createModelFetch({ getAuth: async () => baseAuth(), sessions: sessions(), fetchImpl, env: { LOOMY_DESKTOP_FREE_FALLBACK: '1' }, log: () => {} })
    const res = await proxyFetch(`${MODEL_BASE}/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'loomy-free', stream: false, messages: [{ role: 'user', content: '你好' }] }),
    })
    expect(res.status).toBe(200)
    expect(res.headers.get('x-loomy-free-channel')).toBe('1')
    expect(res.headers.get('x-loomy-free-purpose')).toBe('assistant.completion')
    const j = await res.json()
    expect(j.choices[0].message.content).toBe('免费回答')
    expect(j.usage.credit).toBe(0)
    expect(calls).toHaveLength(1)
    expect(calls[0].url).toBe(`${MODEL_BASE}/chat/completions`)
    expect(calls[0].init.headers.Authorization).toBe('Bearer tok-free')
    expect(calls[0].init.headers['X-Loomy-Client']).toBe('loomy-desktop/2.0.2')
    expect(calls[0].init.headers['X-Loomy-Request-Purpose']).toBe('assistant.completion')
    const sent = JSON.parse(calls[0].init.body)
    expect(sent.model).toBe('spark-x2.6')
    expect(sent.enable_thinking).toBe(false)
    expect(sent.thinking).toEqual({ type: 'disabled' })
    expect(sent.messages).toEqual([{ role: 'user', content: '你好' }])
  })

  test('loomy-free-qwen 走 purpose 免费全量 chat（assistant.asr-correct → qwen3.8-flash，0 积分）', async () => {
    const calls = []
    const fetchImpl = async (url, init) => {
      calls.push({ url, init })
      return jsonRes({
        id: 'cht-free-qwen', object: 'chat.completion', model: 'qwen3.8-flash',
        choices: [{ index: 0, message: { role: 'assistant', content: '千问回答' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 5, completion_tokens: 3, total_tokens: 8, points_consumed: 0 },
      })
    }
    const proxyFetch = createModelFetch({ getAuth: async () => baseAuth(), sessions: sessions(), fetchImpl, env: { LOOMY_DESKTOP_FREE_FALLBACK: '1' }, log: () => {} })
    const res = await proxyFetch(`${MODEL_BASE}/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'loomy-desktop/loomy-free-qwen', stream: false, messages: [{ role: 'user', content: '你好' }] }),
    })
    expect(res.status).toBe(200)
    expect(res.headers.get('x-loomy-free-purpose')).toBe('assistant.asr-correct')
    const j = await res.json()
    expect(j.choices[0].message.content).toBe('千问回答')
    expect(j.usage.credit).toBe(0)
    expect(calls).toHaveLength(1)
    expect(calls[0].init.headers['X-Loomy-Request-Purpose']).toBe('assistant.asr-correct')
    const sent = JSON.parse(calls[0].init.body)
    expect(sent.model).toBe('qwen3.8-flash')
  })

  test('402 积分不足自动回退免费 purpose 全量 chat（spark-x2.6）', async () => {
    const calls = []
    const fetchImpl = async (url, init) => {
      calls.push({ url, init })
      const h = init.headers || {}
      if (url === `${MODEL_BASE}/chat/completions` && h['X-Loomy-Request-Purpose'] === 'assistant.completion') {
        return jsonRes({
          id: 'cht-free-fallback', object: 'chat.completion', model: 'spark-x2.6',
          choices: [{ index: 0, message: { role: 'assistant', content: '回退答案' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 5, completion_tokens: 4, total_tokens: 9, points_consumed: 0 },
        })
      }
      return jsonRes({ error: { message: '积分余额不足', type: 'provider_error' } }, 402)
    }
    const proxyFetch = createModelFetch({ getAuth: async () => baseAuth(), sessions: sessions(), fetchImpl, env: { LOOMY_DESKTOP_FREE_FALLBACK: '1' }, log: () => {} })
    const res = await proxyFetch(`${MODEL_BASE}/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'spark-x', stream: false, messages: [{ role: 'user', content: '你好' }] }),
    })
    expect(res.status).toBe(200)
    expect(res.headers.get('x-loomy-free-fallback')).toBe('1')
    expect(res.headers.get('x-loomy-free-purpose')).toBe('assistant.completion')
    const j = await res.json()
    expect(j.choices[0].message.content).toBe('回退答案')
    expect(calls).toHaveLength(2)
    expect(calls[0].url).toBe(`${MODEL_BASE}/chat/completions`)
    expect(calls[0].init.headers['X-Loomy-Request-Purpose']).toBeUndefined()
    expect(calls[1].url).toBe(`${MODEL_BASE}/chat/completions`)
    expect(calls[1].init.headers['X-Loomy-Request-Purpose']).toBe('assistant.completion')
    expect(JSON.parse(calls[1].init.body).model).toBe('spark-x2.6')
    expect(calls.some((c) => c.url === FREE_URL)).toBe(false)
  })

  test('402 回退：purpose 全量通道失败时落到 legacy 免费补全', async () => {
    const calls = []
    const fetchImpl = async (url, init) => {
      calls.push({ url, init })
      const h = init.headers || {}
      if (url === FREE_URL) return freeJson('旧通道答案')
      if (url === `${MODEL_BASE}/chat/completions` && h['X-Loomy-Request-Purpose'] === 'assistant.completion') {
        return jsonRes({ error: { message: '免费能力业务参数无效', type: 'invalid_request_error' } }, 400)
      }
      return jsonRes({ error: { message: '积分余额不足', type: 'provider_error' } }, 402)
    }
    const proxyFetch = createModelFetch({ getAuth: async () => baseAuth(), sessions: sessions(), fetchImpl, env: { LOOMY_DESKTOP_FREE_FALLBACK: '1' }, log: () => {} })
    const res = await proxyFetch(`${MODEL_BASE}/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'spark-x', stream: false, messages: [{ role: 'user', content: '你好' }] }),
    })
    expect(res.status).toBe(200)
    expect(res.headers.get('x-loomy-free-fallback')).toBe('1')
    const j = await res.json()
    expect(j.choices[0].message.content).toBe('旧通道答案')
    expect(calls[0].url).toBe(`${MODEL_BASE}/chat/completions`)
    expect(calls[1].init.headers['X-Loomy-Request-Purpose']).toBe('assistant.completion')
    expect(calls.some((c) => c.url === FREE_URL)).toBe(true)
  })

  test('每日免费次数用尽（上游 429）立即返回明确错误，不重试、不进入账号冷却；付费模型不受影响', async () => {
    const calls = []
    const fetchImpl = async (url, init) => {
      calls.push({ url, init })
      const h = init.headers || {}
      if (h['X-Loomy-Request-Purpose'] === 'assistant.asr-correct') {
        return new Response(JSON.stringify({
          error: { message: '今日免费次数已用完，请明天再试', type: 'rate_limit_error', code: 429, metadata: { provider_name: 'loomy' } },
        }), { status: 429, headers: { 'content-type': 'application/json', 'retry-after': '6182' } })
      }
      return jsonRes({ choices: [{ message: { role: 'assistant', content: '正常' } }], usage: { points_consumed: 1, credit: 1 } })
    }
    const proxyFetch = createModelFetch({
      getAuth: async () => baseAuth(), sessions: sessions(), fetchImpl, log: () => {},
      env: { LOOMY_DESKTOP_FREE_FALLBACK: '1', LOOMY_DESKTOP_MAX_RATE_RETRIES: '0', LOOMY_DESKTOP_MAX_WAIT_MS: '1000' },
    })
    const res = await proxyFetch(`${MODEL_BASE}/chat/completions`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'loomy-free-qwen', stream: false, messages: [{ role: 'user', content: '你好' }] }),
    })
    expect(res.status).toBe(400)
    const j = await res.json()
    expect(j.error.code).toBe('loomy_free_calls_exhausted')
    expect(j.error.message).toContain('今日免费次数已用完')
    expect(calls).toHaveLength(1)

    const res2 = await proxyFetch(`${MODEL_BASE}/chat/completions`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'spark-x', stream: false, messages: [{ role: 'user', content: '你好' }] }),
    })
    expect(res2.status).toBe(200)
    expect(calls).toHaveLength(2)
  })

  test('免费 purpose 已下线（400）：显式免费模型默认明确报错，不静默降级到 legacy', async () => {
    const calls = []
    const fetchImpl = async (url, init) => {
      calls.push({ url, init })
      const h = init.headers || {}
      if (h['X-Loomy-Request-Purpose'] === 'assistant.asr-correct') {
        return jsonRes({ error: { message: '该功能用途已下线，请升级客户端', type: 'invalid_request_error' } }, 400)
      }
      return freeJson('不应该被调用')
    }
    const env = { LOOMY_DESKTOP_FREE_FALLBACK: '1', LOOMY_DESKTOP_MAX_RATE_RETRIES: '0', LOOMY_DESKTOP_MAX_WAIT_MS: '1000' }
    const proxyFetch = createModelFetch({ getAuth: async () => baseAuth(), sessions: sessions(), fetchImpl, env, log: () => {} })
    const res = await proxyFetch(`${MODEL_BASE}/chat/completions`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'loomy-free-qwen', stream: false, messages: [{ role: 'user', content: '你好' }] }),
    })
    expect(res.status).toBe(400)
    expect(res.headers.get('x-loomy-free-retired')).toBe('1')
    const j = await res.json()
    expect(j.error.code).toBe('loomy_free_purpose_retired')
    expect(j.error.message).toContain('已下线')
    expect(calls).toHaveLength(1)
    expect(calls.some((c) => c.url === FREE_URL)).toBe(false)
  })

  test('免费 purpose 已下线：显式 LOOMY_DESKTOP_FREE_LEGACY_FALLBACK=1 才回退 legacy（带 fallback=legacy 标记）', async () => {
    const calls = []
    const fetchImpl = async (url, init) => {
      calls.push({ url, init })
      const h = init.headers || {}
      if (url === FREE_URL) return freeJson('legacy 补全答案')
      if (h['X-Loomy-Request-Purpose'] === 'assistant.asr-correct') {
        return jsonRes({ error: { message: '该功能用途已下线，请升级客户端', type: 'invalid_request_error' } }, 400)
      }
      return jsonRes({ error: { message: 'unexpected', type: 'invalid_request_error' } }, 500)
    }
    const env = { LOOMY_DESKTOP_FREE_FALLBACK: '1', LOOMY_DESKTOP_FREE_LEGACY_FALLBACK: '1', LOOMY_DESKTOP_MAX_RATE_RETRIES: '0', LOOMY_DESKTOP_MAX_WAIT_MS: '1000' }
    const proxyFetch = createModelFetch({ getAuth: async () => baseAuth(), sessions: sessions(), fetchImpl, env, log: () => {} })
    const res = await proxyFetch(`${MODEL_BASE}/chat/completions`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'loomy-free-qwen', stream: false, messages: [{ role: 'user', content: '你好' }] }),
    })
    expect(res.status).toBe(200)
    expect(res.headers.get('x-loomy-free-fallback')).toBe('legacy')
    expect(res.headers.get('x-loomy-free-model')).toBe('loomy-free')
    const j = await res.json()
    expect(j.choices[0].message.content).toBe('legacy 补全答案')
    expect(calls.some((c) => c.url === FREE_URL)).toBe(true)
  })

  test('正常请求不受影响；关闭回退时不走免费通道', async () => {
    const calls = []
    const fetchImpl = async (url) => {
      calls.push(url)
      if (url.includes('/free/assistant/completion')) return freeJson('不应该被调用')
      return jsonRes({ choices: [{ message: { role: 'assistant', content: '正常' } }], usage: { points_consumed: 1, credit: 1 } }, 402)
    }
    const proxyFetch = createModelFetch({ getAuth: async () => baseAuth(), sessions: sessions(), fetchImpl, env: { LOOMY_DESKTOP_FREE_FALLBACK: '0' }, log: () => {} })
    const res = await proxyFetch(`${MODEL_BASE}/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'spark-x', stream: false, messages: [{ role: 'user', content: '你好' }] }),
    })
    expect(res.status).toBe(402)
    expect(calls.some((u) => u.includes('/free/assistant/completion'))).toBe(false)
  })
})

describe('free-channel internals', () => {
  test('_internal helpers exposed', () => {
    expect(_internal.NO_SUGGESTION_RE.test('NO_SUGGESTION')).toBe(true)
    expect(_internal.firstDraft('hi')).toBe('问：hi 答：')
  })
})
