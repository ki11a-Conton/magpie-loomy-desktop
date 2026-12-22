// 机器设备 ID：与 Loomy 桌面端 readMachineDeviceId 相同算法（2026-12-22 从 2.0.2 app.asar 逆向）：
//   Windows: HKLM\SOFTWARE\Microsoft\Cryptography\MachineGuid（reg.exe /reg:64）
//   id = "desktop-machine-" + sha256("loomy-device:" + MachineGuid).hex.slice(0, 32)
// 用途：/api/auth/desktop/requests 的可选 deviceId 字段（桌面端优先带它；服务端不接受时回退）。
// 未实现 macOS ioreg / 其它平台：返回空字符串（登录仍会回退到不带 deviceId 的请求体）。
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { promisify } from 'node:util'
import { spoofedMachineDeviceId } from './spoof.mjs'

const execFileAsync = promisify(execFile)
const cache = new Map()

const MACHINE_GUID_RE = /MachineGuid\s+REG_SZ\s+([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i

/** 从 reg.exe 输出解析 MachineGuid；解析失败返回 ''。 */
export function parseMachineGuid(stdout) {
  const match = MACHINE_GUID_RE.exec(String(stdout ?? ''))
  return match ? match[1].toLowerCase() : ''
}

/** 与桌面端相同的派生：desktop-machine-<sha256("loomy-device:"+guid)[:32]>。 */
export function deriveMachineDeviceId(machineGuid) {
  const raw = String(machineGuid ?? '').trim().toLowerCase()
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(raw)) return ''
  return `desktop-machine-${createHash('sha256').update(`loomy-device:${raw}`).digest('hex').slice(0, 32)}`
}

/**
 * 读取机器设备 ID；失败/非 Windows/被禁用时返回 ''（不抛）。
 * @param {{ platform?: string, env?: object, exec?: Function, useCache?: boolean }} [opts]
 */
export async function readMachineDeviceId({
  platform = process.platform,
  env = process.env,
  exec = execFileAsync,
  useCache = true,
} = {}) {
  // LOOMY_SPOOF=1：登录请求使用 per-identity 持久化的伪造 machineDeviceId（随机 GUID 按桌面端同算法派生）。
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
