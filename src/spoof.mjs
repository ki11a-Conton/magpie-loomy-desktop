// Loomy 身份/设备伪造（spoof identity）模块。
//
// 目标：为反代插件提供「每账号一套稳定、可轮换、内部一致的客户端身份」：
//   - machineGuid（伪造 UUID，等价于 Windows MachineGuid）→ 同算法 machineDeviceId（登录 deviceId）
//   - deviceId = desktop-<uuid>（等价于 ~/.loomy/device-id / X-Loomy-Device-ID）
//   - 可选的 app/chromium/electron 版本、平台、Accept-Language（UA 与 X-Loomy-Client 一致性）
//   - 每身份独立的证据浏览器 profile 目录（按 profile + generation 隔离）
//   - 每身份可注入/复用服务端签发的 deviceToken（带 TTL、绑定 generation + deviceId）
//
// 开关与配置（全部来自传入的 env 或 process.env，显式 opts 优先）：
//   LOOMY_SPOOF=1                     总开关；默认关闭，关闭时所有「接线用」函数返回空值
//   LOOMY_SPOOF_RESET=1|all|<key>     重置：all/1 清空全部身份；<key> 只清该身份（每进程只执行一次）
//   LOOMY_SPOOF_DIR=<dir>             spoof 根目录（默认 <插件数据目录>/spoof）
//   LOOMY_SPOOF_LOGIN_KEY=<key>       登录前使用的身份 key（默认 "login"；可由 options.loginKey 覆盖）
//   LOOMY_SPOOF_APP_VERSION / _CHROMIUM_VERSION / _ELECTRON_VERSION / _PLATFORM / _LANG
//   LOOMY_MACHINE_ID_DISABLED=true    与桌面端同名开关：开启时 spoofLoginMachineDeviceId 返回空
//
// 默认落盘位置：<LOOMY_DESKTOP_DATA 或 ~/.config/magpie/loomy-desktop>/spoof/
//   profiles/<sha256(profileId)>.json     每账号（或登录槽）一个文件，权限 0600
//   evidence-browser/<sha256(key)[:16]>-g<generation>/  证据浏览器 profile 目录
// 注意：本模块只读写自己的 spoof 根目录，不会改 ~/.loomy/device-id、注册表 MachineGuid 或浏览器主 profile。
//
// 身份来源依据（Loomy 2.0.2 app.asar 静态逆向，详见 docs/SPOOF-IDENTITY.md）：
//   - machineDeviceId = "desktop-machine-" + sha256("loomy-device:" + MachineGuid).hex[:32]
//     （chunk-2ADW5JLJ.js @1607482/@1608569 machineDeviceId；与 src/machine-id.mjs 完全一致）
//   - device-id = "desktop-" + randomUUID()（chunk-2ADW5JLJ.js @1609716 DeviceIdStore）
//   - 登录 deviceId 用 machineDeviceId；X-Loomy-Device-ID 用凭据 deviceId（model-session 下发优先，
//     否则 DeviceIdStore）（chunk-MYPSKMC3.js @469805-470005，@451700 officialDeviceHeader）
//   - 模型请求走 Node fetch，UA 是 `node`；只有 Chromium session.fetch（工作区/登录/证据/目录）用 Loomy UA。
//
// 本模块零第三方依赖（仅 node 内置 + ./constants.mjs），不发起网络请求。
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
// 桌面端 DeviceIdStore 生成 desktop-<uuid>；校验用官方通用正则 ^[A-Za-z0-9][A-Za-z0-9._~-]{0,63}$
const DEVICE_ID_RE = /^desktop-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const OFFICIAL_DEVICE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._~-]{0,63}$/
const APP_VERSION_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/
const BUILD_VERSION_RE = /^\d+(?:\.\d+){1,3}$/
// 桌面端 hD：deviceToken 为 1..16384 个可打印 ASCII（0x21-0x7E）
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

// 已执行过 LOOMY_SPOOF_RESET 的 (root, resetValue) 标记：每个进程只重置一次，避免每次调用都清空。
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

/** 从 auth / profile / 字符串里取身份 key：spoofKey > userId > accountId > profileId。 */
export function profileKeyOf(target) {
  if (typeof target === 'string' || typeof target === 'number') return normalizeProfileId(target)
  if (!target || typeof target !== 'object') return ''
  for (const field of ['spoofKey', 'userId', 'accountId', 'profileId']) {
    const key = normalizeProfileId(target[field])
    if (key) return key
  }
  return ''
}

/** 是否启用伪造（LOOMY_SPOOF=1/true/yes/on）。只读 env，不落盘。 */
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

/**
 * 与 Loomy 桌面端/插件 machine-id.mjs 相同的派生：
 *   "desktop-machine-" + sha256("loomy-device:" + machineGuid.toLowerCase()).hex[:32]
 * machineGuid 非法返回 ''。
 */
export function deriveMachineDeviceId(machineGuid) {
  const raw = String(machineGuid ?? '').trim().toLowerCase()
  if (!UUID_RE.test(raw)) return ''
  return `desktop-machine-${createHash('sha256').update(`loomy-device:${raw}`, 'utf8').digest('hex').slice(0, 32)}`
}

/** 生成伪造的 MachineGuid（小写 UUID v4）。 */
export function generateSpoofMachineGuid() {
  return randomUUID().toLowerCase()
}

/** 生成伪造的 device id：desktop-<uuid>（与 DeviceIdStore 生成格式一致）。 */
export function generateSpoofDeviceId() {
  return `desktop-${randomUUID().toLowerCase()}`
}

/**
 * 生成一个登录槽 key（login-<uuid>），用于「新登录先拿独立机器身份、登录后 adopt 到账号」。
 * 只生成字符串，不落盘；把返回值传给 spoofLoginMachineDeviceId({ loginKey }) 与 adoptSpoofIdentity()。
 */
export function newSpoofLoginKey() {
  return `login-${randomUUID().toLowerCase()}`
}

/** 校验 profile 的字段与派生一致性（不读写磁盘）。 */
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

/**
 * 创建一个新的身份 profile（纯函数，不写盘）。
 * options: { machineGuid?, deviceId?, platform?, appVersion?, chromiumVersion?, electronVersion?,
 *            acceptLanguage?, env?, now? }
 */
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
    try { fs.rmSync(tmp, { force: true }) } catch { /* ignore */ }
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
    } catch { /* 浏览器仍占用等：忽略，留给下次清理 */ }
  }
  return removed
}

/** 应用一次 LOOMY_SPOOF_RESET（每 (root, value) 每进程一次）。返回是否已执行。 */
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
    try { fs.rmSync(profileFileOf(root, key), { force: true }) } catch { /* ignore */ }
    cleanEvidenceDirsFor(key, root, null)
  }
  return true
}

/** 读取身份 profile（不存在/损坏/字段不一致返回 null）。 */
export function readSpoofProfile(profileId, options = {}) {
  const key = normalizeProfileId(profileId)
  if (!key) return null
  const root = resolveSpoofRoot(options)
  maybeApplyEnvReset(root, options)
  return readProfileFile(profileFileOf(root, key), key)
}

/** 读取或创建并持久化身份 profile（显式生命周期 API，不受 LOOMY_SPOOF 开关限制）。 */
export function ensureSpoofProfile(profileId, options = {}) {
  const key = requireProfileId(profileId)
  const root = resolveSpoofRoot(options)
  maybeApplyEnvReset(root, options)
  const existing = readProfileFile(profileFileOf(root, key), key)
  if (existing) return existing
  return persistProfile(createSpoofProfile(key, options), root)
}

/** 受开关控制的读取：LOOMY_SPOOF 未开启时返回 null。 */
export function activeSpoofProfile(profileId, options = {}) {
  if (!isSpoofEnabled(envOf(options))) return null
  const key = profileKeyOf(profileId)
  if (!key) return null
  return ensureSpoofProfile(key, options)
}

/** 轮换身份：machineGuid/machineDeviceId/deviceId 全部换新，generation+1，清除 deviceToken 与旧证据 profile。 */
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

/**
 * 把登录槽身份（source）绑定/复制为账号身份（target）：
 *   - target 不存在：复制 machineGuid/machineDeviceId/deviceId/版本字段，generation=1，deviceToken=null；
 *   - target 已存在：保持 target 不变（不覆盖已有账号身份）；
 *   - options.consumeSource=true 时删除 source profile 与该 key 的证据目录。
 */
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
    try { fs.rmSync(profileFileOf(root, sourceKey), { force: true }) } catch { /* ignore */ }
    cleanEvidenceDirsFor(sourceKey, root, null)
  }
  return adopted
}

/** 列出全部身份摘要（按 profileId 排序；跳过损坏/不一致文件）。 */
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

/** 删除某个身份（profile 文件 + 该 key 的全部证据 profile 目录）；返回是否有东西被删除。 */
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
  } catch { /* ignore */ }
  const dirs = cleanEvidenceDirsFor(key, root, null)
  return removed || dirs > 0
}

/** 清空全部 spoof 身份与证据目录（不依赖 env）。返回 { root, removedProfiles }。 */
export function resetSpoofStore(options = {}) {
  const root = resolveSpoofRoot(options)
  let removedProfiles = 0
  try {
    removedProfiles = fs.readdirSync(profilesDirOf(root)).filter((name) => name.endsWith('.json')).length
  } catch { /* missing */ }
  removeDirSafe(profilesDirOf(root))
  removeDirSafe(evidenceRootOf(root))
  return { root, removedProfiles }
}

// ── 接线用：伪造值（受 LOOMY_SPOOF 开关控制；关闭时返回空/不变） ──────────────

/** 账号（或指定 key）的伪造 deviceId（desktop-<uuid>）；开关关闭返回 ''。 */
export function spoofDeviceId(target, options = {}) {
  if (!isSpoofEnabled(envOf(options))) return ''
  const key = profileKeyOf(target)
  if (!key) return ''
  return ensureSpoofProfile(key, options).deviceId
}

/** 指定 key 的伪造 machineDeviceId（desktop-machine-…）；开关关闭返回 ''。 */
export function spoofMachineDeviceId(target, options = {}) {
  if (!isSpoofEnabled(envOf(options))) return ''
  const key = profileKeyOf(target)
  if (!key) return ''
  return ensureSpoofProfile(key, options).machineDeviceId
}

/**
 * 登录请求（/api/auth/desktop/requests）用的伪造机器设备 ID。
 * key 选择：options.loginKey > env.LOOMY_SPOOF_LOGIN_KEY > "login"。
 * LOOMY_SPOOF 关闭或 LOOMY_MACHINE_ID_DISABLED=true 时返回 ''。
 */
export function spoofLoginMachineDeviceId(options = {}) {
  const env = envOf(options)
  if (!isSpoofEnabled(env)) return ''
  if (String(env.LOOMY_MACHINE_ID_DISABLED ?? '') === 'true') return ''
  const key = normalizeProfileId(options.loginKey) || normalizeProfileId(env[SPOOF_LOGIN_KEY_FLAG]) || SPOOF_LOGIN_KEY
  return ensureSpoofProfile(key, options).machineDeviceId
}

/**
 * Lead 约定的简单接线入口（①）：machine-id.readMachineDeviceId() 开头直接调用
 *   `const spoofed = spoofedMachineDeviceId(env); if (spoofed) return spoofed`
 * LOOMY_SPOOF=1 时返回持久化的伪造 machineDeviceId（随机 GUID → desktop-machine-<sha256("loomy-device:"+guid)[:32]>），
 * 关闭时返回 ''（调用方回退真实 MachineGuid 读取）。身份 key 默认 "login"，可用 LOOMY_SPOOF_LOGIN_KEY 覆盖。
 * @param {object} [env] process.env 或测试用 env 对象
 * @param {object} [options] 额外选项（dir / now / loginKey 等，env 以上面的 env 为准）
 */
export function spoofedMachineDeviceId(env = process.env, options = {}) {
  return spoofLoginMachineDeviceId({ ...(options && typeof options === 'object' ? options : {}), env: env ?? process.env })
}

/**
 * 覆盖 store.resolveDeviceId(auth) 的入口：启用时返回该账号的伪造 deviceId，否则返回 ''（调用方继续走原逻辑）。
 * key：auth.spoofKey > auth.userId > auth.accountId。
 */
export function resolveSpoofDeviceId(auth, options = {}) {
  if (!isSpoofEnabled(envOf(options))) return ''
  const key = profileKeyOf(auth)
  if (!key) return ''
  return ensureSpoofProfile(key, options).deviceId
}

/**
 * Lead 约定的简单接线入口（②）：store.resolveDeviceId(auth) 里直接调用
 *   `const spoofed = spoofedDeviceId(auth, env); if (spoofed) return spoofed`
 * LOOMY_SPOOF=1 时返回 per-account 持久化伪造 deviceId（desktop-<uuid>），开关关闭返回 ''（回退原优先级）。
 * @param {object|string} auth 账号态（userId/accountId，或 spoofKey）或直接传 key
 * @param {object} [env] process.env 或测试用 env 对象
 * @param {object} [options] 额外选项（dir / now 等，env 以上面的 env 为准）
 */
export function spoofedDeviceId(auth, env = process.env, options = {}) {
  return resolveSpoofDeviceId(auth, { ...(options && typeof options === 'object' ? options : {}), env: env ?? process.env })
}

/** 返回覆盖了 deviceId 的 auth 副本（开关关闭/无 key 时原样返回）。 */
export function applySpoofToAuth(auth, options = {}) {
  if (!auth || typeof auth !== 'object') return auth
  const deviceId = resolveSpoofDeviceId(auth, options)
  if (!deviceId) return auth
  return { ...auth, deviceId }
}

/** 当前 spoof 身份的 generation（开关关闭返回 0），可用于让 evidence 缓存/identity 随轮换失效。 */
export function spoofGeneration(target, options = {}) {
  if (!isSpoofEnabled(envOf(options))) return 0
  const key = profileKeyOf(target)
  if (!key) return 0
  return ensureSpoofProfile(key, options).generation
}

/** 证据缓存 identity 用的标签：`spoof:<profileId>:g<generation>:<deviceId>`；关闭返回 ''。 */
export function spoofIdentityTag(target, options = {}) {
  if (!isSpoofEnabled(envOf(options))) return ''
  const key = profileKeyOf(target)
  if (!key) return ''
  const profile = ensureSpoofProfile(key, options)
  return `spoof:${profile.profileId}:g${profile.generation}:${profile.deviceId}`
}

// ── UA / 指纹一致性 helper ───────────────────────────────────────────────────

/** 按 profile 的版本/平台拼 Loomy Chromium UA（与 src/desktop-headers.mjs 的 desktopUserAgent 同形）。 */
export function userAgentForProfile(profile) {
  const osPart = OS_PARTS[profile?.platform] || OS_PARTS.win32
  return `Mozilla/5.0 (${osPart}) AppleWebKit/537.36 (KHTML, like Gecko) Loomy/${profile.appVersion} Chrome/${profile.chromiumVersion} Electron/${profile.electronVersion} Safari/537.36`
}

/** 按 profile 的 appVersion 拼 X-Loomy-Client（marked 形态，与 constants.CLIENT_HEADER 同形）。 */
export function clientHeaderForProfile(profile) {
  return `loomy-desktop/${profile.appVersion}`
}

/** profile 的完整指纹快照（不读写磁盘）。 */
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

/** 受开关控制的指纹快照；关闭返回 null。target 可为 key/auth/profile。 */
export function spoofFingerprint(target, options = {}) {
  if (!isSpoofEnabled(envOf(options))) return null
  const key = profileKeyOf(target)
  if (!key) return null
  return fingerprintForProfile(ensureSpoofProfile(key, options))
}

/** 受开关控制的 UA；关闭返回 ''。 */
export function spoofUserAgent(target, options = {}) {
  const fp = spoofFingerprint(target, options)
  return fp ? fp.userAgent : ''
}

/** 受开关控制的 X-Loomy-Client；关闭返回 ''。 */
export function spoofClientHeader(target, options = {}) {
  const fp = spoofFingerprint(target, options)
  return fp ? fp.clientHeader : ''
}

/**
 * 受开关控制的 Chromium 默认头（工作区/登录/证据/目录的 session.fetch 头）：
 * User-Agent 用 profile 版本，Accept-Encoding/Accept-Language/Sec-Fetch-* 与桌面端一致。
 * 关闭时返回 {}。注意：模型推理请求桌面端走 Node fetch（UA: node），不要套用这些头。
 */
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

// ── 证据浏览器 profile 隔离 ──────────────────────────────────────────────────

/** 该身份当前 generation 的证据浏览器 profile 路径（只读；无 profile 时按 generation 0 计算）。 */
export function evidenceProfileDir(target, options = {}) {
  const key = profileKeyOf(target)
  if (!key) return ''
  const root = resolveSpoofRoot(options)
  maybeApplyEnvReset(root, options)
  const profile = readProfileFile(profileFileOf(root, key), key)
  return path.join(evidenceRootOf(root), evidenceDirNameOf(key, profile ? profile.generation : 0))
}

/**
 * 受开关控制：确保身份存在并创建其专用证据浏览器 profile 目录，返回目录路径；关闭/无 key 返回 ''。
 * 交给无头 Chromium 的 --user-data-dir 使用（与主浏览器 profile、其它账号完全隔离）。
 */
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

/** 删除该身份的全部证据浏览器 profile 目录（所有 generation）；返回删除数量。 */
export function cleanEvidenceProfileDirs(target, options = {}) {
  const key = profileKeyOf(target)
  if (!key) return 0
  return cleanEvidenceDirsFor(key, resolveSpoofRoot(options), null)
}

// ── deviceToken 注入 / 复用（绑定 profileId + deviceId + generation + TTL） ────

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
  // 绑定校验：轮换/换 deviceId 后的旧 token 直接作废；跨账号文件天然隔离。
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

/**
 * 注入一个由官方证据流程（或既有缓存）拿到的 deviceToken，持久化到该身份的 profile：
 *   input: string（token）或 {
 *     deviceToken|token: string,
 *     remainingMs? | ttlMs? | expiresAt?: number,
 *     consentVersion?, sdkVersion?
 *   }；三者必须给至少一个 TTL（服务端签发的 token 不得被当永久有效），TTL 上限 1680s。
 * 校验：token 为 1..16384 个可打印 ASCII；consentVersion 必须为当前版本；sdkVersion 必须在白名单。
 * 返回：{ deviceToken, expiresAt, consentVersion, sdkVersion, deviceId, generation, injectedAt }。
 * 注意：token 绑定当前 generation + deviceId；rotateSpoofIdentity() 会清除它。跨账号不得复用。
 */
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

/**
 * 读取当前有效且绑定本身份/本 generation 的已注入 token；受 LOOMY_SPOOF 开关控制（关闭返回 null）。
 * 返回：{ deviceToken, expiresAt, remainingMs, consentVersion, sdkVersion, profileId, deviceId, generation } | null
 */
export function getSpoofDeviceToken(target, options = {}) {
  if (!isSpoofEnabled(envOf(options))) return null
  const key = profileKeyOf(target)
  if (!key) return null
  const profile = readSpoofProfile(key, options)
  if (!profile) return null
  return validTokenOf(profile, nowMsOf(options))
}

/**
 * 可直接并入请求头的证据头：{ 'X-Loomy-Device-Token': token, 'X-Loomy-Risk-Authorized': 'true' }；
 * 无有效 token / 开关关闭返回 {}。仅应在桌面端白名单 POST（MODEL_EVIDENCE_PATHS / EVIDENCE_POST_PATHS）上使用。
 */
export function getSpoofEvidenceHeaders(target, options = {}) {
  if (!isSpoofEnabled(envOf(options))) return {}
  const token = getSpoofDeviceToken(target, options)
  if (!token) return {}
  return {
    'X-Loomy-Device-Token': token.deviceToken,
    'X-Loomy-Risk-Authorized': 'true',
  }
}

/** 清除已注入的 deviceToken（保留身份本身）；返回是否确实清除了东西。 */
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
