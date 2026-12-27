import { describe, expect, test } from 'bun:test'
import http from 'node:http'
import { EventEmitter } from 'node:events'
import { streamWithPoints } from './src/proxy.mjs'
import { createNodeSidecarFetch, findNodeRuntime } from './src/sidecar-client.mjs'

const encoder = new TextEncoder()
const SSE = { 'content-type': 'text/event-stream' }

function sseResponse(text) {
  return new Response(text, { status: 200, headers: SSE })
}

function timeout(ms, label) {
  return new Promise((_, reject) => setTimeout(() => reject(new Error(`timeout: ${label}`)), ms))
}

function racing(promise, ms, label) {
  return Promise.race([promise, timeout(ms, label)])
}

describe('SSE 流契约', () => {
  test('finish 帧后仍保留 usage 和 DONE', async () => {
    const out = streamWithPoints(sseResponse('data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\ndata: {"choices":[],"usage":{"points_consumed":2}}\n\ndata: [DONE]\n\n'))
    const text = await out.text()
    expect(text).toContain('"credit":2')
    expect(text).toContain('data: [DONE]')
  })

  test('event error 前缀不掩盖 data 错误', async () => {
    const out = streamWithPoints(sseResponse('event: error\ndata: {"error":{"message":"upstream failure"}}\n\n'))
    await expect(out.text()).rejects.toThrow('upstream failure')
  })

  test('收到 [DONE] 立即收尾并取消上游，不等 EOF', async () => {
    const chunks = [
      'data: {"id":"c1","choices":[{"delta":{"content":"hi"}}]}\n\n',
      'data: [DONE]\n\n',
    ]
    let cancelled = 0
    const body = new ReadableStream({
      pull(controller) {
        if (chunks.length) controller.enqueue(encoder.encode(chunks.shift()))
      },
      cancel() { cancelled += 1 },
    })
    const out = streamWithPoints(new Response(body, { status: 200, headers: SSE }))
    const text = await racing(out.text(), 1500, '[DONE] 后仍在等上游 EOF')
    expect(text).toBe('data: {"id":"c1","choices":[{"delta":{"content":"hi"}}]}\n\ndata: [DONE]\n\n')
    expect(cancelled).toBe(1)
  })

  test('EOF 缺完成标记时流报错，不伪装正常结束', async () => {
    const out = streamWithPoints(sseResponse('data: {"choices":[{"delta":{"content":"半句"}}]}\n\n'))
    await expect(out.text()).rejects.toThrow(/完成标记|中断/)
  })

  test('finish_reason 视为正常完成，不误报断流', async () => {
    const out = streamWithPoints(sseResponse('data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n'))
    expect(await out.text()).toContain('"finish_reason":"stop"')
  })

  test('上游错误帧让流报错并带上上游原文', async () => {
    const out = streamWithPoints(sseResponse('data: {"error":{"type":"rate_limit_error","message":"模型服务当前繁忙，请稍候"}}\n\n'))
    await expect(out.text()).rejects.toThrow(/模型服务当前繁忙/)
  })

  test('error 为 null 的帧不当作错误帧', async () => {
    const out = streamWithPoints(sseResponse('data: {"choices":[{"delta":{"content":"ok"}}],"error":null}\n\ndata: [DONE]\n\n'))
    expect(await out.text()).toContain('"content":"ok"')
  })

  test('尾部半块里只有 [DONE] 也算完成', async () => {
    const out = streamWithPoints(sseResponse('data: {"choices":[{"delta":{"content":"ok"}}]}\n\ndata: [DONE]'))
    expect(await out.text()).toContain('data: [DONE]')
  })
})

describe('sidecar 背压取消', () => {
  test('等 drain 在 close / error 也结束，并清理监听器', async () => {
    const { _sidecar } = await import('./src/sidecar-server.mjs')
    expect(typeof _sidecar?.waitDrain).toBe('function')

    const byClose = new EventEmitter()
    const waitingClose = _sidecar.waitDrain(byClose)
    byClose.emit('close')
    await racing(waitingClose, 300, 'close 未结束 drain 等待')

    const byError = new EventEmitter()
    const waitingError = _sidecar.waitDrain(byError)
    byError.emit('error', new Error('EPIPE'))
    await racing(waitingError, 300, 'error 未结束 drain 等待')

    const byDrain = new EventEmitter()
    const waitingDrain = _sidecar.waitDrain(byDrain)
    byDrain.emit('drain')
    await racing(waitingDrain, 300, 'drain 事件未结束等待')

    for (const res of [byClose, byError, byDrain]) {
      expect(res.listenerCount('drain')).toBe(0)
      expect(res.listenerCount('close')).toBe(0)
      expect(res.listenerCount('error')).toBe(0)
    }
  })

  test('客户端在背压中取消后，sidecar 仍能继续服务', async () => {
    const info = findNodeRuntime({})
    if (!info?.exactDesktopRange) return
    const big = 'x'.repeat(64 * 1024)
    const server = http.createServer((req, res) => {
      req.resume()
      req.on('end', () => {
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        res.write('data: first\n\n')
        const timer = setInterval(() => { if (!res.destroyed) res.write(`data: ${big}\n\n`) }, 10)
        res.once('close', () => clearInterval(timer))
      })
    })
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
    const port = server.address().port
    const sidecar = createNodeSidecarFetch({ nodeInfo: info, log: () => {} })
    try {
      const first = await sidecar.fetch(`http://127.0.0.1:${port}/slow`, { method: 'POST', body: '{}' })
      const reader = first.body.getReader()
      await reader.read()
      await reader.cancel('client gone')
      await new Promise((resolve) => setTimeout(resolve, 150))
      const second = await racing(
        sidecar.fetch(`http://127.0.0.1:${port}/slow`, { method: 'POST', body: '{}' }),
        5000,
        'sidecar 在客户端取消后不再响应',
      )
      expect(second.status).toBe(200)
      await second.body.cancel('done')
    } finally {
      await sidecar.close()
      server.closeAllConnections()
      await new Promise((resolve) => server.close(resolve))
    }
  })
})
