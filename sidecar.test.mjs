import { describe, expect, test } from 'bun:test'
import http from 'node:http'
import { createNodeSidecarFetch, findNodeRuntime } from './src/sidecar-client.mjs'

describe('node sidecar transport', () => {
  test('does not expire the sidecar while an upstream request is active', async () => {
    const info = findNodeRuntime({})
    if (!info?.exactDesktopRange) return
    const server = http.createServer((req, res) => {
      req.resume()
      req.on('end', () => {
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        res.write('data: first\n\n')
        const timer = setTimeout(() => res.end('data: last\n\ndata: [DONE]\n\n'), 1600)
        res.once('close', () => clearTimeout(timer))
      })
    })
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
    const sidecar = createNodeSidecarFetch({ nodeInfo: info, idleMs: 100, log: () => {} })
    try {
      const res = await sidecar.fetch(`http://127.0.0.1:${server.address().port}/chat`, { method: 'POST', body: '{}' })
      expect(await res.text()).toBe('data: first\n\ndata: last\n\ndata: [DONE]\n\n')
    } finally {
      await sidecar.close()
      server.closeAllConnections()
      await new Promise((resolve) => server.close(resolve))
    }
  })

  test('forwards upstream headers before the first token of a large request', async () => {
    const info = findNodeRuntime({})
    if (!info?.exactDesktopRange) return
    let releaseBody
    let receivedBody = ''
    const server = http.createServer((req, res) => {
      req.setEncoding('utf8')
      req.on('data', (chunk) => { receivedBody += chunk })
      req.on('end', () => {
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        res.flushHeaders()
        releaseBody = () => { if (!res.writableEnded) res.end('data: first\n\ndata: [DONE]\n\n') }
      })
    })
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
    const sidecar = createNodeSidecarFetch({ nodeInfo: info, log: () => {} })
    const controller = new AbortController()
    const body = JSON.stringify({ messages: [{ role: 'user', content: '上下文'.repeat(100000) }] })
    let timer
    try {
      const result = await Promise.race([
        sidecar.fetch(`http://127.0.0.1:${server.address().port}/chat`, { method: 'POST', body, signal: controller.signal }),
        new Promise((resolve) => { timer = setTimeout(() => resolve('headers blocked'), 2000) }),
      ])
      expect(result).not.toBe('headers blocked')
      expect(receivedBody).toBe(body)
      releaseBody()
      expect(await result.text()).toContain('data: first')
    } finally {
      clearTimeout(timer)
      releaseBody?.()
      controller.abort()
      await sidecar.close()
      server.closeAllConnections()
      await new Promise((resolve) => server.close(resolve))
    }
  })

  test('respects LOOMY_DESKTOP_NODE=0 and falls back to Bun fetch when unavailable', async () => {
    const disabled = findNodeRuntime({ env: { LOOMY_DESKTOP_NODE: '0' } })
    expect(disabled.disabled).toBe(true)
    const calls = []
    const fallback = async (url, init) => {
      calls.push({ url, method: init?.method })
      return new Response('fallback-ok', { status: 200, headers: { 'x-fallback': '1' } })
    }
    const sidecar = createNodeSidecarFetch({ nodeInfo: { unavailable: true }, fallback, log: () => {} })
    expect(sidecar.available).toBe(false)
    const res = await sidecar.fetch('https://loomyad.xunfei.cn/api/v1/chat/completions', { method: 'POST', body: '{}' })
    expect(await res.text()).toBe('fallback-ok')
    expect(calls).toHaveLength(1)
    expect(sidecar.stats.fallbacks).toBe(1)
    await sidecar.close()
  })

  test('when Node 24 + undici 7.21 is available: bridge preserves header order, streams body, and reports stats', async () => {
    const info = findNodeRuntime({})
    if (!info?.exactDesktopRange) return // CI without Node 24: optional real-bridge test
    const seen = []
    const server = http.createServer((req, res) => {
      let body = ''
      req.on('data', (c) => { body += c })
      req.on('end', () => {
        seen.push({ rawHeaders: req.rawHeaders, body, method: req.method })
        res.writeHead(200, { 'content-type': 'text/event-stream', 'x-mock': 'yes' })
        res.write('data: one\n\n')
        res.end('data: two\n\n')
      })
    })
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
    const port = server.address().port
    const sidecar = createNodeSidecarFetch({ nodeInfo: info, log: () => {} })
    try {
      const res = await sidecar.fetch(`http://127.0.0.1:${port}/echo`, {
        method: 'POST',
        headers: { 'X-Loomy-Client': 'loomy-desktop/2.0.2', 'Content-Type': 'application/json' },
        body: '{"hello":"世界"}',
      })
      expect(res.status).toBe(200)
      expect(res.headers.get('x-mock')).toBe('yes')
      expect(await res.text()).toBe('data: one\n\ndata: two\n\n')
      expect(seen).toHaveLength(1)
      expect(seen[0].method).toBe('POST')
      expect(seen[0].body).toBe('{"hello":"世界"}')
      // Node fetch 保留显式头顺序，默认头追加在后；Bun fetch 则会按名称排序
      const names = []
      for (let i = 0; i < seen[0].rawHeaders.length; i += 2) names.push(seen[0].rawHeaders[i])
      expect(names.indexOf('X-Loomy-Client')).toBeLessThan(names.indexOf('accept'))
      expect(names[0]).toBe('host')
      expect(names[1]).toBe('connection')
      expect(sidecar.stats.requests).toBe(1)
      expect(sidecar.stats.fallbacks).toBe(0)
      expect(sidecar.stats.readyMs).toBeGreaterThan(0)
    } finally {
      await sidecar.close()
      await new Promise((resolve) => server.close(resolve))
    }
  })
})
