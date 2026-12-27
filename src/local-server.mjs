import http from 'node:http'
import path from 'node:path'
import { randomToken } from './util.mjs'

export function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;')
}

export async function startLocalServer({ handler, pathPrefix = '/', signal } = {}) {
  const server = http.createServer((req, res) => {
    Promise.resolve()
      .then(() => handler(req, res))
      .catch((error) => {
        try {
          if (!res.headersSent) res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' })
          res.end(`server error: ${error?.message ?? error}`)
        } catch { }
      })
  })
  const port = await new Promise((resolve, reject) => {
    const onError = (error) => reject(new Error(`本地端口监听失败：${error?.message ?? error}`))
    server.once('error', onError)
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', onError)
      server.on('error', () => {})
      server.unref?.()
      const addr = server.address()
      resolve(typeof addr === 'object' && addr ? addr.port : 0)
    })
  })
  const base = `http://127.0.0.1:${port}`
  let closed = false
  const close = () => new Promise((resolve) => {
    if (closed) return resolve()
    closed = true
    try { server.close(() => resolve()) } catch { resolve() }
    setTimeout(() => { try { server.closeAllConnections?.() } catch { } }, 50).unref?.()
  })
  signal?.addEventListener?.('abort', () => { close() }, { once: true })
  return { port, base, url: `${base}${pathPrefix}`, close }
}

export function sendJson(res, status, payload) {
  const body = JSON.stringify(payload)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(body),
  })
  res.end(body)
}

export function sendHtml(res, status, html) {
  const body = String(html)
  res.writeHead(status, {
    'content-type': 'text/html; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(body),
  })
  res.end(body)
}

export function readJsonBody(req, limit = 64 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0
    const chunks = []
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > limit) {
        reject(new Error('请求体过大'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'))
      } catch {
        reject(new Error('请求体不是 JSON'))
      }
    })
    req.on('error', reject)
  })
}

export function pageShell({ title, body, script = '', head = '' }) {
  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escapeHtml(title)}</title>
<style>
  :root { color-scheme: light dark; }
  * { box-sizing: border-box; }
  body { margin: 0; font-family: system-ui, -apple-system, "Segoe UI", "Microsoft YaHei", sans-serif;
         background: #0f1115; color: #e8ebf2; display: flex; justify-content: center; padding: 40px 16px; }
  .card { width: min(560px, 100%); background: #171a21; border: 1px solid #2a2f3a; border-radius: 14px; padding: 24px 26px; }
  h1 { font-size: 20px; margin: 0 0 8px; }
  p { line-height: 1.65; font-size: 14px; color: #b7bfcc; margin: 8px 0; }
  .ok { color: #7ee2a8; } .bad { color: #ff8a8a; } .muted { color: #8b94a7; font-size: 13px; }
  code { background: #0c0e12; border: 1px solid #262b35; padding: 2px 6px; border-radius: 6px; font-size: 12px; }
  button { margin-top: 12px; background: #3b82f6; color: #fff; border: 0; border-radius: 8px; padding: 10px 16px; font-size: 14px; cursor: pointer; }
  #captcha { margin-top: 16px; min-height: 60px; }
  a { color: #7cb3ff; }
</style>${head}</head>
<body><div class="card">${body}</div>${script ? `<script>${script}</script>` : ''}</body></html>`
}

export function randomSessionId() {
  return randomToken(18)
}

export async function openInDefaultBrowser(url, { env = process.env } = {}) {
  try {
    const { spawn } = await import('node:child_process')
    if (process.platform === 'win32') {
      const shell = env.ComSpec || path.win32.join(env.SystemRoot || env.windir || 'C:\\Windows', 'System32', 'cmd.exe')
      const child = spawn(shell, ['/c', 'start', '', url], { stdio: 'ignore', detached: true, env })
      child.on('error', () => {})
      child.unref()
      return true
    }
    const child = process.platform === 'darwin'
      ? spawn('open', [url], { stdio: 'ignore', detached: true })
      : spawn('xdg-open', [url], { stdio: 'ignore', detached: true })
    child.on('error', () => {})
    child.unref()
    return true
  } catch {
    return false
  }
}
