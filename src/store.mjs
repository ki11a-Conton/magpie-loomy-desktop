import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { sha256Hex } from './util.mjs'
import { spoofedDeviceId } from './spoof.mjs'

export function pluginDataDir(env = process.env, home = os.homedir()) {
  const override = String(env.LOOMY_DESKTOP_DATA ?? '').trim()
  if (override) return path.resolve(override)
  const configHome = String(env.XDG_CONFIG_HOME ?? '').trim() || path.join(home, '.config')
  return path.join(configHome, 'magpie', 'loomy-desktop')
}

export function ensureDataDir(env, home) {
  const dir = pluginDataDir(env, home)
  fs.mkdirSync(dir, { recursive: true })
  return dir
}

export function browserProfileDir() {
  const dir = path.join(ensureDataDir(), 'browser-profile')
  fs.mkdirSync(dir, { recursive: true })
  return dir
}

export function readJsonFile(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch {
    return undefined
  }
}

export function writeJsonFile(file, value) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    const tmp = `${file}.${process.pid}.${Date.now()}.tmp`
    fs.writeFileSync(tmp, JSON.stringify(value, null, 2), 'utf8')
    fs.renameSync(tmp, file)
    return true
  } catch {
    return false
  }
}

export function stableDeviceId({ deviceId, userId, accountId } = {}) {
  const given = typeof deviceId === 'string' ? deviceId.trim() : ''
  if (/^[A-Za-z0-9][A-Za-z0-9._~-]{0,63}$/.test(given)) return given
  const who = String(userId || accountId || '').trim()
  if (!who) return ''
  const hex = sha256Hex(`loomy-desktop-device:${who}`)
  return `desktop-${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}`
}

export function deviceIdFile() {
  return path.join(ensureDataDir(), 'device.json')
}

export function loadPersistedDeviceId(userId) {
  const data = readJsonFile(deviceIdFile())
  if (!data || typeof data !== 'object') return ''
  if (data.userId !== userId) return ''
  const id = typeof data.deviceId === 'string' ? data.deviceId : ''
  return /^[A-Za-z0-9][A-Za-z0-9._~-]{0,63}$/.test(id) ? id : ''
}

export function persistDeviceId(userId, deviceId) {
  if (!userId || !deviceId) return
  writeJsonFile(deviceIdFile(), { userId, deviceId, savedAt: new Date().toISOString() })
}

const DEVICE_ID_RE = /^desktop-[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/

export function installDeviceId({ env = process.env, home = os.homedir() } = {}) {
  const base = String(env.LOOMY_HOME ?? '').trim() || path.join(home, '.loomy')
  try {
    const raw = fs.readFileSync(path.join(base, 'device-id'), 'utf8').trim()
    if (DEVICE_ID_RE.test(raw)) return raw
  } catch { }
  return ''
}

export function resolveDeviceId(auth) {
  const spoofed = spoofedDeviceId(auth)
  if (spoofed) return spoofed
  const given = typeof auth?.deviceId === 'string' ? auth.deviceId.trim() : ''
  if (/^[A-Za-z0-9][A-Za-z0-9._~-]{0,63}$/.test(given)) return given
  const install = installDeviceId()
  if (install) return install
  return stableDeviceId({ userId: auth?.userId, accountId: auth?.accountId })
}

export function evidenceCacheFile() {
  return path.join(ensureDataDir(), 'device-evidence.json')
}
