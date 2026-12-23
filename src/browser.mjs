// 最小 Chromium CDP 控制器：启动本机 Chrome/Edge、读/写 Cookie、打开标签页、关闭浏览器。
// 用途：设备证据页面采集、Geetest 验证页兜底、通用调试（登录已改用免滑块短信/令牌/Cookie，不再用浏览器登录）。
// 同一时刻只允许一个浏览器实例占用插件 profile（串行队列）。
import { execFileSync, spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { browserProfileDir } from './store.mjs'
import { clipText, sleep } from './util.mjs'

const WINDOWS_CANDIDATES = [
  'Google\\Chrome\\Application\\chrome.exe',
  'Google\\Chrome Beta\\Application\\chrome.exe',
  'Microsoft\\Edge\\Application\\msedge.exe',
  'Microsoft\\Edge Beta\\Application\\msedge.exe',
  'BraveSoftware\\Brave-Browser\\Application\\brave.exe',
  'Chromium\\Application\\chrome.exe',
]

export function findChromiumExecutable({ env = process.env } = {}) {
  const override = String(env.LOOMY_DESKTOP_BROWSER ?? '').trim()
  if (override && fs.existsSync(override)) return override
  const roots = [env.LOCALAPPDATA, env.PROGRAMFILES, env['PROGRAMFILES(X86)'], env.ProgramW6432].filter(Boolean)
  const candidates = []
  for (const rel of WINDOWS_CANDIDATES) {
    for (const root of roots) candidates.push(path.join(root, rel))
  }
  if (process.platform === 'darwin') {
    candidates.push(
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
      '/Applications/Chromium.app/Contents/MacOS/Chromium',
    )
  }
  if (process.platform === 'linux') {
    candidates.push(
      '/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/usr/bin/chromium',
      '/usr/bin/chromium-browser', '/usr/bin/microsoft-edge',
    )
  }
  for (const candidate of candidates) {
    try {
      if (candidate && fs.statSync(candidate).isFile()) return candidate
    } catch { /* next */ }
  }
  return ''
}

export function browserLaunchArgs({ profileDir, url }) {
  return [
    '--remote-debugging-port=0',
    '--remote-allow-origins=*',
    // Chrome 159 仅凭 --remote-debugging-port 就会把 navigator.webdriver 置为 true，Loomy 登录/短信安全验证会因此判环境不安全并拒绝发码。
    // 保留 CDP 自动读 Cookie 的能力，同时关闭 AutomationControlled 指纹（实测 navigator.webdriver=false）。
    '--disable-blink-features=AutomationControlled',
    // Chrome 159 仅凭 --remote-debugging-port 就会把 navigator.webdriver 置为 true，Loomy 登录/短信安全验证会因此判环境不安全并拒绝发码。
    // 保留 CDP 自动读 Cookie 的能力，同时关闭 AutomationControlled 指纹（实测 navigator.webdriver=false）。
    `--user-data-dir=${profileDir}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-features=Translate',
    '--disable-sync',
    '--disable-extensions',
    '--disable-background-networking',
    '--window-size=1180,860',
    ...(url ? ['--new-window', url] : []),
  ]
}

async function waitForDevToolsPort(profileDir, { timeoutMs = 30_000, signal } = {}) {
  const portFile = path.join(profileDir, 'DevToolsActivePort')
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (signal?.aborted) throw new DOMException('Aborted', 'AbortError')
    try {
      const [portLine] = fs.readFileSync(portFile, 'utf8').split(/\r?\n/)
      const port = Number(portLine)
      if (Number.isInteger(port) && port > 0) return port
    } catch { /* not ready */ }
    await sleep(120)
  }
  throw new Error(`浏览器调试端口 ${Math.round(timeoutMs / 1000)} 秒内未就绪`)
}

async function fetchJson(url, { timeoutMs = 3000 } = {}) {
  const response = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) })
  if (!response.ok) throw new Error(`CDP HTTP ${response.status}`)
  return response.json()
}

function openWs(url, { timeoutMs = 8000 } = {}) {
  return new Promise((resolve, reject) => {
    let socket
    try {
      socket = new WebSocket(url)
    } catch (error) {
      reject(error)
      return
    }
    const timer = setTimeout(() => {
      try { socket.close() } catch { /* ignore */ }
      reject(new Error('CDP WebSocket 连接超时'))
    }, timeoutMs)
    timer.unref?.()
    socket.addEventListener('open', () => {
      clearTimeout(timer)
      resolve(socket)
    }, { once: true })
    socket.addEventListener('error', () => {
      clearTimeout(timer)
      reject(new Error('CDP WebSocket 连接失败'))
    }, { once: true })
  })
}

class CdpConnection {
  constructor(socket) {
    this.socket = socket
    this.pending = new Map()
    this.sequence = 0
    this.closed = false
    socket.addEventListener('message', (event) => {
      let message
      try { message = JSON.parse(typeof event.data === 'string' ? event.data : Buffer.from(event.data).toString('utf8')) } catch { return }
      if (message.id && this.pending.has(message.id)) {
        const entry = this.pending.get(message.id)
        this.pending.delete(message.id)
        if (message.error) entry.reject(new Error(String(message.error.message || 'CDP error')))
        else entry.resolve(message.result)
      }
    })
    socket.addEventListener('close', () => {
      this.closed = true
      for (const entry of this.pending.values()) entry.reject(new Error('CDP 连接已关闭'))
      this.pending.clear()
    })
    socket.addEventListener('error', () => {
      for (const entry of this.pending.values()) entry.reject(new Error('CDP 连接出错'))
      this.pending.clear()
    })
  }

  send(method, params = {}, { timeoutMs = 15_000 } = {}) {
    if (this.closed) return Promise.reject(new Error('CDP 连接已关闭'))
    const id = ++this.sequence
    return new Promise((resolve, reject) => {
      const timer = timeoutMs > 0 ? setTimeout(() => {
        if (!this.pending.delete(id)) return
        reject(new Error(`CDP 调用超时：${method}`))
      }, timeoutMs) : null
      timer?.unref?.()
      this.pending.set(id, {
        resolve: (value) => { if (timer) clearTimeout(timer); resolve(value) },
        reject: (error) => { if (timer) clearTimeout(timer); reject(error) },
      })
      try {
        this.socket.send(JSON.stringify({ id, method, params }))
      } catch (error) {
        this.pending.delete(id)
        if (timer) clearTimeout(timer)
        reject(error)
      }
    })
  }

  close() {
    this.closed = true
    try { this.socket.close() } catch { /* ignore */ }
  }
}

function killTree(child) {
  try {
    if (!child?.pid) return
    if (process.platform === 'win32') {
      execFileSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' })
    } else {
      child.kill('SIGKILL')
    }
  } catch { /* already gone */ }
}

// 串行化：同一时间只允许一个浏览器流程使用 profile。
let browserQueue = Promise.resolve()
function enqueue(fn) {
  const run = browserQueue.then(fn, fn)
  browserQueue = run.catch(() => {})
  return run
}

/**
 * 启动 CDP 浏览器并返回控制器。调用方必须 finally close()。
 * @returns {Promise<{port:number, profileDir:string, navigate(url:string):Promise<void>, openTab(url:string):Promise<void>, cookiesFor(urls:string[]):Promise<Array<object>>, setCookie(cookie:object):Promise<void>, currentUrl():Promise<string>, evaluate(expression:string):Promise<any>, close():Promise<void>}>}
 */
export async function launchBrowser({ url = 'about:blank', timeoutMs = 30_000, signal, env = process.env, keepOpen = false, profileDir: givenProfileDir = '' } = {}) {
  return enqueue(async () => {
    const executable = findChromiumExecutable({ env })
    if (!executable) throw new Error('没有找到 Chrome / Edge（可用环境变量 LOOMY_DESKTOP_BROWSER 指定可执行文件）')
    const profileDir = givenProfileDir || browserProfileDir()
    try { fs.rmSync(path.join(profileDir, 'DevToolsActivePort'), { force: true }) } catch { /* ignore */ }
    const child = spawn(executable, browserLaunchArgs({ profileDir, url }), {
      stdio: 'ignore',
      windowsHide: false,
      detached: false,
    })
    child.on('error', () => {})
    let browserWsUrl = ''
    let browserConn = null
    let pageConn = null
    let closed = false

    const close = async () => {
      if (closed) return
      closed = true
      try { pageConn?.close() } catch { /* ignore */ }
      try {
        if (browserConn && !browserConn.closed) {
          await browserConn.send('Browser.close', {}, { timeoutMs: 2000 }).catch(() => {})
        }
      } catch { /* ignore */ }
      try { browserConn?.close() } catch { /* ignore */ }
      // 等进程退出，再兜底杀树
      const exited = await Promise.race([
        new Promise((resolve) => child.once('exit', () => resolve(true))),
        sleep(1200).then(() => false),
      ])
      if (!exited) killTree(child)
    }

    try {
      const port = await waitForDevToolsPort(profileDir, { timeoutMs, signal })
      const version = await fetchJson(`http://127.0.0.1:${port}/json/version`)
      browserWsUrl = String(version?.webSocketDebuggerUrl ?? '')
      if (!browserWsUrl) throw new Error('CDP /json/version 未返回 webSocketDebuggerUrl')
      browserConn = new CdpConnection(await openWs(browserWsUrl))

      const listPages = async () => {
        const list = await fetchJson(`http://127.0.0.1:${port}/json/list`)
        return Array.isArray(list) ? list : []
      }
      const findPage = async () => {
        for (let i = 0; i < 40; i++) {
          const pages = await listPages().catch(() => [])
          const page = pages.find((p) => p?.type === 'page' && p.webSocketDebuggerUrl)
          if (page) return page
          await sleep(150)
        }
        throw new Error('浏览器没有可用页面')
      }
      const connectPage = async () => {
        if (pageConn && !pageConn.closed) return pageConn
        const page = await findPage()
        pageConn = new CdpConnection(await openWs(page.webSocketDebuggerUrl))
        await pageConn.send('Network.enable').catch(() => {})
        await pageConn.send('Page.enable').catch(() => {})
        return pageConn
      }

      const controller = {
        port,
        profileDir,
        executable,
        async navigate(nextUrl) {
          const conn = await connectPage()
          await conn.send('Page.navigate', { url: nextUrl })
        },
        async openTab(tabUrl) {
          // Chrome 111+ 的 /json/new 需要 PUT；失败时退回 Target.createTarget
          try {
            const response = await fetch(`http://127.0.0.1:${port}/json/new?${encodeURIComponent(tabUrl)}`, { method: 'PUT', signal: AbortSignal.timeout(4000) })
            if (response.ok) return
          } catch { /* fallback */ }
          await browserConn.send('Target.createTarget', { url: tabUrl })
        },
        async cookiesFor(urls) {
          const list = await fetchJson(`http://127.0.0.1:${port}/json/list`).catch(() => [])
          const page = list.find((p) => p?.type === 'page' && p.webSocketDebuggerUrl)
          if (page) {
            const conn = await connectPage()
            const result = await conn.send('Network.getCookies', { urls }).catch(() => null)
            if (Array.isArray(result?.cookies)) return result.cookies
          }
          const all = await browserConn.send('Storage.getCookies', {}).catch(() => null)
          const cookies = Array.isArray(all?.cookies) ? all.cookies : []
          const hosts = urls.map((u) => { try { return new URL(u).hostname } catch { return '' } }).filter(Boolean)
          return cookies.filter((c) => hosts.some((h) => String(c.domain ?? '').replace(/^\./, '').endsWith(h)))
        },
        async setCookie(cookie) {
          const conn = await connectPage()
          const params = {
            name: String(cookie.name),
            value: String(cookie.value),
            url: cookie.url || 'https://loomy.xunfei.cn/',
            path: cookie.path || '/',
            secure: cookie.secure !== false,
            httpOnly: cookie.httpOnly !== false,
            ...(cookie.sameSite ? { sameSite: cookie.sameSite } : {}),
          }
          const result = await conn.send('Network.setCookie', params)
          return result?.success !== false
        },
        async currentUrl() {
          const conn = await connectPage()
          const result = await conn.send('Runtime.evaluate', { expression: 'location.href', returnByValue: true })
          return String(result?.result?.value ?? '')
        },
        async evaluate(expression) {
          const conn = await connectPage()
          const result = await conn.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })
          return result?.result?.value
        },
        async send(method, params = {}) {
          const conn = await connectPage()
          return conn.send(method, params)
        },
        close,
      }
      return controller
    } catch (error) {
      try { browserConn?.close() } catch { /* ignore */ }
      try { pageConn?.close() } catch { /* ignore */ }
      killTree(child)
      if (keepOpen) throw error
      throw new Error(`启动浏览器失败：${clipText(error?.message ?? error, 200)}`)
    }
  })
}

/** 打开用户默认浏览器（非 CDP）；返回是否成功发起。 */
export function openExternalUrl(url) {
  try {
    if (process.platform === 'win32') {
      const child = spawn('cmd', ['/c', 'start', '', url], { stdio: 'ignore', detached: true })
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
