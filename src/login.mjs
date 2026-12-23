// 登录辅助：粘贴登录令牌（免滑块短信登录在 account-login.mjs；Cookie 登录在 index.mjs）。
// 粘贴登录令牌：授权的页面点「复制登录令牌」，粘贴 loomy-desktop://auth/callback?...。
import { WORKSPACE_BASE } from './constants.mjs'
import { adoptSpoofIdentity, isSpoofEnabled } from './spoof.mjs'
import {
  buildAuthFromCookie,
  completeDesktopLogin,
  exchangeDesktopLogin,
  parseDesktopCallback,
  startDesktopLogin,
} from './workspace.mjs'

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

/**
 * 粘贴登录令牌登录（method: 'code'）。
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
      `令牌 10 分钟内有效。若浏览器自动拉起了 Loomy 客户端并消耗了该令牌，请改用「Loomy 短信验证码登录（免滑块，推荐）」。`,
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
        throw new Error('Loomy 登录换取成功但没有拿到 loomy_web_session Cookie（可能仍被客户端占用），请改用「Loomy 短信验证码登录（免滑块，推荐）」或 Cookie 粘贴')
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
