import { createHash, randomUUID } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  CLIENT_VERSION,
  DESKTOP_CHROMIUM_VERSION,
  DESKTOP_ELECTRON_VERSION,
  DEVICE_EVIDENCE_CONSENT_VERSION,
  DEVICE_EVIDENCE_SDK_VERSIONS,
  EVIDENCE_MAX_TTL_MS,
} from './constants.mjs'

export const SPOOF_PROFILE_VERSION = 1
export const SPOOF_ROOT_DIRNAME = 'spoof'
export const SPOOF_LOGIN_KEY = 'login'
export const SPOOF_ENV_FLAG = 'LOOMY_SPOOF'
export const SPOOF_RESET_FLAG = 'LOOMY_SPOOF_RESET'
export const SPOOF_DIR_FLAG = 'LOOMY_SPOOF_DIR'
export const SPOOF_LOGIN_KEY_FLAG = 'LOOMY_SPOOF_LOGIN_KEY'

const TRUTHY = new Set(['1', 'true', 'yes', 'on'])
const RESET_ALL = new Set(['1', 'true', 'yes', 'on', 'all', '*'])
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const DEVICE_ID_RE = /^desktop-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const OFFICIAL_DEVICE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._~-]{0,63}$/
const APP_VERSION_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/
const BUILD_VERSION_RE = /^\d+(?:\.\d+){1,3}$/
const DEVICE_TOKEN_RE = /^[\x21-\x7E]{1,16384}$/
const ACCEPT_LANGUAGE_RE = /^[A-Za-z0-9;,=._ -]{1,64}$/
const PLATFORMS = ['win32', 'darwin', 'linux']
const OS_PARTS = {
  win32: 'Windows NT 10.0; Win64; x64',
  darwin: 'Macintosh; Intel Mac OS X 10_15_7',
  linux: 'X11; Linux x86_64',
}

export class SpoofError extends Error {
  constructor(message, code = 'SPOOF_ERROR') {
    super(message)
    this.name = 'SpoofError'
    this.code = code
  }
}

const appliedResets = new Set()

function envOf(options = {}) {
  return options && typeof options.env === 'object' && options.env ? options.env : process.env
}

function normalizeProfileId(value) {
  if (typeof value === 'number' && Number.isFinite(value)) value = String(value)
  if (typeof value !== 'string') return ''
  return value.trim()
}

function requireProfileId(value) {
  const key = normalizeProfileId(value)
  if (!key) throw new SpoofError('spoof profileId 不能为空（传 userId / accountId / 自定义身份 key）', 'SPOOF_PROFILE_ID_REQUIRED')
  return key
}

export function profileKeyOf(target) {
  if (typeof target === 'string' || typeof target === 'number') return normalizeProfileId(target)
  if (!target || typeof target !== 'object') return ''
  for (const field of ['spoofKey', 'userId', 'accountId', 'profileId']) {
    const key = normalizeProfileId(target[field])
    if (key) return key
  }
  return ''
}

export function isSpoofEnabled(env = process.env) {
  return TRUTHY.has(String(env?.[SPOOF_ENV_FLAG] ?? '').trim().toLowerCase())
}
export const spoofEnabled = isSpoofEnabled

function resolveSpoofRoot(options = {}) {
  const env = envOf(options)
  if (typeof options.dir === 'string' && options.dir.trim() !== '') return path.resolve(options.dir.trim())
  const envDir = String(env[SPOOF_DIR_FLAG] ?? '').trim()
  if (envDir) return path.resolve(envDir)
  const dataDir = String(env.LOOMY_DESKTOP_DATA ?? '').trim()
  if (dataDir) return path.join(path.resolve(dataDir), SPOOF_ROOT_DIRNAME)
  const home = typeof options.home === 'string' && options.home.trim() !== '' ? options.home.trim() : os.homedir()
  const configHome = String(env.XDG_CONFIG_HOME ?? '').trim() || path.join(home, '.config')
  return path.join(configHome, 'magpie', 'loomy-desktop', SPOOF_ROOT_DIRNAME)
}

function profilesDirOf(root) {
  return path.join(root, 'profiles')
}

function evidenceRootOf(root) {
  return path.join(root, 'evidence-browser')
}

function hashKey(key) {
  return createHash('sha256').update(String(key), 'utf8').digest('hex')
}

function profileFileOf(root, key) {
  return path.join(profilesDirOf(root), `${hashKey(key)}.json`)
}

function evidenceDirNameOf(key, generation) {
  return `${hashKey(key).slice(0, 16)}-g${Number.isInteger(generation) && generation >= 0 ? generation : 0}`
}

function nowMsOf(options = {}) {
  if (typeof options.now === 'function') {
    const n = Number(options.now())
    return Number.isFinite(n) ? n : Date.now()
  }
  if (typeof options.now === 'number' && Number.isFinite(options.now)) return options.now
  return Date.now()
}

function isoOf(ms) {
  return new Date(ms).toISOString()
}

function sanitizeVersion(value, pattern, fallback) {
  const t = typeof value === 'string' ? value.trim() : ''
  return pattern.test(t) ? t : fallback
}

function sanitizePlatform(value, fallback = 'win32') {
  const t = String(value ?? '').trim().toLowerCase()
  if (PLATFORMS.includes(t)) return t
  return PLATFORMS.includes(fallback) ? fallback : 'win32'
}

function sanitizeAcceptLanguage(value, fallback = 'zh-CN') {
  const t = typeof value === 'string' ? value.trim() : ''
  return ACCEPT_LANGUAGE_RE.test(t) ? t : fallback
}

export function deriveMachineDeviceId(machineGuid) {
  const raw = String(machineGuid ?? '').trim().toLowerCase()
  if (!UUID_RE.test(raw)) return ''
  return `desktop-machine-${createHash('sha256').update(`loomy-device:${raw}`, 'utf8').digest('hex').slice(0, 32)}`
}

export function generateSpoofMachineGuid() {
  return randomUUID().toLowerCase()
}

export function generateSpoofDeviceId() {
  return `desktop-${randomUUID().toLowerCase()}`
}

export function newSpoofLoginKey() {
  return `login-${randomUUID().toLowerCase()}`
}

export function validateSpoofProfile(profile, expectedProfileId) {
  if (!profile || typeof profile !== 'object' || Array.isArray(profile)) return { ok: false, errors: ['not-an-object'] }
  const errors = []
  if (profile.version !== SPOOF_PROFILE_VERSION) errors.push('version')
  const key = normalizeProfileId(profile.profileId)
  if (!key) errors.push('profileId')
  if (expectedProfileId !== undefined && key !== normalizeProfileId(expectedProfileId)) errors.push('profileId-mismatch')
  const guid = typeof profile.machineGuid === 'string' ? profile.machineGuid.trim().toLowerCase() : ''
  if (!UUID_RE.test(guid)) errors.push('machineGuid')
  if (!guid || profile.machineDeviceId !== deriveMachineDeviceId(guid)) errors.push('machineDeviceId')
  if (typeof profile.machineDeviceId !== 'string' || !OFFICIAL_DEVICE_ID_RE.test(profile.machineDeviceId)) errors.push('machineDeviceId-format')
  if (typeof profile.deviceId !== 'string' || !DEVICE_ID_RE.test(profile.deviceId)) errors.push('deviceId')
  if (!PLATFORMS.includes(profile.platform)) errors.push('platform')
  if (typeof profile.appVersion !== 'string' || !APP_VERSION_RE.test(profile.appVersion)) errors.push('appVersion')
  if (typeof profile.chromiumVersion !== 'string' || !BUILD_VERSION_RE.test(profile.chromiumVersion)) errors.push('chromiumVersion')
  if (typeof profile.electronVersion !== 'string' || !BUILD_VERSION_RE.test(profile.electronVersion)) errors.push('electronVersion')
  if (typeof profile.acceptLanguage !== 'string' || !ACCEPT_LANGUAGE_RE.test(profile.acceptLanguage)) errors.push('acceptLanguage')
  if (!Number.isInteger(profile.generation) || profile.generation < 1) errors.push('generation')
  if (!Number.isInteger(profile.rotationCount) || profile.rotationCount < 0) errors.push('rotationCount')
  if (typeof profile.createdAt !== 'string' || !profile.createdAt) errors.push('createdAt')
  if (typeof profile.updatedAt !== 'string' || !profile.updatedAt) errors.push('updatedAt')
  if (profile.rotatedAt !== null && profile.rotatedAt !== undefined && typeof profile.rotatedAt !== 'string') errors.push('rotatedAt')
  if (profile.deviceToken !== null && profile.deviceToken !== undefined && (typeof profile.deviceToken !== 'object' || Array.isArray(profile.deviceToken))) errors.push('deviceToken')
  return { ok: errors.length === 0, errors }
}

export function createSpoofProfile(profileId, options = {}) {
  const key = requireProfileId(profileId)
  const env = envOf(options)
  const now = nowMsOf(options)
  let machineGuid
  if (options.machineGuid !== undefined && options.machineGuid !== null && String(options.machineGuid).trim() !== '') {
    machineGuid = String(options.machineGuid).trim().toLowerCase()
    if (!UUID_RE.test(machineGuid)) throw new SpoofError('machineGuid 必须是 UUID 格式', 'SPOOF_INVALID_MACHINE_GUID')
  } else {
    machineGuid = generateSpoofMachineGuid()
  }
  const machineDeviceId = deriveMachineDeviceId(machineGuid)
  if (!machineDeviceId) throw new SpoofError('machineDeviceId 派生失败', 'SPOOF_INVALID_MACHINE_GUID')
  let deviceId
  if (options.deviceId !== undefined && options.deviceId !== null && String(options.deviceId).trim() !== '') {
    deviceId = String(options.deviceId).trim()
    if (!DEVICE_ID_RE.test(deviceId)) throw new SpoofError('deviceId 必须是 desktop-<uuid> 格式', 'SPOOF_INVALID_DEVICE_ID')
  } else {
    deviceId = generateSpoofDeviceId()
  }
  const platform = sanitizePlatform(options.platform ?? env.LOOMY_SPOOF_PLATFORM ?? process.platform)
  const appVersion = sanitizeVersion(options.appVersion ?? env.LOOMY_SPOOF_APP_VERSION, APP_VERSION_RE, CLIENT_VERSION)
  const chromiumVersion = sanitizeVersion(options.chromiumVersion ?? env.LOOMY_SPOOF_CHROMIUM_VERSION, BUILD_VERSION_RE, DESKTOP_CHROMIUM_VERSION)
  const electronVersion = sanitizeVersion(options.electronVersion ?? env.LOOMY_SPOOF_ELECTRON_VERSION, BUILD_VERSION_RE, DESKTOP_ELECTRON_VERSION)
  const acceptLanguage = sanitizeAcceptLanguage(options.acceptLanguage ?? env.LOOMY_SPOOF_LANG)
  const profile = {
    version: SPOOF_PROFILE_VERSION,
    profileId: key,
    machineGuid,
    machineDeviceId,
    deviceId,
    platform,
    appVersion,
    chromiumVersion,
    electronVersion,
    acceptLanguage,
    generation: 1,
    rotationCount: 0,
    createdAt: isoOf(now),
    updatedAt: isoOf(now),
    rotatedAt: null,
    deviceToken: null,
  }
  return profile
}

function persistProfile(profile, root) {
  const dir = profilesDirOf(root)
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  const file = profileFileOf(root, profile.profileId)
  const tmp = `${file}.${process.pid}.${randomUUID()}.tmp`
  try {
    fs.writeFileSync(tmp, `${JSON.stringify(profile, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 })
    fs.renameSync(tmp, file)
  } catch (error) {
    try { fs.rmSync(tmp, { force: true }) } catch { }
    throw new SpoofError(`写入 spoof profile 失败：${error?.message ?? error}`, 'SPOOF_PERSIST_FAILED')
  }
  return profile
}

function readProfileFile(file, key) {
  let raw
  try {
    raw = fs.readFileSync(file, 'utf8')
  } catch {
    return null
  }
  let parsed
  try {
    parsed = JSON.parse(raw)
  } catch {
    return null
  }
  if (!validateSpoofProfile(parsed, key).ok) return null
  return parsed
}

function removeDirSafe(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true })
    return true
  } catch {
    return false
  }
}

function cleanEvidenceDirsFor(key, root, keepGeneration = null) {
  const dir = evidenceRootOf(root)
  const prefix = `${hashKey(key).slice(0, 16)}-g`
  let names = []
  try {
    names = fs.readdirSync(dir)
  } catch {
    return 0
  }
  let removed = 0
  for (const name of names) {
    if (!name.startsWith(prefix)) continue
    if (keepGeneration !== null && name === `${prefix}${keepGeneration}`) continue
    try {
      fs.rmSync(path.join(dir, name), { recursive: true, force: true })
      removed += 1
    } catch { }
  }
  return removed
}

function maybeApplyEnvReset(root, options = {}) {
  const env = envOf(options)
  const raw = String(env[SPOOF_RESET_FLAG] ?? '').trim()
  if (!raw) return false
  const marker = `${root}\u0000${raw}`
  if (appliedResets.has(marker)) return false
  appliedResets.add(marker)
  if (RESET_ALL.has(raw.toLowerCase())) {
    removeDirSafe(profilesDirOf(root))
    removeDirSafe(evidenceRootOf(root))
    return true
  }
  const key = normalizeProfileId(raw)
  if (key) {
    try { fs.rmSync(profileFileOf(root, key), { force: true }) } catch { }
    cleanEvidenceDirsFor(key, root, null)
  }
  return true
}

export function readSpoofProfile(profileId, options = {}) {
  const key = normalizeProfileId(profileId)
  if (!key) return null
  const root = resolveSpoofRoot(options)
  maybeApplyEnvReset(root, options)
  return readProfileFile(profileFileOf(root, key), key)
}

export function ensureSpoofProfile(profileId, options = {}) {
  const key = requireProfileId(profileId)
  const root = resolveSpoofRoot(options)
  maybeApplyEnvReset(root, options)
  const existing = readProfileFile(profileFileOf(root, key), key)
  if (existing) return existing
  return persistProfile(createSpoofProfile(key, options), root)
}

export function activeSpoofProfile(profileId, options = {}) {
  if (!isSpoofEnabled(envOf(options))) return null
  const key = profileKeyOf(profileId)
  if (!key) return null
  return ensureSpoofProfile(key, options)
}

export function rotateSpoofIdentity(profileId, options = {}) {
  const key = requireProfileId(profileId)
  const root = resolveSpoofRoot(options)
  maybeApplyEnvReset(root, options)
  const existing = readProfileFile(profileFileOf(root, key), key)
  const now = nowMsOf(options)
  const fresh = createSpoofProfile(key, options)
  const rotated = {
    ...fresh,
    generation: (existing?.generation ?? 0) + 1,
    rotationCount: (existing?.rotationCount ?? 0) + 1,
    createdAt: existing?.createdAt ?? isoOf(now),
    updatedAt: isoOf(now),
    rotatedAt: isoOf(now),
    deviceToken: null,
  }
  persistProfile(rotated, root)
  cleanEvidenceDirsFor(key, root, rotated.generation)
  return rotated
}

export function adoptSpoofIdentity(sourceProfileId, targetProfileId, options = {}) {
  const sourceKey = requireProfileId(sourceProfileId)
  const targetKey = requireProfileId(targetProfileId)
  if (sourceKey === targetKey) return ensureSpoofProfile(targetKey, options)
  const root = resolveSpoofRoot(options)
  maybeApplyEnvReset(root, options)
  const source = ensureSpoofProfile(sourceKey, options)
  const existing = readProfileFile(profileFileOf(root, targetKey), targetKey)
  if (existing) return existing
  const now = nowMsOf(options)
  const adopted = {
    ...source,
    profileId: targetKey,
    generation: 1,
    rotationCount: 0,
    createdAt: isoOf(now),
    updatedAt: isoOf(now),
    rotatedAt: null,
    deviceToken: null,
  }
  persistProfile(adopted, root)
  if (options.consumeSource === true) {
    try { fs.rmSync(profileFileOf(root, sourceKey), { force: true }) } catch { }
    cleanEvidenceDirsFor(sourceKey, root, null)
  }
  return adopted
}

export function listSpoofIdentities(options = {}) {
  const root = resolveSpoofRoot(options)
  maybeApplyEnvReset(root, options)
  const dir = profilesDirOf(root)
  let names = []
  try {
    names = fs.readdirSync(dir).filter((name) => name.endsWith('.json'))
  } catch {
    return []
  }
  const now = nowMsOf(options)
  const out = []
  for (const name of names) {
    let parsed
    try {
      parsed = JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8'))
    } catch {
      continue
    }
    const key = normalizeProfileId(parsed?.profileId)
    if (!key) continue
    if (name !== `${hashKey(key)}.json`) continue
    if (!validateSpoofProfile(parsed, key).ok) continue
    const token = validTokenOf(parsed, now)
    out.push({
      profileId: key,
      deviceId: parsed.deviceId,
      machineDeviceId: parsed.machineDeviceId,
      generation: parsed.generation,
      platform: parsed.platform,
      appVersion: parsed.appVersion,
      createdAt: parsed.createdAt,
      rotatedAt: parsed.rotatedAt ?? null,
      hasDeviceToken: Boolean(token),
      tokenExpiresAt: token ? token.expiresAt : null,
    })
  }
  out.sort((a, b) => a.profileId.localeCompare(b.profileId))
  return out
}

export function deleteSpoofIdentity(profileId, options = {}) {
  const key = requireProfileId(profileId)
  const root = resolveSpoofRoot(options)
  maybeApplyEnvReset(root, options)
  const file = profileFileOf(root, key)
  let removed = false
  try {
    if (fs.existsSync(file)) {
      fs.rmSync(file, { force: true })
      removed = true
    }
  } catch { }
  const dirs = cleanEvidenceDirsFor(key, root, null)
  return removed || dirs > 0
}

export function resetSpoofStore(options = {}) {
  const root = resolveSpoofRoot(options)
  let removedProfiles = 0
  try {
    removedProfiles = fs.readdirSync(profilesDirOf(root)).filter((name) => name.endsWith('.json')).length
  } catch { }
  removeDirSafe(profilesDirOf(root))
  removeDirSafe(evidenceRootOf(root))
  return { root, removedProfiles }
}


export function spoofDeviceId(target, options = {}) {
  if (!isSpoofEnabled(envOf(options))) return ''
  const key = profileKeyOf(target)
  if (!key) return ''
  return ensureSpoofProfile(key, options).deviceId
}

export function spoofMachineDeviceId(target, options = {}) {
  if (!isSpoofEnabled(envOf(options))) return ''
  const key = profileKeyOf(target)
  if (!key) return ''
  return ensureSpoofProfile(key, options).machineDeviceId
}

export function spoofLoginMachineDeviceId(options = {}) {
  const env = envOf(options)
  if (!isSpoofEnabled(env)) return ''
  if (String(env.LOOMY_MACHINE_ID_DISABLED ?? '') === 'true') return ''
  const key = normalizeProfileId(options.loginKey) || normalizeProfileId(env[SPOOF_LOGIN_KEY_FLAG]) || SPOOF_LOGIN_KEY
  return ensureSpoofProfile(key, options).machineDeviceId
}

export function spoofedMachineDeviceId(env = process.env, options = {}) {
  return spoofLoginMachineDeviceId({ ...(options && typeof options === 'object' ? options : {}), env: env ?? process.env })
}

export function resolveSpoofDeviceId(auth, options = {}) {
  if (!isSpoofEnabled(envOf(options))) return ''
  const key = profileKeyOf(auth)
  if (!key) return ''
  return ensureSpoofProfile(key, options).deviceId
}

export function spoofedDeviceId(auth, env = process.env, options = {}) {
  return resolveSpoofDeviceId(auth, { ...(options && typeof options === 'object' ? options : {}), env: env ?? process.env })
}

export function applySpoofToAuth(auth, options = {}) {
  if (!auth || typeof auth !== 'object') return auth
  const deviceId = resolveSpoofDeviceId(auth, options)
  if (!deviceId) return auth
  return { ...auth, deviceId }
}

export function spoofGeneration(target, options = {}) {
  if (!isSpoofEnabled(envOf(options))) return 0
  const key = profileKeyOf(target)
  if (!key) return 0
  return ensureSpoofProfile(key, options).generation
}

export function spoofIdentityTag(target, options = {}) {
  if (!isSpoofEnabled(envOf(options))) return ''
  const key = profileKeyOf(target)
  if (!key) return ''
  const profile = ensureSpoofProfile(key, options)
  return `spoof:${profile.profileId}:g${profile.generation}:${profile.deviceId}`
}


export function userAgentForProfile(profile) {
  const osPart = OS_PARTS[profile?.platform] || OS_PARTS.win32
  return `Mozilla/5.0 (${osPart}) AppleWebKit/537.36 (KHTML, like Gecko) Loomy/${profile.appVersion} Chrome/${profile.chromiumVersion} Electron/${profile.electronVersion} Safari/537.36`
}

export function clientHeaderForProfile(profile) {
  return `loomy-desktop/${profile.appVersion}`
}

export function fingerprintForProfile(profile) {
  return {
    profileId: profile.profileId,
    deviceId: profile.deviceId,
    machineDeviceId: profile.machineDeviceId,
    platform: profile.platform,
    appVersion: profile.appVersion,
    chromiumVersion: profile.chromiumVersion,
    electronVersion: profile.electronVersion,
    acceptLanguage: profile.acceptLanguage,
    userAgent: userAgentForProfile(profile),
    clientHeader: clientHeaderForProfile(profile),
  }
}

export function spoofFingerprint(target, options = {}) {
  if (!isSpoofEnabled(envOf(options))) return null
  const key = profileKeyOf(target)
  if (!key) return null
  return fingerprintForProfile(ensureSpoofProfile(key, options))
}

export function spoofUserAgent(target, options = {}) {
  const fp = spoofFingerprint(target, options)
  return fp ? fp.userAgent : ''
}

export function spoofClientHeader(target, options = {}) {
  const fp = spoofFingerprint(target, options)
  return fp ? fp.clientHeader : ''
}

export function spoofChromiumHeaders(target, extra = {}, options = {}) {
  const fp = spoofFingerprint(target, options)
  if (!fp) return {}
  return {
    'User-Agent': fp.userAgent,
    'Accept-Encoding': 'gzip, deflate, br, zstd',
    'Accept-Language': fp.acceptLanguage,
    'Sec-Fetch-Site': 'none',
    'Sec-Fetch-Mode': 'no-cors',
    'Sec-Fetch-Dest': 'empty',
    ...(extra && typeof extra === 'object' ? extra : {}),
  }
}


export function evidenceProfileDir(target, options = {}) {
  const key = profileKeyOf(target)
  if (!key) return ''
  const root = resolveSpoofRoot(options)
  maybeApplyEnvReset(root, options)
  const profile = readProfileFile(profileFileOf(root, key), key)
  return path.join(evidenceRootOf(root), evidenceDirNameOf(key, profile ? profile.generation : 0))
}

export function prepareEvidenceProfileDir(target, options = {}) {
  if (!isSpoofEnabled(envOf(options))) return ''
  const key = profileKeyOf(target)
  if (!key) return ''
  const root = resolveSpoofRoot(options)
  const profile = ensureSpoofProfile(key, options)
  const dir = path.join(evidenceRootOf(root), evidenceDirNameOf(key, profile.generation))
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  return dir
}

export function cleanEvidenceProfileDirs(target, options = {}) {
  const key = profileKeyOf(target)
  if (!key) return 0
  return cleanEvidenceDirsFor(key, resolveSpoofRoot(options), null)
}


function normalizeTokenInput(tokenInput) {
  if (typeof tokenInput === 'string') return { deviceToken: tokenInput }
  if (tokenInput && typeof tokenInput === 'object' && !Array.isArray(tokenInput)) return tokenInput
  throw new SpoofError('deviceToken 入参必须是字符串或对象', 'SPOOF_TOKEN_INVALID')
}

function validTokenOf(profile, now) {
  const rec = profile?.deviceToken
  if (!rec || typeof rec !== 'object' || Array.isArray(rec)) return null
  if (typeof rec.deviceToken !== 'string' || !DEVICE_TOKEN_RE.test(rec.deviceToken)) return null
  if (!Number.isFinite(rec.expiresAt)) return null
  if (rec.generation !== profile.generation || rec.deviceId !== profile.deviceId) return null
  if (rec.consentVersion !== DEVICE_EVIDENCE_CONSENT_VERSION) return null
  if (!DEVICE_EVIDENCE_SDK_VERSIONS.includes(rec.sdkVersion)) return null
  const remainingMs = Math.floor(rec.expiresAt - now)
  if (!(remainingMs > 0)) return null
  if (remainingMs > EVIDENCE_MAX_TTL_MS) return null
  return {
    deviceToken: rec.deviceToken,
    expiresAt: rec.expiresAt,
    remainingMs,
    consentVersion: rec.consentVersion,
    sdkVersion: rec.sdkVersion,
    profileId: profile.profileId,
    deviceId: profile.deviceId,
    generation: profile.generation,
  }
}

export function injectSpoofDeviceToken(profileId, tokenInput, options = {}) {
  const key = requireProfileId(profileId)
  const input = normalizeTokenInput(tokenInput)
  const token = input.deviceToken ?? input.token
  if (typeof token !== 'string' || !DEVICE_TOKEN_RE.test(token)) {
    throw new SpoofError('deviceToken 格式无效（须为 1..16384 个可打印 ASCII 字符）', 'SPOOF_TOKEN_INVALID')
  }
  const consentVersion = input.consentVersion ?? options.consentVersion ?? DEVICE_EVIDENCE_CONSENT_VERSION
  if (consentVersion !== DEVICE_EVIDENCE_CONSENT_VERSION) {
    throw new SpoofError(`consentVersion 必须为当前版本 ${DEVICE_EVIDENCE_CONSENT_VERSION}`, 'SPOOF_TOKEN_CONSENT_INVALID')
  }
  const sdkVersion = input.sdkVersion ?? options.sdkVersion ?? DEVICE_EVIDENCE_SDK_VERSIONS[0]
  if (!DEVICE_EVIDENCE_SDK_VERSIONS.includes(sdkVersion)) {
    throw new SpoofError('sdkVersion 不在桌面端白名单内', 'SPOOF_TOKEN_SDK_INVALID')
  }
  const now = nowMsOf(options)
  let expiresAt
  if (input.expiresAt !== undefined && input.expiresAt !== null) {
    const v = Number(input.expiresAt)
    if (!Number.isFinite(v) || v <= now) throw new SpoofError('expiresAt 必须晚于当前时间', 'SPOOF_TOKEN_EXPIRED')
    expiresAt = Math.min(Math.floor(v), now + EVIDENCE_MAX_TTL_MS)
  } else {
    const rawRemaining = input.remainingMs ?? input.ttlMs
    if (rawRemaining === undefined || rawRemaining === null) {
      throw new SpoofError('注入 deviceToken 需要 remainingMs / ttlMs / expiresAt 之一（避免把服务端 token 当永久有效）', 'SPOOF_TOKEN_TTL_REQUIRED')
    }
    const remaining = Number(rawRemaining)
    if (!Number.isFinite(remaining) || remaining <= 0) throw new SpoofError('remainingMs 必须为正数', 'SPOOF_TOKEN_EXPIRED')
    expiresAt = now + Math.floor(Math.min(remaining, EVIDENCE_MAX_TTL_MS))
  }
  if (expiresAt <= now) throw new SpoofError('deviceToken 已过期', 'SPOOF_TOKEN_EXPIRED')
  const root = resolveSpoofRoot(options)
  const profile = ensureSpoofProfile(key, options)
  const record = {
    deviceToken: token,
    expiresAt,
    consentVersion,
    sdkVersion,
    deviceId: profile.deviceId,
    generation: profile.generation,
    injectedAt: isoOf(now),
  }
  persistProfile({ ...profile, deviceToken: record, updatedAt: isoOf(now) }, root)
  return { ...record }
}

export function getSpoofDeviceToken(target, options = {}) {
  if (!isSpoofEnabled(envOf(options))) return null
  const key = profileKeyOf(target)
  if (!key) return null
  const profile = readSpoofProfile(key, options)
  if (!profile) return null
  return validTokenOf(profile, nowMsOf(options))
}

export function getSpoofEvidenceHeaders(target, options = {}) {
  if (!isSpoofEnabled(envOf(options))) return {}
  const token = getSpoofDeviceToken(target, options)
  if (!token) return {}
  return {
    'X-Loomy-Device-Token': token.deviceToken,
    'X-Loomy-Risk-Authorized': 'true',
  }
}

export function clearSpoofDeviceToken(profileId, options = {}) {
  const key = normalizeProfileId(profileId)
  if (!key) return false
  const root = resolveSpoofRoot(options)
  maybeApplyEnvReset(root, options)
  const profile = readProfileFile(profileFileOf(root, key), key)
  if (!profile || !profile.deviceToken) return false
  persistProfile({ ...profile, deviceToken: null, updatedAt: isoOf(nowMsOf(options)) }, root)
  return true
}

export const _internal = {
  appliedResets,
  resetEnvResetState() { appliedResets.clear() },
  resolveSpoofRoot,
  profilesDirOf,
  evidenceRootOf,
  hashKey,
  profileFileOf,
  evidenceDirNameOf,
  validTokenOf,
  nowMsOf,
}
