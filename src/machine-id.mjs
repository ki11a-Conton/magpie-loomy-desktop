import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { promisify } from 'node:util'
import { spoofedMachineDeviceId } from './spoof.mjs'

const execFileAsync = promisify(execFile)
const cache = new Map()

const MACHINE_GUID_RE = /MachineGuid\s+REG_SZ\s+([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i

export function parseMachineGuid(stdout) {
  const match = MACHINE_GUID_RE.exec(String(stdout ?? ''))
  return match ? match[1].toLowerCase() : ''
}

export function deriveMachineDeviceId(machineGuid) {
  const raw = String(machineGuid ?? '').trim().toLowerCase()
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(raw)) return ''
  return `desktop-machine-${createHash('sha256').update(`loomy-device:${raw}`).digest('hex').slice(0, 32)}`
}

export async function readMachineDeviceId({
  platform = process.platform,
  env = process.env,
  exec = execFileAsync,
  useCache = true,
} = {}) {
  const spoofed = spoofedMachineDeviceId(env)
  if (spoofed) return spoofed
  if (env?.LOOMY_MACHINE_ID_DISABLED === 'true') return ''
  if (platform !== 'win32') return ''
  if (useCache && cache.has(platform)) return cache.get(platform)
  let guid = ''
  try {
    const winRoot = env?.SystemRoot || env?.WINDIR || 'C:\\Windows'
    const regExe = `${winRoot}\\System32\\reg.exe`
    const result = await exec(regExe, ['query', 'HKLM\\SOFTWARE\\Microsoft\\Cryptography', '/v', 'MachineGuid', '/reg:64'], {
      windowsHide: true,
      timeout: 2000,
      maxBuffer: 16384,
    })
    guid = parseMachineGuid(result?.stdout)
  } catch {
    guid = ''
  }
  const id = deriveMachineDeviceId(guid)
  if (useCache) cache.set(platform, id)
  return id
}

export function resetMachineDeviceIdCache() {
  cache.clear()
}
