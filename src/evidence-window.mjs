import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn, execFileSync } from 'node:child_process'
import { findChromiumExecutable } from './browser.mjs'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const safeKill = (child) => {
  if (!child?.pid) return
  try {
    if (process.platform === 'win32') execFileSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' })
    else child.kill('SIGKILL')
  } catch { }
}

export async function openHeadlessEvidenceWindow({
  url,
  executable = findChromiumExecutable({ env: process.env }),
  timeoutMs = 30_000,
  signal,
  onError = () => {},
  headless = true,
  env = process.env,
  profileDir: givenProfileDir = '',
  userAgent = '',
  keepProfile = false,
} = {}) {
  const parsed = new URL(url)
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') throw new Error('设备证据窗口地址无效')
  if (!executable) throw new Error('没有找到 Chrome / Edge（可用 LOOMY_DESKTOP_BROWSER 指定）')
  if (signal?.aborted) throw signal.reason ?? new DOMException('Aborted', 'AbortError')

  const persistent = typeof givenProfileDir === 'string' && givenProfileDir.trim() !== ''
  const profileDir = persistent
    ? (fs.mkdirSync(givenProfileDir, { recursive: true, mode: 0o700 }), givenProfileDir)
    : fs.mkdtempSync(path.join(os.tmpdir(), 'loomy-evidence-window-'))
  const ownsProfile = !persistent && !keepProfile
  const args = [
    ...(headless ? ['--headless=new'] : ['--window-position=-32000,-32000']),
    '--remote-debugging-port=0',
    '--remote-allow-origins=*',
    '--disable-blink-features=AutomationControlled',
    `--user-data-dir=${profileDir}`,
    ...(typeof userAgent === 'string' && userAgent ? [`--user-agent=${userAgent}`] : []),
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-features=Translate',
    '--disable-sync',
    '--disable-extensions',
    '--disable-background-networking',
    '--window-size=1180,860',
    'about:blank',
  ]
  const child = spawn(executable, args, { stdio: 'ignore', windowsHide: true, env })
  let browserWs = null
  let pageWs = null
  let closed = false
  let failed = false
  let timer = null

  const removeProfile = (attempt = 0) => {
    if (!ownsProfile) return
    try {
      fs.rmSync(profileDir, { recursive: true, force: true, maxRetries: 4, retryDelay: 120 })
      return
    } catch { }
    if (attempt < 5) {
      const t = setTimeout(() => removeProfile(attempt + 1), 400 * (attempt + 1))
      t.unref?.()
    }
  }
  child.once('exit', () => { if (closed) removeProfile() })
  const cleanup = () => {
    if (closed) return
    closed = true
    if (timer) clearTimeout(timer)
    try { pageWs?.close() } catch { }
    try { browserWs?.close() } catch { }
    safeKill(child)
    removeProfile()
  }
  const fail = (code) => {
    if (closed || failed) return
    failed = true
    cleanup()
    try { onError(code) } catch { }
  }
  const onAbort = () => { fail(undefined) }
  signal?.addEventListener('abort', onAbort, { once: true })
  child.once('exit', (code) => { if (!closed && code !== 0) fail('DEVICE_EVIDENCE_WINDOW_FAILED') })
  child.once('error', () => fail('DEVICE_EVIDENCE_WINDOW_FAILED'))

  try {
    const portFile = path.join(profileDir, 'DevToolsActivePort')
    const deadline = Date.now() + Math.min(timeoutMs, 15_000)
    let port = 0
    while (Date.now() < deadline) {
      if (closed) throw new Error('设备证据窗口已关闭')
      try {
        const line = fs.readFileSync(portFile, 'utf8').split(/\r?\n/)[0]
        const n = Number(line)
        if (Number.isInteger(n) && n > 0) { port = n; break }
      } catch { }
      await sleep(120)
    }
    if (!port) throw new Error('设备证据窗口调试端口未就绪')

    const version = await (await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(4000) })).json()
    browserWs = new WebSocket(version.webSocketDebuggerUrl)
    await new Promise((resolve, reject) => {
      browserWs.addEventListener('open', resolve, { once: true })
      browserWs.addEventListener('error', () => reject(new Error('设备证据窗口连接失败')), { once: true })
    })
    let page = null
    for (let i = 0; i < 40 && !page; i += 1) {
      const pages = await (await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(4000) })).json().catch(() => [])
      page = (Array.isArray(pages) ? pages : []).find((p) => p?.type === 'page' && p.webSocketDebuggerUrl)
      if (!page) await sleep(100)
    }
    if (!page) throw new Error('设备证据窗口没有可用页面')
    pageWs = new WebSocket(page.webSocketDebuggerUrl)
    await new Promise((resolve, reject) => {
      pageWs.addEventListener('open', resolve, { once: true })
      pageWs.addEventListener('error', () => reject(new Error('设备证据窗口页面连接失败')), { once: true })
    })
    let seq = 0
    const pending = new Map()
    pageWs.addEventListener('message', (event) => {
      let msg
      try { msg = JSON.parse(typeof event.data === 'string' ? event.data : Buffer.from(event.data).toString('utf8')) } catch { return }
      if (msg.id && pending.has(msg.id)) {
        const { resolve, reject } = pending.get(msg.id)
        pending.delete(msg.id)
        if (msg.error) reject(new Error(String(msg.error.message || 'CDP error')))
        else resolve(msg.result)
      }
    })
    pageWs.addEventListener('close', () => { if (!closed) fail('DEVICE_EVIDENCE_WINDOW_FAILED') })
    const cdp = (method, params = {}, timeout = 8000) => new Promise((resolve, reject) => {
      const id = ++seq
      const t = setTimeout(() => { pending.delete(id); reject(new Error(`CDP timeout ${method}`)) }, timeout)
      pending.set(id, {
        resolve: (v) => { clearTimeout(t); resolve(v) },
        reject: (e) => { clearTimeout(t); reject(e) },
      })
      pageWs.send(JSON.stringify({ id, method, params }))
    })
    await cdp('Page.enable').catch(() => {})
    const nav = await cdp('Page.navigate', { url })
    if (nav?.errorText) throw new Error(`设备证据页加载失败：${nav.errorText}`)
    timer = setTimeout(() => fail('DEVICE_EVIDENCE_WINDOW_TIMEOUT'), Math.max(1000, timeoutMs))
    timer.unref?.()
    return {
      port,
      pid: child.pid,
      close() {
        try { signal?.removeEventListener('abort', onAbort) } catch { }
        cleanup()
      },
    }
  } catch (error) {
    try { signal?.removeEventListener('abort', onAbort) } catch { }
    cleanup()
    throw error
  }
}

export const _internal = { safeKill }
