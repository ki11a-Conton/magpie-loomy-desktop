import { createHash, createHmac, randomUUID } from 'node:crypto'
import { MODEL_BASE, WORKSPACE_BASE } from './constants.mjs'
import { toAuthSuccess } from './login.mjs'

const OK = '000000'
const AUTH_CODES = new Set(['020002', '100002'])
const SESSION_TTL = 14 * 86400 * 1000
const REQUEST_TIMEOUT = 20_000

const env = (name, fallback) => {
  const v = process.env[name]?.trim()
  return v ? v.replace(/\/+$/, '') : fallback
}
export const xfyunBase = () => env('LOOMY_XFYUN_BASE_URL', 'https://account.xfinfr.com')
const accessKeyId = () => env('LOOMY_XFYUN_ACCESS_KEY_ID', '2thryby66wxi53sk')
const accessKeySecret = () => env('LOOMY_XFYUN_ACCESS_KEY_SECRET', 'zsak6eadrbawz683wf5r3m2snrwj868r')
const appId = () => env('LOOMY_XFYUN_APP_ID', 'GM3LOOMY')

const codeOf = (payload) => String(payload?.code ?? '').trim()
const messageOf = (payload) => String(payload?.desc ?? payload?.message ?? '').trim()

export function normalizePhone(raw) {
  const trimmed = String(raw ?? '').replace(/[\s-]/g, '')
  let digits = trimmed.replace(/^\+86/, '')
  if (digits.length === 13 && digits.startsWith('86')) digits = digits.slice(2)
  return /^1[3-9]\d{9}$/.test(digits) ? digits : null
}

export function webSessionInput(raw) {
  const s = String(raw ?? '').trim()
  if (!s) return { cookie: '' }
  const named = /(?:^|;\s*)loomy_web_session=([^;]*)/.exec(s)
  const v = (named ? named[1] : s).trim()
  if (!v || /[\s;,"\\\x00-\x1f\x7f]/.test(v)) return { error: '这不像 loomy_web_session 的值：只填 Cookie 里它的值' }
  return { cookie: `loomy_web_session=${v}` }
}

const makeBase = () => ({
  appid: appId(),
  modelid: 'Web',
  version: '1.0.0',
  devid: 'web',
  ua: 'Loomy|Desktop|Electron|macOS',
  traceid: [...createHash('md5').update(randomUUID()).digest().slice(0, 16)].map((b) => b.toString(16).padStart(2, '0')).join(''),
})

function escapeSegment(segment) {
  return encodeURIComponent(segment).replace(/[!'()*]/g, (ch) => '%' + ch.charCodeAt(0).toString(16).toUpperCase())
}
function escapedPath(path) {
  let clean = path.startsWith('/') ? path : `/${path}`
  if (clean.length > 1 && clean.endsWith('/')) clean = clean.slice(0, -1)
  return clean.split('/').map(escapeSegment).join('/')
}
function contentMD5(bodyString) {
  if (!bodyString) return ''
  return createHash('md5').update(bodyString).digest('base64')
}
export function signHeaders(method, path, bodyString) {
  const md5 = contentMD5(bodyString)
  const date = new Date().toUTCString()
  const nonce = randomUUID()
  const stringToSign = [method.toUpperCase(), escapedPath(path), '', md5, 'application/json', date, nonce, '', ''].join('\n')
  const signature = createHmac('sha1', accessKeySecret()).update(stringToSign).digest('base64')
  const headers = {
    Authorization: `account ${accessKeyId()}:${signature}`,
    Date: date,
    Nonce: nonce,
    'Content-Type': 'application/json',
  }
  if (md5) headers['Content-MD5'] = md5
  return headers
}

async function signedPost(pathname, body, { fetchImpl = fetch, timeoutMs = REQUEST_TIMEOUT } = {}) {
  const bodyString = JSON.stringify(body)
  const res = await fetchImpl(xfyunBase() + pathname, {
    method: 'POST',
    headers: signHeaders('POST', pathname, bodyString),
    body: bodyString,
    signal: AbortSignal.timeout(timeoutMs),
  })
  const payload = await res.json().catch(() => null)
  if (!payload) throw new Error(`Loomy 账号接口返回了无法解析的内容（HTTP ${res.status}）`)
  if (!res.ok) throw new Error(`Loomy 账号接口返回 HTTP ${res.status}: ${messageOf(payload) || `code=${codeOf(payload)}`}`)
  return payload
}

export async function sendSmsCode(phone, { fetchImpl = fetch } = {}) {
  return signedPost('/login/phone/sendMsgCode', { base: makeBase(), param: { ccode: '86', phone, expire: 300 } }, { fetchImpl })
}

export async function loginBySmsCode(phone, mcode, msgid, { fetchImpl = fetch } = {}) {
  return signedPost('/login/phone/checkCode', {
    base: makeBase(),
    param: { ccode: '86', phone, mcode, msgid, expire: 1209600 },
  }, { fetchImpl })
}

export async function startSmsLogin({ inputs, fetchImpl = fetch, log = () => {} } = {}) {
  const phone = normalizePhone(inputs?.phone)
  if (!phone) return { type: 'failed', error: '请填写 11 位中国大陆手机号' }
  const web = webSessionInput(inputs?.webSession)
  if (web.error) return { type: 'failed', error: web.error }

  let sent
  try {
    sent = await sendSmsCode(phone, { fetchImpl })
  } catch (e) {
    return { type: 'failed', error: String(e?.message ?? e) }
  }
  if (codeOf(sent) !== OK) return { type: 'failed', error: `验证码发送失败：${messageOf(sent) || `code=${codeOf(sent)}`}` }
  const msgid = sent?.data?.msgid
  if (!msgid) return { type: 'failed', error: '验证码发送成功但上游没有返回 msgid' }
  log(`[loomy-desktop] 短信验证码已请求（尾号 ${phone.slice(-4)}）`)

  return {
    url: '',
    instructions: `验证码已发送到 ${phone.slice(0, 3)}****${phone.slice(-4)}，请输入收到的 6 位验证码。若一直收不到短信，请改用「Loomy 登录令牌粘贴」或「Loomy 网页 Cookie 粘贴」。`,
    method: 'code',
    callback: async (code) => {
      const mcode = String(code ?? '').trim()
      if (!/^\d{6}$/.test(mcode)) return { type: 'failed', error: '请输入 6 位数字验证码' }
      let answer
      try {
        answer = await loginBySmsCode(phone, mcode, msgid, { fetchImpl })
      } catch (e) {
        return { type: 'failed', error: String(e?.message ?? e) }
      }
      if (AUTH_CODES.has(codeOf(answer))) return { type: 'failed', error: '登录失败：登录态已失效，请重新获取验证码' }
      if (codeOf(answer) !== OK) return { type: 'failed', error: `登录失败：${messageOf(answer) || `code=${codeOf(answer)}`}` }
      const session = String(answer?.data?.session ?? '').trim()
      if (!session) return { type: 'failed', error: '登录成功但上游没有返回 session' }
      const userId = String(answer?.data?.userid ?? '')
      const masked = `${phone.slice(0, 3)}****${phone.slice(-4)}`
      const now = Date.now()
      const auth = {
        access: session,
        refresh: web.cookie || '',
        cookie: web.cookie || '',
        expires: now + SESSION_TTL,
        accountId: masked,
        userId,
        phone: masked,
        workspaceBase: WORKSPACE_BASE,
        modelBaseUrl: MODEL_BASE,
        loggedInAt: now,
        source: 'sms',
      }
      log(`[loomy-desktop] 短信登录成功：${masked}`)
      return toAuthSuccess(auth)
    },
  }
}
