// 上游错误语义：workspace 信封 {success,data,code,error}；模型通道 code/desc 信封 + 纯 OpenAI JSON。
import { AUTH_ERROR_CODE, OK_CODE, REWARD_VERIFICATION_REQUIRED } from './constants.mjs'
import { clipText, isPlainObject } from './util.mjs'

export class LoomyApiError extends Error {
  constructor(message, { status = 0, code = '', payload, rewardVerification, domain = 'workspace' } = {}) {
    super(message)
    this.name = 'LoomyApiError'
    this.status = status
    this.code = code
    this.payload = payload
    this.rewardVerification = rewardVerification
    this.domain = domain
  }
}

export function isAuthCode(code) {
  return code === AUTH_ERROR_CODE || code === 'UNAUTHENTICATED' || code === 'CORE_CREDENTIAL_LOGIN_REQUIRED'
}

export function rewardChallengeFrom(payload) {
  const source = isPlainObject(payload?.data) ? payload.data : payload
  if (!isPlainObject(source)) return undefined
  const verificationId = typeof source.verificationId === 'string' ? source.verificationId : ''
  const captchaId = typeof source.captchaId === 'string' ? source.captchaId : ''
  if (!verificationId && !captchaId) return undefined
  return {
    verificationId,
    captchaId,
    ...(Number.isFinite(Number(source.expiresAt)) ? { expiresAt: Number(source.expiresAt) } : {}),
  }
}

/** workspace 信封：{success:true,data} / {success:false,code,error}。 */
export function parseWorkspaceEnvelope(payload, status) {
  if (!isPlainObject(payload)) {
    throw new LoomyApiError(`Loomy 工作区返回了非对象响应（HTTP ${status}）`, { status, payload, domain: 'workspace' })
  }
  if (payload.success === true && 'data' in payload) {
    return { ok: true, data: payload.data, payload }
  }
  if (payload.success === false || typeof payload.code === 'string') {
    const code = typeof payload.code === 'string' ? payload.code : ''
    const message = typeof payload.error === 'string' && payload.error
      ? payload.error
      : (typeof payload.message === 'string' && payload.message) || `Loomy 工作区错误（${code || `HTTP ${status}`}）`
    throw new LoomyApiError(message, {
      status,
      code,
      payload,
      domain: 'workspace',
      rewardVerification: code === REWARD_VERIFICATION_REQUIRED ? rewardChallengeFrom(payload) : undefined,
    })
  }
  throw new LoomyApiError(`Loomy 工作区响应格式无效（HTTP ${status}）`, { status, payload, domain: 'workspace' })
}

/** 模型通道的旧信封：{code:'000000',data} / {code:'100002',desc}。 */
export function parseLegacyEnvelope(payload) {
  if (!isPlainObject(payload)) return { ok: true, code: '', message: '', data: payload }
  const code = typeof payload.code === 'string' ? payload.code : ''
  if (code === '' || code === OK_CODE) return { ok: true, code, message: '', data: payload.data }
  const message = (typeof payload.desc === 'string' && payload.desc)
    || (typeof payload.message === 'string' && payload.message)
    || (typeof payload.error?.message === 'string' && payload.error.message)
    || `业务错误（${code}）`
  return { ok: false, code, message, data: payload.data }
}

/** 401（登录失效）：带 x-magpie-sign-in: expired，让 magpie 标记该账号并停止重试。 */
export function signInExpiredResponse(message = 'Loomy 登录态已失效，请重新登录') {
  const response = Response.json(
    { error: { type: 'provider_error', code: 'loomy_auth_expired', message } },
    { status: 401 },
  )
  response.headers.set('x-magpie-sign-in', 'expired')
  return response
}

/** 网关卡/防火墙拦截：不是登录失效，保住账号槽（x-magpie-sign-in: kept）。 */
export function authBlockedResponse(status, detail) {
  const response = Response.json(
    {
      error: {
        type: 'provider_error',
        code: 'loomy_gateway_blocked',
        message: `Loomy 网关返回 HTTP ${status}，不是登录失效（登录失效是 HTTP 200 + 业务码 100002 或 401）：${clipText(detail, 300) || '无说明'}`,
      },
    },
    { status: 502 },
  )
  response.headers.set('x-magpie-sign-in', 'kept')
  return response
}

export function providerErrorResponse(status, message, { type = 'provider_error', code } = {}) {
  return Response.json(
    { error: { type, ...(code ? { code } : {}), message: String(message || 'Loomy 请求失败') } },
    { status },
  )
}

/** 上游网关级故障：同渠道共用网关，换号无用；用 400 一次即止，正文保留真实 HTTP 状态。 */
export function upstreamFaultResponse(status, message) {
  return Response.json(
    {
      error: {
        type: 'upstream_error',
        code: 'upstream_unavailable',
        message: `Loomy 上游网关故障（HTTP ${status}）：${clipText(message, 240) || '网关无正文'}。这是网关级故障，同渠道所有账号共用同一网关，换号无用。`,
      },
    },
    { status: 400 },
  )
}

export function clipErrorDetail(error) {
  if (error instanceof Error) return clipText(error.message, 300)
  return clipText(String(error ?? ''), 300)
}
