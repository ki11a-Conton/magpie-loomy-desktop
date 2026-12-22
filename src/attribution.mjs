// 安装归因（channel / visitedId）：与 Loomy 2.0.2 桌面端相同的只读解析。
//  - Windows：%ProgramData%\Loomy\installer-filename-v2（UTF-16LE、两行 `installer 文件名\r\n安装目录`）；
//    文件名需为 `Loomy-Setup-CH-<channel>-VID-<visitedId>[-N].exe`，且安装目录须等于 Loomy.exe 所在目录。
//  - macOS：~/Downloads 最新（7 天内）`Loomy-CH-<channel>-VID-<visitedId>.dmg`（200 条上限）。
// 普通直装（如本机 `Loomy-2.0.2-<suffix>.exe`）没有 CH/VID，桌面端本身也返回 null，此时插件不发送归因字段。
// 插件不在 Loomy.exe 进程里：用 LOOMY_EXE 指定 Loomy.exe，或当 marker 目录里存在 Loomy.exe 时把该 exe 当作安装位置。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export const WIN_MARKER_RE = /^Loomy-Setup-CH-([A-Za-z0-9_]{1,128})-VID-([A-Za-z0-9_-]{1,128})(?:[ _-]?\d+)?\.exe$/i
export const MAC_DMG_RE = /^Loomy-CH-([A-Za-z0-9_]{1,128})-VID-([A-Za-z0-9_-]{1,128})$/i
const MAX_MARKER_BYTES = 64 * 1024
const MAC_SCAN_MAX = 200
const MAC_MAX_AGE_MS = 7 * 24 * 3600 * 1000

const normalizeName = (value) => String(value ?? '').normalize('NFKC').trim()
const comparableDir = (value) => path.win32.resolve(String(value)).toLowerCase().replace(/[\\/]+$/, '')

/** 解析 marker 文本（UTF-16LE 已解码）：[installerFilename, installerDir]；返回 {value}|{reason}。 */
export function parseWindowsMarkerText(text, exePath) {
  const raw = String(text ?? '').replace(/^\uFEFF/, '')
  const parts = raw.split('\r\n')
  if (parts.length !== 2) return { reason: 'marker_bad_format' }
  const [fileNameRaw, dirRaw] = parts
  const fileName = normalizeName(fileNameRaw)
  const installerDir = String(dirRaw ?? '').trim()
  if (!installerDir || !path.win32.isAbsolute(installerDir)) return { reason: 'marker_bad_format' }
  if (!exePath || comparableDir(installerDir) !== comparableDir(path.win32.dirname(exePath))) return { reason: 'marker_path_mismatch' }
  const match = WIN_MARKER_RE.exec(fileName)
  if (!match) return { reason: 'marker_not_promoted' }
  return { value: { channel: match[1], visitedId: match[2], source: 'windows-marker' } }
}

/** 读取 Windows marker；exePath 未提供时尝试 `LOOMY_EXE` 或 marker 目录里的 Loomy.exe。 */
export function readWindowsAttribution({ env = process.env, programData, exePath, markerPath } = {}) {
  const pd = programData || env.ProgramData || env.PROGRAMDATA || 'C:\\ProgramData'
  if (!path.win32.isAbsolute(String(pd))) return null
  const file = markerPath || path.win32.join(pd, 'Loomy', 'installer-filename-v2')
  let stat
  try { stat = fs.statSync(file) } catch { return null }
  if (!stat.isFile() || stat.size <= 0 || stat.size > MAX_MARKER_BYTES || stat.size % 2 !== 0) return null
  let text
  try { text = fs.readFileSync(file).toString('utf16le') } catch { return null }
  const raw = text.replace(/^\uFEFF/, '')
  const parts = raw.split('\r\n')
  let resolvedExe = exePath || env.LOOMY_EXE || ''
  if (!resolvedExe && parts.length === 2 && path.win32.isAbsolute(String(parts[1] ?? '').trim())) {
    const candidate = path.win32.join(parts[1].trim(), 'Loomy.exe')
    if (fs.existsSync(candidate)) resolvedExe = candidate
  }
  const parsed = parseWindowsMarkerText(text, resolvedExe)
  return parsed.value || null
}

/** 读取 macOS ~/Downloads 里最新的带 CH/VID 的 Loomy dmg 名（只读文件名，不打开文件）。 */
export function readMacAttribution({ env = process.env, home = os.homedir(), downloadsDir, now = Date.now() } = {}) {
  if (String(env.LOOMY_MAC_DOWNLOAD_SCAN ?? '').toLowerCase() === 'off') return null
  const dir = downloadsDir || path.join(home, 'Downloads')
  let entries
  try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch { return null }
  const candidates = []
  for (const entry of entries.slice(0, MAC_SCAN_MAX)) {
    if (!entry.isFile()) continue
    const name = entry.name
    if (!/^Loomy.*\.dmg$/i.test(name)) continue
    let stat
    try { stat = fs.statSync(path.join(dir, name)) } catch { continue }
    if (now - stat.mtimeMs > MAC_MAX_AGE_MS) continue
    const base = normalizeName(name).replace(/\.dmg$/i, '').replace(/\s+\(\d+\)$/, '')
    const match = MAC_DMG_RE.exec(base)
    if (!match) continue
    candidates.push({ mtimeMs: stat.mtimeMs, channel: match[1], visitedId: match[2] })
  }
  if (candidates.length === 0) return null
  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs)
  return { channel: candidates[0].channel, visitedId: candidates[0].visitedId, source: 'mac-downloads' }
}

/** 按当前平台读取安装归因；失败/无归因返回 null（绝不抛）。 */
export function readInstallationAttribution({ env = process.env, platform = process.platform, programData, exePath, markerPath, home, downloadsDir, now } = {}) {
  try {
    if (platform === 'win32') return readWindowsAttribution({ env, programData, exePath, markerPath })
    if (platform === 'darwin') return readMacAttribution({ env, home, downloadsDir, now })
    return null
  } catch {
    return null
  }
}
