import {
  CLIENT_HEADER,
  MODEL_BASE,
  PROVIDER_ID,
  PROVIDER_NAME,
  WEBSITE,
  WORKSPACE_BASE,
} from './src/constants.mjs'
import { EvidenceManager } from './src/evidence.mjs'
import { createGeetestSolver } from './src/geetest-solver.mjs'
import { startPasteLogin, toAuthSuccess } from './src/login.mjs'
import { startSmsLogin, normalizePhone } from './src/account-login.mjs'
import { startWebLogin } from './src/web-login.mjs'
import { fallbackModels, fetchModelCatalog, withFreeModel } from './src/models.mjs'
import { createPointsService, CHECKIN_ACTION, _internal as pointsInternal } from './src/points.mjs'
import { createModelFetch } from './src/proxy.mjs'
import { createNodeSidecarFetch, findNodeRuntime } from './src/sidecar-client.mjs'
import { SessionManager, authCookie } from './src/session.mjs'
import { WorkspaceClient, buildAuthFromCookie, normalizeCookie } from './src/workspace.mjs'
import { createQuotaFarm, createQuotaFarmState } from './src/quotafarm.mjs'
import { isSpoofEnabled, rotateSpoofIdentity } from './src/spoof.mjs'
import { exportAccountsAction, withExportAction } from './src/export-accounts.mjs'

const FARM_ACTION = Object.freeze({
  id: 'loomy-farm',
  label: '一键收菜（首登/签到/任务）',
  labels: { zh: '一键收菜（首登/签到/任务）', 'zh-TW': '一鍵收菜（首登/簽到/任務）', en: 'Harvest rewards' },
})
const SPOOF_ROTATE_ACTION = Object.freeze({
  id: 'loomy-spoof-rotate',
  label: '轮换设备身份',
  labels: { zh: '轮换设备身份', 'zh-TW': '輪換裝置身份', en: 'Rotate device identity' },
})

function makeLogger(client) {
  return (message) => {
    const text = String(message ?? '')
    if (String(process.env.LOOMY_DESKTOP_DEBUG ?? '1') === '0') return
    try {
      if (typeof client?.app?.log === 'function') {
        client.app.log({ body: { service: PROVIDER_ID, level: 'info', message: text } })
        return
      }
    } catch { }
    try { console.error(text) } catch { }
  }
}

function LoomyDesktopAuthPlugin(input = {}) {
  const client = input?.client ?? null
  const magpie = input?.magpie ?? null
  const log = makeLogger(client)
  const sessions = new SessionManager({ client, log, providerId: PROVIDER_ID })
  const evidence = new EvidenceManager({ log })
  const clientFor = (auth) => new WorkspaceClient({
    baseUrl: auth?.workspaceBase || WORKSPACE_BASE,
    cookie: authCookie(auth),
    access: auth?.access || '',
    spoofKey: auth?.userId || auth?.accountId || '',
  })
  let modelSidecar = null
  let modelSidecarChecked = false
  const ensureModelTransport = () => {
    if (modelSidecarChecked) return modelSidecar
    modelSidecarChecked = true
    try {
      const policy = String(process.env.LOOMY_DESKTOP_MODEL_TRANSPORT ?? 'auto').trim().toLowerCase()
      if (['bun', 'off', 'none', 'false', '0'].includes(policy)) return null
      const nodeInfo = findNodeRuntime({ env: process.env })
      const useSidecar = policy === 'auto' ? nodeInfo?.exactDesktopRange === true : Boolean(nodeInfo?.path)
      if (!useSidecar) return null
      modelSidecar = createNodeSidecarFetch({ env: process.env, log, nodeInfo })
      log(`[loomy-desktop] 模型请求优先走 Node sidecar（${nodeInfo.node} / OpenSSL ${nodeInfo.openssl} / undici ${nodeInfo.undici}）`)
      try { process.once('exit', () => { try { modelSidecar?.close() } catch { } }) } catch { }
    } catch {
      modelSidecar = null
    }
    return modelSidecar
  }
  const actionsSupported = Boolean(magpie?.cardActions)
  const geetestSolver = createGeetestSolver({ log })
  const points = createPointsService({
    clientFor,
    evidence,
    log,
    actionsSupported,
    solver: geetestSolver,
  })
  const quotaFarm = createQuotaFarm({
    fetchImpl: fetch,
    log,
    state: createQuotaFarmState(),
    headersForGrant: (auth, opts) => evidence.headersForGrant(auth, opts),
    evidenceHeaders: (auth) => evidence.headersFor(auth),
    solveVerification: (challenge, opts) => geetestSolver.solve(challenge.captchaId, opts),
  })

  const auth = {
    provider: PROVIDER_ID,
    maxConcurrency: 64,
    refreshLead: 5 * 60 * 1000,
    methods: [
      {
        type: 'oauth',
        label: 'Loomy 短信验证码登录（免滑块，推荐）',
        prompts: [
          {
            type: 'text',
            key: 'phone',
            message: '手机号（中国大陆 11 位）',
            validate: (v) => (normalizePhone(v) ? undefined : '请填写 11 位中国大陆手机号'),
          },
        ],
        authorize: async (inputs) => startSmsLogin({ inputs, fetchImpl: fetch, log }),
      },
      {
        type: 'oauth',
        label: 'Loomy 网页登录（自动捕捉 Cookie）',
        authorize: async () => startWebLogin({ workspaceBase: WORKSPACE_BASE, log, evidence }),
      },
      {
        type: 'oauth',
        label: 'Loomy 登录令牌粘贴（回调链接）',
        authorize: async () => startPasteLogin({ workspaceBase: WORKSPACE_BASE, log, evidence }),
      },
      {
        type: 'oauth',
        label: 'Loomy 网页 Cookie 粘贴（loomy_web_session）',
        prompts: [
          {
            type: 'password',
            key: 'cookie',
            message: '粘贴 loomy.xunfei.cn 的 loomy_web_session 值（或整段 Cookie 头）',
            required: true,
          },
        ],
        authorize: async (inputs) => {
          const cookie = normalizeCookie(inputs?.cookie ?? '')
          if (!cookie) throw new Error('请填写 loomy_web_session（在已登录 loomy.xunfei.cn 的浏览器开发者工具 Cookie 里复制）')
          return {
            url: '',
            instructions: '已收到 Cookie，确认后校验登录态并换取模型会话…',
            method: 'auto',
            callback: async () => {
              const auth = await buildAuthFromCookie({ cookie, workspaceBase: WORKSPACE_BASE })
              log(`[loomy-desktop] Cookie 登录成功：${auth.phone || auth.userId}`)
              return toAuthSuccess(auth)
            },
          }
        },
      },
    ],

    async loader(getAuth) {
      const cached = await Promise.resolve().then(() => getAuth()).catch(() => null)
      const sidecar = ensureModelTransport()
      const proxyFetch = createModelFetch({
        getAuth,
        sessions,
        evidence,
        log,
        ...(sidecar ? { gatewayFetch: sidecar.fetch } : {}),
      })
      return {
        baseURL: String(cached?.modelBaseUrl || MODEL_BASE).replace(/\/+$/, ''),
        apiKey: typeof cached?.access === 'string' ? cached.access : 'loomy',
        headers: {},
        fetch: proxyFetch,
      }
    },

    async usage(getAuth, _provider, options = {}) {
      const account = await Promise.resolve().then(() => getAuth()).catch(() => null)
      const result = await points.usage(account, { signal: options?.signal })
      if (actionsSupported) {
        const actions = withExportAction({}).actions
        actions.push(CHECKIN_ACTION, FARM_ACTION)
        if (isSpoofEnabled()) actions.push(SPOOF_ROTATE_ACTION)
        return { ...result, actions }
      }
      return result
    },

    async refresh(account) {
      if (!authCookie(account) && account?.access && Number(account.expires) > Date.now()) return
      let renewed
      try {
        renewed = await sessions.renewModelSession(account)
      } catch (error) {
        if (account?.access && Number(account.expires) > Date.now() && error?.signIn === 'expired') {
          throw Object.assign(new Error('网页会话无法续期，现有模型会话仍有效，请更新网页 Cookie'), { signIn: 'kept' })
        }
        throw error
      }
      return {
        access: renewed.access,
        refresh: renewed.refresh,
        expires: renewed.expires,
        cookie: renewed.cookie,
        workspaceBase: renewed.workspaceBase,
        ...(renewed.modelBaseUrl ? { modelBaseUrl: renewed.modelBaseUrl } : {}),
        ...(renewed.deviceId ? { deviceId: renewed.deviceId } : {}),
      }
    },

    async checkin(getAuth, _provider, options = {}) {
      const base = await points.autoCheckin(getAuth, _provider, options)
      if (String(process.env.LOOMY_DESKTOP_AUTO_FARM ?? '0') === '1') {
        try {
          const authNow = await Promise.resolve().then(() => getAuth()).catch(() => null)
          if (authNow) {
            const report = await quotaFarm.runDaily({ auth: authNow, includeCheckIn: false, reason: 'auto-checkin', signal: options?.signal })
            if (Number(report?.claimedPoints) > 0) {
              const tail = `；额外收菜 +${report.claimedPoints} 积分`
              base.message = `${base.message || '签到完成'}${tail}`
              if (typeof base.credit === 'number') base.credit += Number(report.claimedPoints) || 0
            }
          }
        } catch { }
      }
      return base
    },

    async action(getAuth, _provider, params = {}) {
      const id = params?.id
      if (id === 'export-accounts') return exportAccountsAction({ id, providers: [PROVIDER_ID] })
      const authNow = await Promise.resolve().then(() => getAuth()).catch(() => null)
      if (id === SPOOF_ROTATE_ACTION.id) {
        if (!isSpoofEnabled()) return { message: '设备身份伪造未开启：设置 LOOMY_SPOOF=1 并重启 magpie 后可用' }
        if (!authNow || (!authNow.userId && !authNow.accountId)) return { message: '请先登录 Loomy Agent 再轮换设备身份' }
        try {
          const rotated = rotateSpoofIdentity(authNow.userId || authNow.accountId)
          try { evidence.invalidate({ refresh: true }) } catch { }
          log(`[loomy-desktop] 设备身份已轮换：generation=${rotated.generation} deviceId=${rotated.deviceId}`)
          return { message: `设备身份已轮换：deviceId=${rotated.deviceId}（generation ${rotated.generation}，旧设备证据已清空）` }
        } catch (error) {
          return { message: `轮换设备身份失败：${String(error?.message ?? error)}` }
        }
      }
      if (id === FARM_ACTION.id) {
        if (!authNow || (!authNow.access && !authNow.cookie && !authNow.refresh)) return { message: '请先登录 Loomy Agent' }
        try {
          const report = await quotaFarm.runDaily({ auth: authNow, force: true, reason: 'action', signal: params?.signal })
          if (report?.authExpired) return { message: 'Loomy 登录态已失效，请重新登录', signIn: 'expired' }
          const bits = []
          if (report?.date) bits.push(report.date)
          if (Number(report?.claimedPoints) > 0) bits.push(`+${report.claimedPoints} 积分`)
          if (report?.errors?.length) bits.push(`失败 ${report.errors.length} 项：${report.errors[0]?.message || report.errors[0]?.kind || '未知'}`)
          if (report?.pending?.length) bits.push(`待安全验证 ${report.pending.length} 项`)
          return {
            message: `配额农场：${bits.join('，') || '没有可领取项'}`,
            ...(Number(report?.claimedPoints) > 0 ? { credit: Number(report.claimedPoints) } : {}),
          }
        } catch (error) {
          return { message: `配额农场失败：${String(error?.message ?? error)}` }
        }
      }
      return points.action(getAuth, _provider, params)
    },
  }

  return {
    async config(cfg) {
      cfg.provider ??= {}
      const existing = cfg.provider[PROVIDER_ID] ?? {}
      const hasModels = existing.models && typeof existing.models === 'object' && Object.keys(existing.models).length > 0
      cfg.provider[PROVIDER_ID] = {
        ...existing,
        name: existing.name ?? PROVIDER_NAME,
        npm: existing.npm ?? '@ai-sdk/openai-compatible',
        api: existing.api ?? MODEL_BASE,
        website: existing.website || WEBSITE,
        models: hasModels ? existing.models : fallbackModels(),
      }
    },

    auth,

    provider: {
      id: PROVIDER_ID,
      async models(provider, { auth: account, local = false } = {}) {
        if (local || !account || (!account.access && !account.cookie && !account.refresh)) return provider.models
        let current = account
        try {
          current = await sessions.ensureModelSession(account, {})
        } catch (error) {
          if (error?.signIn === 'expired') throw Object.assign(new Error(error.message), { signIn: 'expired' })
        }
        const catalog = await fetchModelCatalog({ auth: current, log })
        if (catalog.source === 'fallback') {
          return provider.models
        }
        return withFreeModel(catalog.models)
      },
    },

    'chat.headers': async (chatInput, output) => {
      const sessionId = String(chatInput?.sessionID ?? '').trim()
      if (!sessionId) return
      output.headers ??= {}
      output.headers['x-magpie-loomy-session'] = sessionId
    },
  }
}

export const _internal = {
  PROVIDER_ID,
  PROVIDER_NAME,
  CLIENT_HEADER,
  MODEL_BASE,
  WORKSPACE_BASE,
  CHECKIN_ACTION,
  FARM_ACTION,
  SPOOF_ROTATE_ACTION,
  points: pointsInternal,
  defaultPlugin: LoomyDesktopAuthPlugin,
}

export default LoomyDesktopAuthPlugin
