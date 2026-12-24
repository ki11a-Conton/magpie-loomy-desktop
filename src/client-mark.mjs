import { createHash, createHmac, randomBytes as nodeRandomBytes } from 'node:crypto'
import { CLIENT_VERSION } from './constants.mjs'

export const MARK_VERSION = '2.0.2'
export const CLIENT_MARK_KEY = Buffer.from(
  '2aa2990d1ac1244ede77a2758cf53c0bfba0508d26f4a9dbc61612ed3b9c6902',
  'hex',
)
export const BODY_DIGEST_LIMIT = 65536

const TRACEPARENT_RE = /^00-([0-9a-f]{32})-[0-9a-f]{16}-[0-9a-f]{2}$/i
const MARK_RE = /^[0-9a-f]{8}$/
const MULTIPART_RE = /^multipart\//i

let skewMs = 0

export function resetMarkClock() {
  skewMs = 0
}

export function currentSkewMs() {
  return skewMs
}

export function observeServerDate(dateHeader, now = Date.now()) {
  const t = Date.parse(String(dateHeader ?? ''))
  if (Number.isFinite(t)) skewMs = t + 500 - now
  return skewMs
}

export function markSupported(version = CLIENT_VERSION) {
  return version === MARK_VERSION
}

export function sessionHash(session) {
  return createHash('sha256').update(String(session ?? '').trim(), 'utf8').digest('hex')
}

function digest32(buf) {
  return createHash('sha256').update(buf).digest('hex').slice(0, 32)
}

export function bodyDigest(body) {
  if (body == null) return digest32(Buffer.alloc(0))
  if (body instanceof URLSearchParams) body = body.toString()
  if (typeof body === 'string') {
    return digest32(Buffer.from(body.slice(0, BODY_DIGEST_LIMIT + 1), 'utf8').subarray(0, BODY_DIGEST_LIMIT))
  }
  if (ArrayBuffer.isView(body)) {
    return digest32(new Uint8Array(body.buffer, body.byteOffset, Math.min(body.byteLength, BODY_DIGEST_LIMIT)))
  }
  if (body instanceof ArrayBuffer) {
    return digest32(new Uint8Array(body, 0, Math.min(body.byteLength, BODY_DIGEST_LIMIT)))
  }
  return null
}

export function markPath(urlOrPath) {
  const s = typeof urlOrPath === 'string' ? urlOrPath : ''
  const i = s.indexOf('/api/')
  return i < 0 ? null : s.slice(i)
}

export function makeMark(minute, method, path, digest, random8, sessionHashHex) {
  const y = typeof minute === 'number' ? Math.trunc(minute) : Number(minute)
  const h1 = createHmac('sha256', CLIENT_MARK_KEY).update(Buffer.from(String(sessionHashHex), 'utf8')).digest()
  const message = Buffer.concat([
    Buffer.from('lm1\n', 'latin1'),
    Buffer.from(String(y), 'latin1'),
    Buffer.from(`\n${method}\n${path}\n${digest}\n${random8}`, 'utf8'),
  ])
  return createHmac('sha256', h1).update(message).digest().subarray(0, 4).toString('hex')
}

export function signedTraceparent({
  method = 'GET',
  url = '',
  pathname = '',
  body,
  contentType = '',
  session = '',
  now = Date.now(),
  random = nodeRandomBytes,
  version = CLIENT_VERSION,
} = {}) {
  if (!markSupported(version)) return null
  if (typeof session !== 'string' || session.trim() === '') return null
  const p = markPath(pathname || url)
  if (!p) return null
  const m = String(method || 'GET').toUpperCase()
  if (!/^[A-Z]{1,16}$/.test(m)) return null
  if (p.length < 5 || p.length > 2048 || !/^\/api\/[\x21-\x7e]+$/.test(p)) return null
  let digest
  if (MULTIPART_RE.test(String(contentType || ''))) digest = '-'
  else digest = bodyDigest(body)
  if (!digest) return null
  if (!(digest === '-' || /^[0-9a-f]{32}$/.test(digest))) return null
  const minute = Math.floor((now + skewMs) / 60000)
  if (!Number.isInteger(minute) || minute < 0 || minute >= 2 ** 40) return null
  let traceId
  do traceId = random(16).toString('hex')
  while (/^0+$/.test(traceId))
  const random8 = random(4).toString('hex')
  if (!/^[0-9a-f]{8}$/.test(random8)) return null
  const sh = sessionHash(session)
  if (!/^[0-9a-f]{64}$/.test(sh)) return null
  const mark = makeMark(minute, m, p, digest, random8, sh)
  if (!MARK_RE.test(mark)) return null
  return `00-${traceId}-${random8}${mark}-01`
}

export function markOfTraceparent(traceparent) {
  const m = TRACEPARENT_RE.exec(String(traceparent ?? ''))
  return m ? String(traceparent).split('-')[2].slice(8) : ''
}

export const _internal = {
  MARK_VERSION,
  CLIENT_MARK_KEY,
  BODY_DIGEST_LIMIT,
  TRACEPARENT_RE,
  MARK_RE,
  MULTIPART_RE,
}
