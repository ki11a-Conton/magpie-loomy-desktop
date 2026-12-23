import { test, expect, describe } from 'bun:test'
import { createHash, createHmac } from 'node:crypto'
import { startSmsLogin, normalizePhone, webSessionInput } from './src/account-login.mjs'

const AK = '2thryby66wxi53sk'
const SK = 'zsak6eadrbawz683wf5r3m2snrwj868r'

function jsonReply(code, desc, data = undefined) {
  return new Response(JSON.stringify({ code, desc, ...(data ? { data } : {}) }), { status: 200, headers: { 'content-type': 'application/json' } })
}

// 独立验证 HMAC-SHA1 九段签名 + Content-MD5（防止测试只自证同义反复）
function verifySignedRequest(url, init) {
  const headers = new Headers(init.headers)
  const auth = headers.get('authorization') || ''
  const date = headers.get('date') || ''
  const nonce = headers.get('nonce') || ''
  const body = init.body || ''
  const pathname = new URL(url).pathname
  const clean = pathname.length > 1 && pathname.endsWith('/') ? pathname.slice(0, -1) : pathname
  const escaped = clean.split('/').map((seg) => encodeURIComponent(seg).replace(/[!'()*]/g, (ch) => '%' + ch.charCodeAt(0).toString(16).toUpperCase())).join('/')
  const md5 = body ? createHash('md5').update(body).digest('base64') : ''
  const stringToSign = ['POST', escaped, '', md5, 'application/json', date, nonce, '', ''].join('\n')
  const signature = createHmac('sha1', SK).update(stringToSign).digest('base64')
  if (auth !== `account ${AK}:${signature}`) throw new Error('bad signature')
  if (md5 && headers.get('content-md5') !== md5) throw new Error('bad content-md5')
  if (headers.get('content-type') !== 'application/json') throw new Error('bad content-type')
  return JSON.parse(body)
}

function makeFakeFetch({ sendCode = '000000', checkCode = '000000' } = {}) {
  const calls = []
  const impl = async (url, init) => {
    const body = verifySignedRequest(url, init)
    calls.push({ url, body })
    if (url.endsWith('/login/phone/sendMsgCode')) {
      if (sendCode !== '000000') return jsonReply(sendCode, 'send failed')
      return jsonReply('000000', 'sent', { msgid: 'msg-1' })
    }
    if (url.endsWith('/login/phone/checkCode')) {
      if (checkCode !== '000000') return jsonReply(checkCode, 'check failed')
      return jsonReply('000000', 'ok', { session: 'sess-1', userid: 'user-1' })
    }
    return new Response(JSON.stringify({ code: '404', desc: 'not found' }), { status: 404, headers: { 'content-type': 'application/json' } })
  }
  return { impl, calls }
}

describe('SMS login (community-compatible CAccount flow)', () => {
  test('normalizePhone / webSessionInput', () => {
    expect(normalizePhone('13800138000')).toBe('13800138000')
    expect(normalizePhone('+86 138-0013-8000')).toBe('13800138000')
    expect(normalizePhone('8613800138000')).toBe('13800138000')
    expect(normalizePhone('12345')).toBe(null)
    expect(webSessionInput('').cookie).toBe('')
    expect(webSessionInput('abc123').cookie).toBe('loomy_web_session=abc123')
    expect(webSessionInput('foo=1; loomy_web_session=xyz; path=/').cookie).toBe('loomy_web_session=xyz')
    expect(webSessionInput('bad value with spaces').error).toBeTruthy()
  })

  test('send code + 6-digit code → success auth (with web session)', async () => {
    const fake = makeFakeFetch()
    const step = await startSmsLogin({ inputs: { phone: '+86 138-0013-8000', webSession: 'abc123' }, fetchImpl: fake.impl, log: () => {} })
    expect(step.type).toBeUndefined()
    expect(step.url).toBe('')
    expect(step.method).toBe('code')
    expect(step.instructions).toContain('138****8000')
    expect(fake.calls).toHaveLength(1)
    expect(fake.calls[0].url).toBe('https://account.xfinfr.com/login/phone/sendMsgCode')
    expect(fake.calls[0].body).toMatchObject({ base: { appid: 'GM3LOOMY', modelid: 'Web', devid: 'web' }, param: { ccode: '86', phone: '13800138000', expire: 300 } })

    const t0 = Date.now()
    const result = await step.callback('123456')
    expect(result.type).toBe('success')
    expect(result.access).toBe('sess-1')
    expect(result.refresh).toBe('loomy_web_session=abc123')
    expect(result.cookie).toBe('loomy_web_session=abc123')
    expect(result.accountId).toBe('138****8000')
    expect(result.userId).toBe('user-1')
    expect(result.phone).toBe('138****8000')
    expect(result.expires).toBeGreaterThan(t0 + 13 * 86400 * 1000)
    expect(fake.calls).toHaveLength(2)
    expect(fake.calls[1].url).toBe('https://account.xfinfr.com/login/phone/checkCode')
    expect(fake.calls[1].body).toMatchObject({ base: { appid: 'GM3LOOMY' }, param: { ccode: '86', phone: '13800138000', mcode: '123456', msgid: 'msg-1', expire: 1209600 } })
  })

  test('webSession is optional', async () => {
    const fake = makeFakeFetch()
    const step = await startSmsLogin({ inputs: { phone: '13800138000' }, fetchImpl: fake.impl })
    const result = await step.callback('123456')
    expect(result.type).toBe('success')
    expect(result.refresh).toBe('')
    expect(result.cookie).toBe('')
  })

  test('invalid phone / invalid code format are rejected before network', async () => {
    const fake = makeFakeFetch()
    const bad = await startSmsLogin({ inputs: { phone: '123' }, fetchImpl: fake.impl })
    expect(bad.type).toBe('failed')
    expect(fake.calls).toHaveLength(0)

    const step = await startSmsLogin({ inputs: { phone: '13800138000' }, fetchImpl: fake.impl })
    const wrong = await step.callback('12ab')
    expect(wrong.type).toBe('failed')
    expect(wrong.error).toContain('6 位')
    expect(fake.calls).toHaveLength(1)
  })

  test('upstream business errors become failed results', async () => {
    const sendFail = makeFakeFetch({ sendCode: '020001' })
    const r1 = await startSmsLogin({ inputs: { phone: '13800138000' }, fetchImpl: sendFail.impl })
    expect(r1.type).toBe('failed')
    expect(r1.error).toContain('验证码发送失败')

    const checkFail = makeFakeFetch({ checkCode: '020007' })
    const step = await startSmsLogin({ inputs: { phone: '13800138000' }, fetchImpl: checkFail.impl })
    const r2 = await step.callback('123456')
    expect(r2.type).toBe('failed')
    expect(r2.error).toContain('登录失败')
  })
})
