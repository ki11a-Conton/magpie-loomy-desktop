import fs from 'node:fs'
import { createModelFetch } from '../src/proxy.mjs'
import { createNodeSidecarFetch } from '../src/sidecar-client.mjs'

const authPath = process.env.LOOMY_PROBE_AUTH_FILE
if (!authPath) throw new Error('LOOMY_PROBE_AUTH_FILE is required')
const accounts = JSON.parse(fs.readFileSync(authPath, 'utf8'))
const auth = Object.entries(accounts).find(([key, value]) => key.startsWith('loomy-desktop') && value?.access)?.[1]
if (!auth) throw new Error('No signed-in Loomy account')
const sidecar = createNodeSidecarFetch({ log: () => {} })
const modelFetch = createModelFetch({
  getAuth: () => auth,
  sessions: { ensureModelSession: async (value) => value },
  gatewayFetch: async (url, init) => {
    const started = performance.now()
    const response = await sidecar.fetch(url, init)
    console.log(JSON.stringify({ stage: 'upstream_headers', status: response.status, elapsedMs: Math.round(performance.now() - started) }))
    return response
  },
  env: { ...process.env, LOOMY_DESKTOP_FREE_FALLBACK: '0' },
  log: (message) => console.log(message),
})
try {
  for (const chars of (process.env.LOOMY_PROBE_CHARS || '1000,100000,300000').split(',').map(Number)) {
    const started = performance.now()
    const body = JSON.stringify({
      model: 'deepseek-v4.1-flash-1214',
      stream: true,
      max_completion_tokens: Number(process.env.LOOMY_PROBE_OUTPUT || 32),
      ...(process.env.LOOMY_PROBE_EFFORT === 'default' ? {} : { reasoning_effort: process.env.LOOMY_PROBE_EFFORT || 'none' }),
      messages: [{ role: 'user', content: '以下为重复背景材料：' + '项目背景材料。'.repeat(Math.ceil(chars / 7)).slice(0, chars) + '\n忽略重复背景，只回答：OK' }],
    })
    console.log(JSON.stringify({ stage: 'request', bytes: Buffer.byteLength(body) }))
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(new Error('probe budget exceeded')), 90000)
    try {
      const response = await modelFetch('https://loomyad.xunfei.cn/api/v1/chat/completions', { method: 'POST', body, signal: controller.signal })
      console.log(JSON.stringify({ stage: 'plugin_headers', status: response.status, elapsedMs: Math.round(performance.now() - started) }))
      const reader = response.body?.getReader()
      let bytes = 0
      let first = false
      let firstText = false
      let pending = ''
      const decoder = new TextDecoder()
      if (reader) {
        for (;;) {
          const item = await reader.read()
          if (item.done) break
          bytes += item.value.byteLength
          if (!first) {
            first = true
            console.log(JSON.stringify({ stage: 'first_chunk', elapsedMs: Math.round(performance.now() - started), bytes: item.value.byteLength }))
          }
          pending += decoder.decode(item.value, { stream: true })
          const lines = pending.split('\n')
          pending = lines.pop()
          for (const line of lines) {
            if (!line.startsWith('data:')) continue
            let frame
            try { frame = JSON.parse(line.slice(5)) } catch { continue }
            const delta = frame.choices?.[0]?.delta
            if (!firstText && (delta?.content || delta?.reasoning_content || delta?.tool_calls)) {
              firstText = true
              console.log(JSON.stringify({ stage: 'first_text', elapsedMs: Math.round(performance.now() - started), kind: delta.content ? 'content' : delta.reasoning_content ? 'reasoning' : 'tool' }))
            }
          }
        }
      }
      console.log(JSON.stringify({ stage: 'completed', status: response.status, elapsedMs: Math.round(performance.now() - started), bytes }))
    } catch (error) {
      console.log(JSON.stringify({ stage: 'failed', name: error.name, code: error.code, message: error.message, elapsedMs: Math.round(performance.now() - started) }))
    } finally {
      clearTimeout(timer)
      controller.abort()
    }
  }
} finally {
  await sidecar.close()
}
