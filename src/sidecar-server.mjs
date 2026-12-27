import http from 'node:http'
import crypto from 'node:crypto'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const token = crypto.randomBytes(24).toString('hex')
const idleMs = Number(process.argv[2] || 300000)
const MAX_BODY = 16 * 1024 * 1024
const STRIP_RESPONSE_HEADERS = new Set([
  'content-encoding', 'content-length', 'transfer-encoding', 'connection', 'keep-alive', 'upgrade', 'trailer', 'proxy-authenticate',
])
let lastActivity = Date.now()
let requests = 0
let activeRequests = 0

function sendBridgeError(res, error) {
  if (res.headersSent) { try { res.destroy() } catch {} ; return }
  const name = String(error?.name || 'Error').slice(0, 80)
  const code = String(error?.cause?.code || error?.code || '').slice(0, 80)
  const message = String(error?.cause?.message || error?.message || error).slice(0, 500)
  res.writeHead(502, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-loomy-bridge-error': '1',
    'x-loomy-bridge-error-name': name,
  })
  res.end(JSON.stringify({ error: { name, code, message } }))
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    req.on('data', (c) => {
      size += c.length
      if (size > MAX_BODY) { reject(Object.assign(new Error('bridge request body too large'), { code: 'BRIDGE_BODY_TOO_LARGE' })); req.destroy(); return }
      chunks.push(c)
    })
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.on('error', reject)
    req.on('aborted', () => reject(Object.assign(new Error('bridge request aborted'), { code: 'BRIDGE_ABORTED' })))
  })
}

function tokenOk(value) {
  const a = Buffer.from(String(value || ''))
  const b = Buffer.from(token)
  return a.length === b.length && crypto.timingSafeEqual(a, b)
}

function waitDrain(res) {
  if (res.destroyed) return Promise.resolve()
  return new Promise((resolve) => {
    const settle = () => {
      res.off('drain', settle)
      res.off('close', settle)
      res.off('error', settle)
      resolve()
    }
    res.on('drain', settle)
    res.on('close', settle)
    res.on('error', settle)
  })
}

const server = http.createServer(async (req, res) => {
  lastActivity = Date.now()
  activeRequests += 1
  let settled = false
  const settle = () => {
    if (settled) return
    settled = true
    activeRequests -= 1
    lastActivity = Date.now()
  }
  res.once('finish', settle)
  res.once('close', settle)
  try {
    if (req.method !== 'POST' || req.url !== '/fetch') {
      res.writeHead(404, { 'content-type': 'application/json' }); res.end('{"error":"not found"}'); return
    }
    if (!tokenOk(req.headers['x-loomy-bridge-token'])) {
      res.writeHead(401, { 'content-type': 'application/json' }); res.end('{"error":"bad token"}'); return
    }
    const raw = await readBody(req)
    let spec
    try { spec = JSON.parse(raw) } catch { res.writeHead(400, { 'content-type': 'application/json' }); res.end('{"error":"bad json"}'); return }
    let target
    try { target = new URL(String(spec.url || '')) } catch { res.writeHead(400, { 'content-type': 'application/json' }); res.end('{"error":"bad url"}'); return }
    if (!['http:', 'https:'].includes(target.protocol)) { res.writeHead(400, { 'content-type': 'application/json' }); res.end('{"error":"bad protocol"}'); return }
    const method = String(spec.method || 'GET').toUpperCase()
    if (!['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'].includes(method)) { res.writeHead(400, { 'content-type': 'application/json' }); res.end('{"error":"bad method"}'); return }
    if (!Array.isArray(spec.headers) || spec.headers.length > 128) { res.writeHead(400, { 'content-type': 'application/json' }); res.end('{"error":"bad headers"}'); return }
    for (const pair of spec.headers) {
      if (!Array.isArray(pair) || pair.length !== 2 || typeof pair[0] !== 'string' || typeof pair[1] !== 'string' || /[\r\n]/.test(pair[0] + pair[1])) {
        res.writeHead(400, { 'content-type': 'application/json' }); res.end('{"error":"bad header entry"}'); return
      }
    }
    let body
    if (spec.body !== undefined && spec.body !== null) {
      if (typeof spec.body !== 'string') { res.writeHead(400, { 'content-type': 'application/json' }); res.end('{"error":"bad body"}'); return }
      body = spec.bodyEncoding === 'base64' ? Buffer.from(spec.body, 'base64') : spec.body
      if (method === 'GET' || method === 'HEAD') { res.writeHead(400, { 'content-type': 'application/json' }); res.end('{"error":"body on GET/HEAD"}'); return }
    }
    const redirect = ['manual', 'follow', 'error'].includes(spec.redirect) ? spec.redirect : 'manual'
    const controller = new AbortController()
    let clientGone = false
    const onGone = () => { if (!res.writableFinished) { clientGone = true; controller.abort() } }
    req.once('aborted', onGone)
    res.once('close', onGone)
    res.once('error', onGone)
    requests += 1
    let upstream
    try {
      upstream = await fetch(target.href, {
        method,
        headers: spec.headers,
        body,
        redirect,
        signal: controller.signal,
      })
    } catch (error) {
      if (clientGone || error?.name === 'AbortError') { try { res.destroy() } catch {} ; return }
      sendBridgeError(res, error)
      return
    }
    if (clientGone) { try { upstream.body?.cancel() } catch {} ; return }
    const outHeaders = {}
    for (const [name, value] of upstream.headers) {
      if (STRIP_RESPONSE_HEADERS.has(name.toLowerCase())) continue
      outHeaders[name] = value
    }
    if (upstream.statusText) res.writeHead(upstream.status, upstream.statusText, outHeaders)
    else res.writeHead(upstream.status, outHeaders)
    res.flushHeaders()
    if (method === 'HEAD' || upstream.body === null || [204, 304].includes(upstream.status)) { res.end(); return }
    try {
      for await (const chunk of upstream.body) {
        if (clientGone || res.destroyed) break
        if (!res.write(chunk)) {
          await waitDrain(res)
          if (clientGone || res.destroyed) break
        }
      }
      if (clientGone || res.destroyed) return
      res.end()
    } catch (error) {
      if (!clientGone) { try { res.destroy(error instanceof Error ? error : undefined) } catch {} }
    }
  } catch (error) {
    sendBridgeError(res, error)
  }
})

server.keepAliveTimeout = 65000
server.on('error', (error) => {
  process.stderr.write(`sidecar server error: ${error?.message || error}\n`)
  process.exit(1)
})

function shutdown() {
  try { server.close() } catch {}
  try { process.exit(0) } catch {}
}

function start() {
  server.listen(0, '127.0.0.1', () => {
    const { port } = server.address()
    process.stdout.write(JSON.stringify({
      ready: true, port, token, pid: process.pid, runtime: 'node',
      versions: { node: process.version, openssl: process.versions.openssl, undici: process.versions.undici },
    }) + '\n')
  })
  process.stdin.resume()
  process.stdin.on('end', shutdown)
  process.stdin.on('close', shutdown)
  process.stdin.on('error', shutdown)
  process.on('SIGTERM', shutdown)
  process.on('SIGINT', shutdown)
  const idleTimer = setInterval(() => {
    if (activeRequests === 0 && Date.now() - lastActivity > idleMs) shutdown()
  }, Math.max(1000, Math.min(30000, idleMs / 2)))
  idleTimer.unref()
  process.on('exit', () => { process.stderr.write(`sidecar exiting; requests=${requests}\n`) })
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) start()

export const _sidecar = { waitDrain }
