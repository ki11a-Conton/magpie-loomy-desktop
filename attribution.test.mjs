import { describe, expect, test } from 'bun:test'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  parseWindowsMarkerText,
  readInstallationAttribution,
  readMacAttribution,
  readWindowsAttribution,
} from './src/attribution.mjs'
import { EvidenceManager } from './src/evidence.mjs'
import { startDesktopLogin } from './src/workspace.mjs'

function jsonResponse(payload, { status = 200 } = {}) {
  return new Response(JSON.stringify(payload), { status, headers: { 'content-type': 'application/json' } })
}
function okLogin(requestId, extra = {}) {
  return {
    success: true,
    data: {
      requestId,
      authorizeUrl: `https://loomy.xunfei.cn/auth/desktop/authorize?request_id=${requestId}`,
      expiresIn: 300,
      ...extra,
    },
  }
}
const rid = 'R'.repeat(43)

describe('installation attribution (channel / visitedId)', () => {
  test('parseWindowsMarkerText mirrors desktop rules (BOM/NFKC/2 lines/CH-VID regex/dir match)', () => {
    const exeDir = 'E:\\loomy'
    const exePath = path.win32.join(exeDir, 'Loomy.exe')
    expect(parseWindowsMarkerText('\uFEFFLoomy-Setup-CH-chan_1-VID-vid-2.exe\r\n' + exeDir, exePath).value).toEqual({ channel: 'chan_1', visitedId: 'vid-2', source: 'windows-marker' })
    expect(parseWindowsMarkerText('  Loomy-Setup-CH-ch-VID-vid 3.exe\r\n' + exeDir, exePath).value).toEqual({ channel: 'ch', visitedId: 'vid', source: 'windows-marker' })
    expect(parseWindowsMarkerText('Loomy-2.0.2-abc.exe\r\n' + exeDir, exePath).reason).toBe('marker_not_promoted')
    expect(parseWindowsMarkerText('Loomy-Setup-CH-a-VID-b.exe\r\nD:\\other', exePath).reason).toBe('marker_path_mismatch')
    expect(parseWindowsMarkerText('Loomy-Setup-CH-a-VID-b.exe\r\nE:\\loomy\r\nEXTRA', exePath).reason).toBe('marker_bad_format')
    expect(parseWindowsMarkerText('Loomy-Setup-CH-a-VID-b.exe', exePath).reason).toBe('marker_bad_format')
    expect(parseWindowsMarkerText('Loomy-Setup-CH-a-VID-b.exe\r\nrelative\\dir', exePath).reason).toBe('marker_bad_format')
  })

  test('readWindowsAttribution reads UTF-16LE marker and validates exe dir; ordinary installer → null', () => {
    if (process.platform !== 'win32') return // Windows-only marker path/registry semantics; pure parser covered above on all platforms
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'loomy-attr-'))
    try {
      const installDir = path.join(root, 'LoomyInstall')
      fs.mkdirSync(installDir, { recursive: true })
      fs.writeFileSync(path.join(installDir, 'Loomy.exe'), '')
      const programData = path.join(root, 'ProgramData')
      fs.mkdirSync(path.join(programData, 'Loomy'), { recursive: true })
      const markerPath = path.join(programData, 'Loomy', 'installer-filename-v2')
      const buf = Buffer.from(`\uFEFFLoomy-Setup-CH-win_2-VID-wv-9.exe\r\n${installDir}`, 'utf16le')
      fs.writeFileSync(markerPath, buf)
      // marker 目录里的 Loomy.exe 自动作为 exePath
      expect(readWindowsAttribution({ programData, env: {} })).toEqual({ channel: 'win_2', visitedId: 'wv-9', source: 'windows-marker' })
      expect(readWindowsAttribution({ programData, env: {}, exePath: path.join(installDir, 'Loomy.exe') })).toEqual({ channel: 'win_2', visitedId: 'wv-9', source: 'windows-marker' })
      expect(readWindowsAttribution({ programData, env: {}, exePath: path.join(root, 'elsewhere', 'Loomy.exe') })).toBeNull()
      // 普通直装文件名（无 CH/VID）→ null
      fs.writeFileSync(markerPath, Buffer.from(`Loomy-2.0.2-abc.exe\r\n${installDir}`, 'utf16le'))
      expect(readWindowsAttribution({ programData, env: {} })).toBeNull()
      // marker 不存在 → null
      fs.rmSync(markerPath)
      expect(readWindowsAttribution({ programData, env: {} })).toBeNull()
    } finally {
      fs.rmSync(root, { recursive: true, force: true })
    }
  })

  test('readMacAttribution picks newest promoted dmg within 7 days; off switch / ordinary names', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'loomy-macattr-'))
    try {
      const now = Date.now()
      const write = (name, ageDays) => {
        const p = path.join(root, name)
        fs.writeFileSync(p, '')
        const t = new Date(now - ageDays * 86400_000)
        fs.utimesSync(p, t, t)
      }
      write('Loomy-CH-old_1-VID-ov-1.dmg', 1)
      write('Loomy-CH-new_2-VID-nv-2.dmg', 2)
      write('Loomy-CH-tooold-VID-x.dmg', 30)
      write('Loomy-2.0.2-installer.dmg', 0)
      write('Loomy-CH-new_2-VID-nv-2 (1).dmg', 3)
      expect(readMacAttribution({ downloadsDir: root, env: {}, now })).toEqual({ channel: 'old_1', visitedId: 'ov-1', source: 'mac-downloads' })
      expect(readMacAttribution({ downloadsDir: root, env: { LOOMY_MAC_DOWNLOAD_SCAN: 'off' }, now })).toBeNull()
      const empty = fs.mkdtempSync(path.join(os.tmpdir(), 'loomy-macattr-empty-'))
      try { expect(readMacAttribution({ downloadsDir: empty, env: {}, now })).toBeNull() } finally { fs.rmSync(empty, { recursive: true, force: true }) }
    } finally {
      fs.rmSync(root, { recursive: true, force: true })
    }
  })

  test('readInstallationAttribution dispatch: win32/darwin/other; never throws', () => {
    expect(readInstallationAttribution({ platform: 'linux', env: {} })).toBeNull()
    expect(readInstallationAttribution({ platform: 'darwin', env: { LOOMY_MAC_DOWNLOAD_SCAN: 'off' }, downloadsDir: os.tmpdir() })).toBeNull()
    expect(readInstallationAttribution({ platform: 'win32', env: {}, programData: 'Z:\\no\\such\\ProgramData' })).toBeNull()
  })
})

describe('login request candidate chain with deviceId + attribution + deviceEvidence seed', () => {
  test('order: deviceId+attribution → deviceId → attribution → base → without; success records used flags', async () => {
    const calls = []
    const fetchImpl = async (url, init) => {
      const body = JSON.parse(init.body)
      calls.push({ url, headers: new Headers(init.headers), body })
      if (calls.length === 1) return jsonResponse({ success: false, code: 'INVALID_REQUEST', error: 'both rejected' }, { status: 400 })
      if (calls.length === 2) return jsonResponse({ success: false, code: 'INVALID_REQUEST', error: 'device rejected' }, { status: 400 })
      return jsonResponse(okLogin(rid))
    }
    const result = await startDesktopLogin({
      fetchImpl,
      deviceId: 'desktop-machine-abc',
      attribution: { channel: 'chan_1', visitedId: 'vid-1', source: 'windows-marker' },
      readMachineDeviceId: null,
      readInstallationAttribution: null,
    })
    expect(calls).toHaveLength(3)
    expect(calls[0].body.deviceId).toBe('desktop-machine-abc')
    expect(calls[0].body.channel).toBe('chan_1')
    expect(calls[0].body.visitedId).toBe('vid-1')
    expect(calls[0].body.deviceEvidence).toEqual({ version: 1 })
    expect(calls[1].body.deviceId).toBe('desktop-machine-abc')
    expect(calls[1].body.channel).toBeUndefined()
    expect(calls[2].body.channel).toBe('chan_1')
    expect(calls[2].body.visitedId).toBe('vid-1')
    expect(calls[2].body.deviceId).toBeUndefined()
    expect(result.requestId).toBe(rid)
    expect(result.attributionUsed).toBe(true)
    expect(result.deviceIdUsed).toBe(false)
  })

  test('returns deviceEvidence.requestId seed when version 1, 43 chars and equal to login requestId; otherwise empty', async () => {
    const fetchImpl = async () => jsonResponse(okLogin(rid, { deviceEvidence: { version: 1, requestId: rid } }))
    const result = await startDesktopLogin({ fetchImpl, deviceId: '', attribution: null, readMachineDeviceId: null, readInstallationAttribution: null })
    expect(result.deviceEvidenceRequestId).toBe(rid)
    const fetchImpl2 = async () => jsonResponse(okLogin(rid, { deviceEvidence: { version: 2, requestId: rid } }))
    const result2 = await startDesktopLogin({ fetchImpl: fetchImpl2, deviceId: '', attribution: null, readMachineDeviceId: null, readInstallationAttribution: null })
    expect(result2.deviceEvidenceRequestId).toBe('')
    // requestId 不等于登录 requestId → 不采用（桌面语义）
    const other = 'S'.repeat(43)
    const fetchImpl3 = async () => jsonResponse(okLogin(rid, { deviceEvidence: { version: 1, requestId: other } }))
    const result3 = await startDesktopLogin({ fetchImpl: fetchImpl3, deviceId: '', attribution: null, readMachineDeviceId: null, readInstallationAttribution: null })
    expect(result3.deviceEvidenceRequestId).toBe('')
  })
})

describe('EvidenceManager.acceptLogin (login seed)', () => {
  test('polls result with login requestId/verifier; no requests call, no browser; caches token after delivered', async () => {
    const ID = 'A'.repeat(43)
    const VERIFIER = 'C'.repeat(43)
    const TOKEN = `v2:${'x'.repeat(285)}`
    const COMPLETION = 'D'.repeat(43)
    const ops = []
    let resultCalls = 0
    const fetchImpl = async (url, init = {}) => {
      const op = new URL(url).pathname.split('/').pop()
      ops.push({ op, body: init.body ? JSON.parse(init.body) : null })
      if (op === 'result') {
        resultCalls += 1
        if (resultCalls === 1) return jsonResponse({ success: true, data: { state: 'waiting' } })
        return jsonResponse({ success: true, data: { state: 'delivered', deviceToken: TOKEN, completionToken: COMPLETION, consentVersion: 'tencent-h5-20261125-v2', sdkVersion: '2.10.0-201000-700609B5173DE3D4-20261125143138', remainingMs: 1_600_000 } })
      }
      return jsonResponse({ success: true, data: { ok: true } })
    }
    let opened = 0
    let launched = 0
    const manager = new EvidenceManager({
      fetchImpl, pollMs: 1,
      launchSilent: async () => { launched += 1; return { close() {} } },
      openInteractive: async () => { opened += 1 },
      env: {},
    })
    const auth = { userId: 'user-1', generation: 1, cookie: 'loomy_web_session=test' }
    manager.acceptLogin(auth, { requestId: ID, codeVerifier: VERIFIER })
    for (let i = 0; i < 200 && manager.pending; i++) await new Promise((r) => setTimeout(r, 5))
    expect(manager.headersFor(auth)['X-Loomy-Device-Token']).toBe(TOKEN)
    expect(ops.some((o) => o.op === 'requests')).toBe(false)
    expect(ops.filter((o) => o.op === 'result').length).toBeGreaterThanOrEqual(2)
    expect(ops.find((o) => o.op === 'result').body).toEqual({ requestId: ID, codeVerifier: VERIFIER })
    const complete = ops.find((o) => o.op === 'complete')
    expect(complete.body).toMatchObject({ requestId: ID, completionToken: COMPLETION })
    expect(opened).toBe(0)
    expect(launched).toBe(0)
    // 非法 requestId/verifier 直接忽略
    const before = ops.length
    manager.acceptLogin(auth, { requestId: 'short', codeVerifier: VERIFIER })
    expect(ops.length).toBe(before)
  })
})
