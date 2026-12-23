// 最小 Chromium CDP 控制器：启动本机 Chrome/Edge、读/写 Cookie、打开标签页、关闭浏览器。
// 用途：浏览器登录自动捕捉 loomy_web_session、设备证据页面采集、Geetest 验证页兜底。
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

export function loginBrowserLaunchArgs({ profileDir, url }) {
  // 登录/极验用「干净」Chrome：不带 --remote-debugging-port 等自动化参数。
  // 保留普通浏览器外观（不禁扩展/不同步），避免 Loomy/极验风控把登录窗口判成自动化环境。
  return [
    `--user-data-dir=${profileDir}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--window-size=1180,860',
    ...(url ? ['--new-window', url] : []),
  ]
}

export function cookieDbCandidates(profileDir) {
  return [
    path.join(profileDir, 'Default', 'Network', 'Cookies'),
    path.join(profileDir, 'Default', 'Cookies'),
  ]
}

/**
 * 登录窗口 profile 的 Cookies 数据库里是否出现指定 Cookie（只查行，不读值、不打印）。
 * 优先用 node:sqlite 查真实行（Bun 1.5 / Node 24 均可用）；不可用时退回字节扫描。
 */
export async function cookieDbHasName(profileDir, name, { host = '' } = {}) {
  const wanted = String(name ?? '')
  if (!profileDir || !wanted) return false
  const dbs = cookieDbCandidates(profileDir).filter((file) => {
    try { return fs.statSync(file).isFile() } catch { return false }
  })
  try {
    const { DatabaseSync } = await import('node:sqlite')
    for (const file of dbs) {
      let db
      try {
        db = new DatabaseSync(file, { readOnly: true })
        const rows = host
          ? db.prepare("SELECT cast(expires_utc as text) AS exp FROM cookies WHERE name = ? AND (host_key = ? OR host_key = ?)").all(wanted, host, `.${host}`)
          : db.prepare("SELECT cast(expires_utc as text) AS exp FROM cookies WHERE name = ?").all(wanted)
        // Chrome Cookie 的 expires_utc：1601-01-01 起的微秒数；0 表示会话 Cookie（有效）。排除已过期行，避免误判。
        const nowMicros = (BigInt(Date.now()) + 11644473600000n) * 1000n
        for (const row of rows) {
          let exp = 0n
          try { exp = BigInt(String(row?.exp ?? '0')) } catch { exp = 0n }
          if (exp > 0n && exp <= nowMicros) continue
          return true
        }
      } catch { /* busy or no cookies table yet → try next / next poll */ } finally {
        try { db?.close() } catch { /* ignore */ }
      }
    }
    return false
  } catch { /* node:sqlite not available → byte scan */ }
  const needle = Buffer.from(wanted, 'utf8')
  for (const base of cookieDbCandidates(profileDir)) {
    for (const suffix of ['', '-wal', '-journal']) {
      try {
        const file = base + suffix
        const st = fs.statSync(file)
        if (!st.isFile() || st.size <= 0 || st.size > 64 * 1024 * 1024) continue
        if (fs.readFileSync(file).includes(needle)) return true
      } catch { /* next */ }
    }
  }
  return false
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

/**
 * 登录专用浏览器（两阶段）：
 *  1) 先以「干净」Chrome/Edge 打开授权页（无 --remote-debugging-port，navigator.webdriver=false），
 *     用户在普通窗口里完成手机号、滑块安全验证与短信验证码；避免 Loomy/极验把 CDP 窗口判成不安全环境。
 *  2) 轮询 profile 的 Cookies DB，出现 loomy_web_session 后关闭干净窗口，再用同一 profile 以 CDP 启动
 *     （只用于读取已登录的 Cookie，不再经过登录/验证码页）。
 * 返回对象与 launchBrowser 控制器兼容：cookiesFor(urls) / close()。
 */
export async function launchLoginBrowser({
  url = 'about:blank',
  timeoutMs = 30_000,
  env = process.env,
  cookieName = 'loomy_web_session',
  cookieHost = 'loomy.xunfei.cn',
  profileDir: givenProfileDir = '',
} = {}) {
  const executable = findChromiumExecutable({ env })
  if (!executable) throw new Error('没有找到 Chrome / Edge（可用环境变量 LOOMY_DESKTOP_BROWSER 指定可执行文件）')
  const profileDir = givenProfileDir || browserProfileDir()
  try { fs.mkdirSync(profileDir, { recursive: true }) } catch { /* Chrome 会自行创建 */ }
  const child = spawn(executable, loginBrowserLaunchArgs({ profileDir, url }), {
    stdio: 'ignore',
    windowsHide: false,
    detached: false,
  })
  child.on('error', () => {})
  const exited = new Promise((resolve) => child.once('exit', () => resolve(true)))
  let cleanClosed = false
  let cdp = null
  let closePromise = null
  const closeClean = async () => {
    if (cleanClosed) return
    cleanClosed = true
    try {
      if (child.exitCode === null && !child.killed) killTree(child)
    } catch { /* already gone */ }
    await Promise.race([exited, sleep(1200)])
  }
  return {
    profileDir,
    executable,
    async cookiesFor(urls) {
      if (cdp) return cdp.cookiesFor(urls)
      const found = await cookieDbHasName(profileDir, cookieName, { host: cookieHost })
      if (!found) {
        if (cleanClosed || child.exitCode !== null) throw new Error('登录窗口已关闭（未检测到登录 Cookie）')
        return []
      }
      // 登录成功：关闭普通窗口，改用 CDP 读 Cookie（第二阶段不再经过登录/验证码页面）
      await closeClean()
      cdp = await launchBrowser({ url: 'about:blank', timeoutMs, env, profileDir })
      return cdp.cookiesFor(urls)
    },
    async close() {
      if (closePromise) return closePromise
      closePromise = (async () => {
        await closeClean()
        if (cdp) await cdp.close().catch(() => {})
      })()
      return closePromise
    },
  }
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
