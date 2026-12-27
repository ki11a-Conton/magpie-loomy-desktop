import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { WORKSPACE_BASE } from './constants.mjs'
import { toAuthSuccess } from './login.mjs'
import { escapeHtml, openInDefaultBrowser, pageShell, sendHtml, sendJson, startLocalServer } from './local-server.mjs'
import { clipText, randomToken } from './util.mjs'
import {
  buildAuthFromCookie,
  completeDesktopLogin,
  exchangeDesktopLogin,
  parseDesktopCallback,
  startDesktopLogin,
} from './workspace.mjs'

const LOGIN_TIMEOUT_MS = 10 * 60 * 1000
const PROTOCOL_KEY = 'HKCU\\Software\\Classes\\loomy-desktop\\shell\\open\\command'

export function readCallbackProtocolCommand() {
  const out = execFileSync('reg', ['query', PROTOCOL_KEY, '/ve'], { encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
  const line = String(out).split(/\r?\n/).find((l) => /REG_(?:SZ|EXPAND_SZ)\s/.test(l))
  const match = line ? /REG_(?:SZ|EXPAND_SZ)\s+(.+)$/.exec(line) : null
  const command = match ? match[1].trim() : ''
  if (!command) throw new Error('loomy-desktop:// 协议处理器未登记')
  return command
}

export function writeCallbackProtocolCommand(command) {
  execFileSync('reg', ['add', PROTOCOL_KEY, '/ve', '/d', String(command), '/f'], { windowsHide: true, stdio: 'ignore' })
}

export function installWindowsCallbackForwarder(forwardUrl) {
  if (process.platform !== 'win32') throw new Error('自动捕获网页登录回调目前只支持 Windows')
  const original = readCallbackProtocolCommand()
  const dir = path.join(os.tmpdir(), `loomy-web-login-${randomToken(8)}`)
  const file = path.join(dir, 'callback.cmd')
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(file, ['@echo off', `curl.exe -s -m 8 --data-binary "%~1" "${forwardUrl}" >nul 2>nul`, ''].join('\r\n'), 'utf8')
  try {
    writeCallbackProtocolCommand(`"${file}" "%1"`)
  } catch (error) {
    fs.rmSync(dir, { recursive: true, force: true })
    throw error
  }
  let restored = false
  return () => {
    if (restored) return
    restored = true
    try {
      writeCallbackProtocolCommand(original)
    } finally {
      try { fs.rmSync(dir, { recursive: true, force: true }) } catch { }
    }
  }
}

function readBody(req, limit = 16 * 1024) {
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
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.on('error', reject)
  })
}

function statusPage(authorizeUrl, state) {
  return pageShell({
    title: 'Loomy 网页登录',
    body: `
      <h1>Loomy 网页登录（自动捕捉 Cookie）</h1>
      <p id="msg">${state.phase === 'done' ? '登录成功，可以关闭本页。' : escapeHtml(state.message)}</p>
      <p class="muted">已在浏览器打开 Loomy 登录页：完成手机短信/微信登录与滑块后，插件会自动捕获 <code>loomy-desktop://auth/callback</code>，换取 <code>loomy_web_session</code> 并完成登录，无需复制粘贴。登录结束、超时或取消后自动恢复原协议处理程序。</p>
      <p class="muted">浏览器没有自动打开？<a href="${escapeHtml(authorizeUrl)}" target="_blank" rel="noopener">点这里打开 Loomy 登录页</a>。也可改用「Loomy 登录令牌粘贴（回调链接）」。</p>`,
    script: `
      (async () => {
        const el = document.getElementById('msg');
        let fails = 0;
        for (;;) {
          try {
            const r = await fetch('/_status', { cache: 'no-store' });
            const j = await r.json();
            if (j && j.message) el.textContent = j.message;
            fails = 0;
            if (j && j.phase === 'done') break;
          } catch { if (++fails > 5) break; }
          await new Promise((r) => setTimeout(r, 1000));
        }
      })();`,
  })
}

function resultPage(title, text) {
  return pageShell({ title, body: `<h1>${escapeHtml(title)}</h1><p>${escapeHtml(text)}</p>` })
}

function waitForCallback(promise, signal) {
  if (!signal) return promise
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(new DOMException('登录已取消', 'AbortError'))
      return
    }
    const onAbort = () => reject(new DOMException('登录已取消', 'AbortError'))
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then((value) => {
      signal.removeEventListener('abort', onAbort)
      resolve(value)
    }, (error) => {
      signal.removeEventListener('abort', onAbort)
      reject(error)
    })
  })
}

export async function startWebLogin({
  workspaceBase = WORKSPACE_BASE,
  fetchImpl = fetch,
  log = () => {},
  evidence = null,
  openBrowser = openInDefaultBrowser,
  installForwarder = installWindowsCallbackForwarder,
  timeoutMs = LOGIN_TIMEOUT_MS,
} = {}) {
  const login = await startDesktopLogin({ workspaceBase, fetchImpl })
  const state = { phase: 'starting', message: '正在准备 Loomy 网页登录…' }
  let settled = false
  let resolveCallback
  let rejectCallback
  const received = new Promise((resolve, reject) => {
    resolveCallback = resolve
    rejectCallback = reject
  })
  received.catch(() => { })
  let restore = null
  let cleaned = false
  let expiry = null

  const deliver = (url) => {
    if (settled) return
    settled = true
    resolveCallback(url)
  }
  const fail = (error) => {
    if (settled) return
    settled = true
    rejectCallback(error)
  }

  const server = await startLocalServer({
    async handler(req, res) {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      if (req.method === 'GET' && url.pathname === '/_status') {
        sendJson(res, 200, state)
        return
      }
      if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
        sendHtml(res, 200, statusPage(login.authorizeUrl, state))
        return
      }
      if (req.method === 'POST' && url.pathname === '/callback') {
        let text = ''
        try { text = (await readBody(req)).trim() } catch { text = '' }
        if (text) deliver(text)
        sendHtml(res, 200, resultPage('登录回调已收到', '请回到 magpie 查看登录结果；完成后本页可以关闭。'))
        return
      }
      sendJson(res, 404, { error: 'not found' })
    },
  })

  const onExit = () => {
    try { restore?.() } catch { }
  }
  const cleanup = async () => {
    if (cleaned) return
    cleaned = true
    if (expiry) clearTimeout(expiry)
    try { process.removeListener('exit', onExit) } catch { }
    try { restore?.() } catch (error) { log(`[loomy-desktop] 恢复 loomy-desktop:// 协议处理器失败：${error?.message ?? error}`) }
    restore = null
    await server.close().catch(() => { })
  }
  process.once('exit', onExit)

  try {
    restore = await installForwarder(`${server.base}/callback`)
    expiry = setTimeout(() => {
      state.phase = 'error'
      state.message = `等待网页登录回调超时（${Math.round(timeoutMs / 1000)} 秒）`
      fail(new Error(state.message))
      cleanup().catch(() => { })
    }, timeoutMs)
    expiry.unref?.()
    state.phase = 'waiting'
    state.message = '请在弹出的浏览器里完成 Loomy 网页登录（登录成功后自动继续）'
    const opened = openBrowser(login.authorizeUrl)
    if (!opened) state.message = `未能自动打开浏览器，请手动打开该链接完成登录：${login.authorizeUrl}`
  } catch (error) {
    await cleanup()
    throw new Error(`无法接管 loomy-desktop:// 登录回调：${clipText(error?.message ?? error, 200)}。请改用「Loomy 登录令牌粘贴（回调链接）」`)
  }

  return {
    url: server.url,
    instructions: '已打开浏览器：请在浏览器里完成 Loomy 网页登录（手机短信/微信 + 滑块），登录成功后插件自动捕获回调并完成登录。若浏览器没弹出，请手动打开状态页上的登录链接；也可改用「Loomy 登录令牌粘贴（回调链接）」。',
    method: 'auto',
    async callback(_code, { signal } = {}) {
      try {
        const callbackUrl = await waitForCallback(received, signal)
        const parsed = parseDesktopCallback(callbackUrl, { expectedState: login.state, expectedRequestId: login.requestId })
        const { data, cookie, completionToken } = await exchangeDesktopLogin({
          workspaceBase,
          requestId: login.requestId,
          code: parsed.code,
          verifier: login.verifier,
          fetchImpl,
          signal,
        })
        if (completionToken) {
          try {
            const confirmed = await completeDesktopLogin({
              workspaceBase,
              requestId: login.requestId,
              codeVerifier: login.verifier,
              completionToken,
              fetchImpl,
              signal,
            })
            log(`[loomy-desktop] 登录完成确认：${confirmed?.ok ? 'ok' : `skipped/failed (${confirmed?.error || confirmed?.reason || 'unknown'})`}`)
          } catch { }
        }
        if (!cookie) {
          throw new Error('Loomy 登录换取成功但没有拿到 loomy_web_session Cookie（可能仍被客户端占用），请改用「Loomy 登录令牌粘贴（回调链接）」')
        }
        const auth = await buildAuthFromCookie({
          cookie,
          workspaceBase,
          fetchImpl,
          signal,
          fallback: { phone: typeof data?.phone === 'string' ? data.phone : undefined },
        })
        log(`[loomy-desktop] 网页登录成功：${auth.phone || auth.userId}`)
        if (evidence?.acceptLogin && login.deviceEvidenceRequestId) {
          try {
            evidence.acceptLogin(auth, { requestId: login.deviceEvidenceRequestId, codeVerifier: login.verifier })
            log('[loomy-desktop] 已用登录种子 deviceEvidence 启动后台证据轮询（acceptLogin）')
          } catch { }
        }
        state.phase = 'done'
        state.message = `登录成功：${auth.phone || auth.userId}`
        return toAuthSuccess(auth)
      } catch (error) {
        state.phase = 'error'
        state.message = `登录失败：${clipText(error?.message ?? error, 300)}`
        throw error
      } finally {
        await cleanup()
      }
    },
    async cancel() {
      fail(new DOMException('登录已取消', 'AbortError'))
      await cleanup()
    },
  }
}
