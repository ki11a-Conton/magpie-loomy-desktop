// 浏览器登录：
//  1. 自动捕捉：以普通 Chrome/Edge 窗口（无 CDP/无 webdriver，避免 Loomy/极验判环境不安全）打开授权页，
//     登录完成后从 profile 的 Cookie DB 检测到 loomy_web_session，再用 CDP 读取 Cookie，换 model-session。
//  2. 粘贴登录令牌：授权的页面点「复制登录令牌」，粘贴 loomy-desktop://auth/callback?...。
import { launchLoginBrowser } from './browser.mjs'
import { COOKIE_NAME, WORKSPACE_BASE } from './constants.mjs'
import { pageShell, sendHtml, sendJson, startLocalServer } from './local-server.mjs'
import { clipText, sleep } from './util.mjs'
import { adoptSpoofIdentity, isSpoofEnabled } from './spoof.mjs'
import {
  buildAuthFromCookie,
  completeDesktopLogin,
  exchangeDesktopLogin,
  normalizeCookie,
  parseDesktopCallback,
  startDesktopLogin,
} from './workspace.mjs'

const LOGIN_TIMEOUT_MS = 10 * 60 * 1000
const POLL_MS = 1200

export function toAuthSuccess(auth) {
  // LOOMY_SPOOF=1：登录成功后把登录槽的伪造机器身份采纳为账号身份（已有账号身份则保持）。
  if (isSpoofEnabled() && auth?.userId) {
    try { adoptSpoofIdentity('login', auth.userId, { consumeSource: true }) } catch { /* 身份采纳失败不影响登录 */ }
  }
  return {
    type: 'success',
    access: auth.access || '',
    refresh: auth.refresh || auth.cookie || '',
    expires: Number.isFinite(auth.expires) && auth.expires > Date.now() ? auth.expires : Date.now() + 60_000,
    accountId: auth.accountId || auth.userId || 'Loomy',
    userId: auth.userId,
    ...(auth.phone ? { phone: auth.phone } : {}),
    ...(auth.nickname ? { nickname: auth.nickname } : {}),
    cardName: auth.phone || auth.nickname || 'Loomy',
    cookie: auth.cookie,
    workspaceBase: auth.workspaceBase || WORKSPACE_BASE,
    ...(auth.modelBaseUrl ? { modelBaseUrl: auth.modelBaseUrl } : {}),
    ...(auth.deviceId ? { deviceId: auth.deviceId } : {}),
    ...(auth.sessionError ? { sessionError: auth.sessionError } : {}),
    loggedInAt: auth.loggedInAt || Date.now(),
  }
}

function loginPage(state) {
  return pageShell({
    title: 'Loomy 浏览器登录',
    body: `
      <h1>Loomy 浏览器登录</h1>
      <p id="msg">${state.phase === 'done' ? '登录成功，可以关闭本页。' : '正在打开专用登录窗口…'}</p>
      <p class="muted">在自动弹出的 Chrome/Edge 普通窗口中完成 Loomy 登录（手机短信验证码或微信；短信前需完成滑块安全验证）。登录完成后本插件会自动读取 <code>loomy_web_session</code> 并继续，无需手动复制。</p>
      <p class="muted">如果窗口没有出现，请确认本机装有 Chrome 或 Edge；也可以改用「Loomy 登录令牌粘贴」方式。</p>`,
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

/**
 * 自动捕捉式浏览器登录（method: 'auto'）。
 * authorize 立即返回本地状态页 URL 与 callback；callback 在后台等浏览器里出现登录 Cookie。
 */
export async function startAutoLogin({
  workspaceBase = WORKSPACE_BASE,
  fetchImpl = fetch,
  log = () => {},
  launch = launchLoginBrowser,
  evidence = null,
} = {}) {
  const login = await startDesktopLogin({ workspaceBase, fetchImpl })
  const state = { phase: 'starting', message: '正在启动专用登录窗口…', error: '' }

  const server = await startLocalServer({
    async handler(req, res) {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      if (url.pathname === '/_status') {
        sendJson(res, 200, { phase: state.phase, message: state.message })
        return
      }
      if (url.pathname === '/' || url.pathname === '/index.html') {
        sendHtml(res, 200, loginPage(state))
        return
      }
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' })
      res.end('not found')
    },
  })

  let browserPromise = null
  const ensureBrowser = () => {
    if (!browserPromise) {
      state.phase = 'starting'
      state.message = '正在启动专用登录窗口…'
      browserPromise = launch({ url: login.authorizeUrl, timeoutMs: 30_000, cookieName: COOKIE_NAME }).then((browser) => {
        state.phase = 'waiting'
        state.message = '请在专用浏览器窗口中完成 Loomy 登录（登录后自动继续）'
        return browser
      }).catch((error) => {
        state.phase = 'error'
        state.error = clipText(error?.message ?? error, 300)
        state.message = `登录窗口启动失败：${state.error}`
        throw error
      })
    }
    return browserPromise
  }
  // 后台启动窗口（不阻塞 authorize 返回）；10 分钟未完成则自动关窗，避免遗留窗口
  ensureBrowser().then((browser) => {
    const guard = setTimeout(() => {
      browser?.close?.().catch(() => {})
    }, LOGIN_TIMEOUT_MS)
    guard.unref?.()
  }).catch(() => {})

  const finish = async (browser) => {
    try { await browser?.close().catch(() => {}) } catch { /* ignore */ }
    // 让状态页多显示 1.5 秒「登录成功」，再关本地服务
    const timer = setTimeout(() => { server.close().catch(() => {}) }, 1500)
    timer.unref?.()
  }

  return {
    url: server.url,
    instructions: '已开始浏览器登录：请在弹出的专用浏览器窗口内完成 Loomy 登录，完成后自动继续。若窗口未出现，请改用「Loomy 登录令牌粘贴」。',
    method: 'auto',
    async callback(_code, { signal } = {}) {
      const deadline = Date.now() + LOGIN_TIMEOUT_MS
      let browser = null
      let lastCookie = ''
      let lastError = ''
      let failures = 0
      let seedStarted = false
      try {
        browser = await ensureBrowser()
        while (Date.now() < deadline) {
          if (signal?.aborted) throw new DOMException('登录已取消', 'AbortError')
          let cookies = []
          try {
            cookies = await browser.cookiesFor([
              'https://loomy.xunfei.cn/',
              'https://loomy.xunfei.cn/api/workspace/auth/me',
            ])
            failures = 0
          } catch (error) {
            failures += 1
            if (failures >= 8) throw new Error(`登录窗口已关闭或浏览器不可用：${clipText(error?.message ?? error, 160)}`)
          }
          const found = cookies.find((c) => c?.name === COOKIE_NAME && c?.value)
          const cookie = found ? normalizeCookie(`${COOKIE_NAME}=${found.value}`) : ''
          if (cookie && cookie !== lastCookie) {
            lastCookie = cookie
            try {
              const auth = await buildAuthFromCookie({ cookie, workspaceBase, fetchImpl, signal })
              state.phase = 'done'
              state.message = `登录成功：${auth.phone || auth.userId}`
              log(`[loomy-desktop] 浏览器登录成功：${auth.phone || auth.userId}`)
              if (!seedStarted && evidence?.acceptLogin && login.deviceEvidenceRequestId) {
                seedStarted = true
                try {
                  const cached = evidence.headersFor?.(auth)?.['X-Loomy-Device-Token']
                  if (!cached) {
                    evidence.acceptLogin(auth, { requestId: login.deviceEvidenceRequestId, codeVerifier: login.verifier })
                    log('[loomy-desktop] 已用登录种子 deviceEvidence 启动后台证据轮询（acceptLogin）')
                  }
                } catch { /* 不阻塞登录 */ }
              }
              await sleep(600).catch(() => {})
              return toAuthSuccess(auth)
            } catch (error) {
              lastError = clipText(error?.message ?? error, 200)
              // Cookie 刚写入时可能还没同步完，稍后重试
            }
          }
          await sleep(POLL_MS, signal)
        }
        throw new Error(`等待浏览器登录超时（10 分钟）${lastError ? `：${lastError}` : ''}`)
      } catch (error) {
        state.phase = 'error'
        state.error = clipText(error?.message ?? error, 300)
        state.message = `登录失败：${state.error}`
        throw error
      } finally {
        await finish(browser)
      }
    },
  }
}

/**
 * 粘贴登录令牌式浏览器登录（method: 'code'）。
 * 若登录请求响应带 deviceEvidence.requestId，登录成功后把 (requestId, login verifier) 交给 EvidenceManager.acceptLogin
 * 直接轮询 result（桌面端语义：不重新 requests、不开浏览器）。
 */
export async function startPasteLogin({ workspaceBase = WORKSPACE_BASE, fetchImpl = fetch, log = () => {}, evidence = null } = {}) {
  const login = await startDesktopLogin({ workspaceBase, fetchImpl })
  return {
    url: login.authorizeUrl,
    instructions: [
      '在浏览器打开上面的 Loomy 登录页，完成手机短信/微信登录。',
      '登录成功后点页面上的「复制登录令牌」（或复制地址栏里的 loomy-desktop://auth/callback?... 链接），粘贴到下面的输入框。',
      `令牌 10 分钟内有效。若浏览器自动拉起了 Loomy 客户端并消耗了该令牌，请改用「Loomy 浏览器登录（自动捕捉登录态）」。`,
    ].join('\n'),
    method: 'code',
    async callback(codeText, { signal } = {}) {
      const parsed = parseDesktopCallback(codeText, {
        expectedState: login.state,
        expectedRequestId: login.requestId,
      })
      const { data, cookie, completionToken } = await exchangeDesktopLogin({
        workspaceBase,
        requestId: login.requestId,
        code: parsed.code,
        verifier: login.verifier,
        fetchImpl,
        signal,
      })
      // 桌面端登录握手最后一步：token 响应带 43 位 completionToken 时调用 /auth/desktop/complete（失败忽略）。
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
        } catch { /* 桌面端同样忽略 */ }
      }
      const cookieHeader = cookie || ''
      if (!cookieHeader) {
        throw new Error('Loomy 登录换取成功但没有拿到 loomy_web_session Cookie（可能仍被客户端占用），请改用自动捕捉登录')
      }
      const auth = await buildAuthFromCookie({
        cookie: cookieHeader,
        workspaceBase,
        fetchImpl,
        signal,
        fallback: {
          phone: typeof data?.phone === 'string' ? data.phone : undefined,
        },
      })
      log(`[loomy-desktop] 令牌登录成功：${auth.phone || auth.userId}`)
      if (evidence?.acceptLogin && login.deviceEvidenceRequestId) {
        try {
          evidence.acceptLogin(auth, { requestId: login.deviceEvidenceRequestId, codeVerifier: login.verifier })
          log('[loomy-desktop] 已用登录种子 deviceEvidence 启动后台证据轮询（acceptLogin）')
        } catch { /* 不阻塞登录 */ }
      }
      return toAuthSuccess(auth)
    },
  }
}
