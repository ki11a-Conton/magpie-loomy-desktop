// 无头 Chromium 证据窗口（插件可直接借鉴的 launchSilent 实现）。
// 对应桌面端 createDeviceEvidenceWindow（chunk-2ADW5JLJ.js @1616738）：
//   - show:false / skipTaskbar:true 的独立 BrowserWindow；partition "loomy-device-evidence"（内存态、无登录 Cookie）；
//   - 只允许访问 loomy 站点 + 腾讯图灵盾两个域名；本原型用“独立临时 profile + 无 Cookie”近似其隔离性；
//   - 30s 窗口超时 → onError('DEVICE_EVIDENCE_WINDOW_TIMEOUT')；
//   - 采集结束（result delivered）后由调用方 close()。
// 真实账号实测（2026-12-22）：silent:true 请求 + 本函数打开 openUrl（不点任何按钮）→ 约 4.3s 后 delivered。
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
  } catch { /* ignore */ }
}

/**
 * 在隐藏/无头 Chromium 中打开设备证据页，只做“打开并加载”，不做任何点击。
 * @param {object} opts
 * @param {string} opts.url openUrl（由 device-evidence/requests 返回，已用 validateEvidenceUrl 校验）
 * @param {string} [opts.executable] 浏览器可执行文件；默认本机 Chrome/Edge
 * @param {number} [opts.timeoutMs] 窗口超时（桌面端默认 30s）；超时调用 onError('DEVICE_EVIDENCE_WINDOW_TIMEOUT')
 * @param {AbortSignal} [opts.signal]
 * @param {(code?: string) => void} [opts.onError]
 * @param {boolean} [opts.headless] 默认 true；false 时用离屏窗口（不推荐，可能被用户看到）
 * @param {object} [opts.env]
 * @param {string} [opts.profileDir] 指定 Chrome profile 目录（spoof：每身份隔离持久 profile，不删除）
 * @param {string} [opts.userAgent] 指定 Chrome UA（spoof：与身份 profile 一致）
 * @param {boolean} [opts.keepProfile] 关闭时保留 profileDir（spoof 持久身份需要）
 * @returns {Promise<{close: () => void, port: number, pid: number}>}
 */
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
    if (!ownsProfile) return // 持久身份 profile（spoof）或调用方提供的目录：不删除
    try {
      fs.rmSync(profileDir, { recursive: true, force: true, maxRetries: 4, retryDelay: 120 })
      return
    } catch { /* Chrome 退出后句柄释放有延迟，稍后重试 */ }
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
    try { pageWs?.close() } catch { /* ignore */ }
    try { browserWs?.close() } catch { /* ignore */ }
    safeKill(child)
    // Chrome 退出时文件句柄可能尚未释放：先试一次，并在后续几秒内退避重试（实测立即删除会遗留空 profile 目录）
    removeProfile()
  }
  const fail = (code) => {
    if (closed || failed) return
    failed = true
    cleanup()
    try { onError(code) } catch { /* ignore */ }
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
      } catch { /* not ready */ }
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
        try { signal?.removeEventListener('abort', onAbort) } catch { /* ignore */ }
        cleanup()
      },
    }
  } catch (error) {
    try { signal?.removeEventListener('abort', onAbort) } catch { /* ignore */ }
    cleanup()
    throw error
  }
}

export const _internal = { safeKill }
