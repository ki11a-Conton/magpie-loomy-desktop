// spoof.mjs 单测（bun:test）：派生一致、持久化、轮换、开关关闭、账号隔离、token 复用边界、指纹与证据目录。
// 运行：在 magpie-loomy-desktop 目录下 `npx --yes bun test spoof.test.mjs`
// 所有用例只读写临时目录（os.tmpdir()/loomy-spoof-test-*），不触碰 ~/.config/magpie、~/.loomy 或网络。
import { describe, test, expect, afterAll } from 'bun:test'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createHash } from 'node:crypto'
import {
  SPOOF_LOGIN_KEY,
  SpoofError,
  adoptSpoofIdentity,
  applySpoofToAuth,
  clearSpoofDeviceToken,
  cleanEvidenceProfileDirs,
  clientHeaderForProfile,
  createSpoofProfile,
  deleteSpoofIdentity,
  deriveMachineDeviceId,
  ensureSpoofProfile,
  evidenceProfileDir,
  fingerprintForProfile,
  generateSpoofDeviceId,
  generateSpoofMachineGuid,
  getSpoofDeviceToken,
  getSpoofEvidenceHeaders,
  injectSpoofDeviceToken,
  isSpoofEnabled,
  listSpoofIdentities,
  newSpoofLoginKey,
  prepareEvidenceProfileDir,
  profileKeyOf,
  readSpoofProfile,
  resetSpoofStore,
  resolveSpoofDeviceId,
  rotateSpoofIdentity,
  spoofChromiumHeaders,
  spoofClientHeader,
  spoofDeviceId,
  spoofedDeviceId,
  spoofedMachineDeviceId,
  spoofFingerprint,
  spoofGeneration,
  spoofIdentityTag,
  spoofLoginMachineDeviceId,
  spoofMachineDeviceId,
  spoofUserAgent,
  userAgentForProfile,
  validateSpoofProfile,
  _internal,
} from './src/spoof.mjs'
import { deriveMachineDeviceId as deriveMachineDeviceIdRef } from './src/machine-id.mjs'
import { desktopUserAgent } from './src/desktop-headers.mjs'
import {
  CLIENT_HEADER,
  CLIENT_VERSION,
  DESKTOP_CHROMIUM_VERSION,
  DESKTOP_ELECTRON_VERSION,
  DEVICE_EVIDENCE_CONSENT_VERSION,
  DEVICE_EVIDENCE_SDK_VERSIONS,
  EVIDENCE_MAX_TTL_MS,
} from './src/constants.mjs'

const tmpDirs = []
function tmpDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'loomy-spoof-test-'))
  tmpDirs.push(dir)
  return dir
}
function on(dir, extra = {}) {
  return { ...extra, dir, env: { LOOMY_SPOOF: '1', ...(extra.env ?? {}) } }
}
function off(dir, extra = {}) {
  return { ...extra, dir, env: { LOOMY_SPOOF: '0', ...(extra.env ?? {}) } }
}
function profileFile(dir, key) {
  return path.join(dir, 'profiles', `${createHash('sha256').update(key, 'utf8').digest('hex')}.json`)
}
function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'))
}
function writeJson(file, value) {
  fs.writeFileSync(file, JSON.stringify(value, null, 2), 'utf8')
}
const TOKEN = `v2:${'A'.repeat(60)}`
const GUID = '12345678-1234-4123-8123-123456789abc'
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
const DEVICE_RE = /^desktop-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

afterAll(() => {
  for (const dir of tmpDirs) {
    try { fs.rmSync(dir, { recursive: true, force: true }) } catch { /* ignore */ }
  }
})

describe('env 开关', () => {
  test('isSpoofEnabled 只认 1/true/yes/on', () => {
    expect(isSpoofEnabled({})).toBe(false)
    expect(isSpoofEnabled({ LOOMY_SPOOF: '' })).toBe(false)
    expect(isSpoofEnabled({ LOOMY_SPOOF: '0' })).toBe(false)
    expect(isSpoofEnabled({ LOOMY_SPOOF: 'false' })).toBe(false)
    expect(isSpoofEnabled({ LOOMY_SPOOF: '1' })).toBe(true)
    expect(isSpoofEnabled({ LOOMY_SPOOF: 'TRUE' })).toBe(true)
    expect(isSpoofEnabled({ LOOMY_SPOOF: ' yes ' })).toBe(true)
    expect(isSpoofEnabled({ LOOMY_SPOOF: 'on' })).toBe(true)
  })

  test('LOOMY_SPOOF=0：所有接线用函数返回空值，且不创建任何文件', () => {
    const dir = tmpDir()
    const opts = off(dir)
    const auth = { userId: 'u1', accountId: 'a1', access: 'sess' }
    expect(resolveSpoofDeviceId(auth, opts)).toBe('')
    expect(spoofedDeviceId(auth, opts.env, { dir })).toBe('')
    expect(spoofDeviceId('u1', opts)).toBe('')
    expect(spoofMachineDeviceId('u1', opts)).toBe('')
    expect(spoofLoginMachineDeviceId(opts)).toBe('')
    expect(spoofedMachineDeviceId(opts.env, { dir })).toBe('')
    expect(spoofGeneration(auth, opts)).toBe(0)
    expect(spoofIdentityTag(auth, opts)).toBe('')
    expect(spoofFingerprint(auth, opts)).toBe(null)
    expect(spoofUserAgent(auth, opts)).toBe('')
    expect(spoofClientHeader(auth, opts)).toBe('')
    expect(spoofChromiumHeaders(auth, {}, opts)).toEqual({})
    expect(prepareEvidenceProfileDir('u1', opts)).toBe('')
    expect(getSpoofDeviceToken('u1', opts)).toBe(null)
    expect(getSpoofEvidenceHeaders(auth, opts)).toEqual({})
    expect(applySpoofToAuth(auth, opts)).toBe(auth)
    expect(fs.existsSync(path.join(dir, 'profiles'))).toBe(false)
    expect(fs.existsSync(path.join(dir, 'evidence-browser'))).toBe(false)
  })

  test('LOOMY_SPOOF=1：返回 per-account 伪造 deviceId 并持久化', () => {
    const dir = tmpDir()
    const opts = on(dir)
    const auth = { userId: 'u1', accountId: 'a1' }
    const id = resolveSpoofDeviceId(auth, opts)
    expect(id).toMatch(DEVICE_RE)
    expect(profileFile(dir, 'u1').length > 0 && fs.existsSync(profileFile(dir, 'u1'))).toBe(true)
    expect(fs.existsSync(profileFile(dir, 'a1'))).toBe(false)
    expect(resolveSpoofDeviceId(auth, opts)).toBe(id)
    expect(spoofDeviceId('u1', opts)).toBe(id)
    expect(spoofGeneration(auth, opts)).toBe(1)
    expect(spoofIdentityTag(auth, opts)).toBe(`spoof:u1:g1:${id}`)
    const overridden = applySpoofToAuth(auth, opts)
    expect(overridden.deviceId).toBe(id)
    expect(overridden.userId).toBe('u1')
    expect(auth.deviceId).toBeUndefined()
  })

  test('spoofedDeviceId(auth, env) 与 spoofedMachineDeviceId(env) 两个约定入口', () => {
    const dir = tmpDir()
    const env = { LOOMY_SPOOF: '1', LOOMY_SPOOF_DIR: dir }
    const auth = { userId: 'u-env', deviceId: 'desktop-00000000-0000-4000-8000-000000000000' }
    const id = spoofedDeviceId(auth, env)
    expect(id).toMatch(DEVICE_RE)
    expect(id).toBe(profileFile(dir, 'u-env') && readJson(profileFile(dir, 'u-env')).deviceId)
    expect(spoofedDeviceId(auth, env)).toBe(id)
    expect(spoofedDeviceId(auth, { LOOMY_SPOOF: '0', LOOMY_SPOOF_DIR: dir })).toBe('')

    const machineId = spoofedMachineDeviceId(env)
    expect(machineId).toMatch(/^desktop-machine-[0-9a-f]{32}$/)
    const loginProfile = readJson(profileFile(dir, SPOOF_LOGIN_KEY))
    expect(loginProfile.machineDeviceId).toBe(machineId)
    expect(machineId).toBe(deriveMachineDeviceId(loginProfile.machineGuid))
    expect(spoofedMachineDeviceId(env)).toBe(machineId)
    // 关闭 / LOOMY_MACHINE_ID_DISABLED=true 时回退真实（返回 ''）
    expect(spoofedMachineDeviceId({ LOOMY_SPOOF: '0', LOOMY_SPOOF_DIR: dir })).toBe('')
    expect(spoofedMachineDeviceId({ LOOMY_SPOOF: '1', LOOMY_SPOOF_DIR: dir, LOOMY_MACHINE_ID_DISABLED: 'true' })).toBe('')
  })

  test('profileKeyOf：spoofKey > userId > accountId > profileId', () => {
    expect(profileKeyOf('abc')).toBe('abc')
    expect(profileKeyOf(42)).toBe('42')
    expect(profileKeyOf({ userId: 'u', accountId: 'a' })).toBe('u')
    expect(profileKeyOf({ accountId: 'a', profileId: 'p' })).toBe('a')
    expect(profileKeyOf({ profileId: 'p' })).toBe('p')
    expect(profileKeyOf({ spoofKey: 'slot', userId: 'u' })).toBe('slot')
    expect(profileKeyOf({})).toBe('')
    expect(profileKeyOf(null)).toBe('')
  })

  test('env 目录解析：LOOMY_SPOOF_DIR > LOOMY_DESKTOP_DATA/spoof，不写真实目录', () => {
    const a = tmpDir()
    const envA = { LOOMY_SPOOF: '1', LOOMY_SPOOF_DIR: a }
    expect(_internal.resolveSpoofRoot({ env: envA })).toBe(path.resolve(a))
    expect(spoofedDeviceId({ userId: 'env-a' }, envA)).toMatch(DEVICE_RE)
    expect(fs.existsSync(path.join(a, 'profiles'))).toBe(true)

    const b = tmpDir()
    const envB = { LOOMY_SPOOF: '1', LOOMY_DESKTOP_DATA: b }
    expect(_internal.resolveSpoofRoot({ env: envB })).toBe(path.join(path.resolve(b), 'spoof'))
    expect(spoofedDeviceId({ userId: 'env-b' }, envB)).toMatch(DEVICE_RE)
    expect(fs.existsSync(path.join(b, 'spoof', 'profiles'))).toBe(true)
  })
})

describe('machineDeviceId 派生算法与 profile 校验', () => {
  test('与 machine-id.mjs 算法一致、与桌面端公式一致', () => {
    const expected = `desktop-machine-${createHash('sha256').update(`loomy-device:${GUID}`).digest('hex').slice(0, 32)}`
    expect(deriveMachineDeviceId(GUID)).toBe(expected)
    expect(deriveMachineDeviceId(GUID)).toBe(deriveMachineDeviceIdRef(GUID))
    expect(deriveMachineDeviceId(GUID.toUpperCase())).toBe(expected)
    expect(deriveMachineDeviceId(' not-a-guid ')).toBe('')
    expect(deriveMachineDeviceId('')).toBe('')
    expect(deriveMachineDeviceId(null)).toBe('')
  })

  test('createSpoofProfile：machineGuid + 同算法 machineDeviceId + desktop-<uuid>', () => {
    const profile = createSpoofProfile('alice', { machineGuid: GUID })
    expect(profile.version).toBe(1)
    expect(profile.profileId).toBe('alice')
    expect(profile.machineGuid).toBe(GUID)
    expect(profile.machineDeviceId).toBe(deriveMachineDeviceId(GUID))
    expect(profile.machineGuid).toMatch(UUID_RE)
    expect(profile.deviceId).toMatch(DEVICE_RE)
    expect(profile.generation).toBe(1)
    expect(profile.rotationCount).toBe(0)
    expect(profile.rotatedAt).toBe(null)
    expect(profile.deviceToken).toBe(null)
    expect(profile.appVersion).toBe(CLIENT_VERSION)
    expect(profile.chromiumVersion).toBe(DESKTOP_CHROMIUM_VERSION)
    expect(profile.electronVersion).toBe(DESKTOP_ELECTRON_VERSION)
    expect(profile.platform).toBe(process.platform)
    expect(profile.acceptLanguage).toBe('zh-CN')
    expect(validateSpoofProfile(profile, 'alice')).toEqual({ ok: true, errors: [] })
  })

  test('generateSpoofMachineGuid/generateSpoofDeviceId 随机且格式正确', () => {
    const a = generateSpoofMachineGuid()
    const b = generateSpoofMachineGuid()
    expect(a).toMatch(UUID_RE)
    expect(b).toMatch(UUID_RE)
    expect(a).not.toBe(b)
    const d1 = generateSpoofDeviceId()
    const d2 = generateSpoofDeviceId()
    expect(d1).toMatch(DEVICE_RE)
    expect(d2).toMatch(DEVICE_RE)
    expect(d1).not.toBe(d2)
  })

  test('显式覆盖 machineGuid/deviceId；非法覆盖抛 SpoofError', () => {
    const did = 'desktop-00000000-0000-4000-8000-000000000000'
    const p = createSpoofProfile('k', { machineGuid: GUID, deviceId: did })
    expect(p.deviceId).toBe(did)
    expect(p.machineDeviceId).toBe(deriveMachineDeviceId(GUID))
    expect(() => createSpoofProfile('k', { machineGuid: 'nope' })).toThrow(SpoofError)
    try { createSpoofProfile('k', { machineGuid: 'nope' }) } catch (e) { expect(e.code).toBe('SPOOF_INVALID_MACHINE_GUID') }
    try { createSpoofProfile('k', { deviceId: 'desktop-not-uuid' }) } catch (e) { expect(e.code).toBe('SPOOF_INVALID_DEVICE_ID') }
    expect(() => createSpoofProfile('')).toThrow(SpoofError)
  })

  test('validateSpoofProfile 能发现派生不一致/字段损坏', () => {
    const p = createSpoofProfile('alice', { machineGuid: GUID })
    expect(validateSpoofProfile(p).ok).toBe(true)
    expect(validateSpoofProfile({ ...p, machineDeviceId: 'desktop-machine-00000000000000000000000000000000' }).errors).toContain('machineDeviceId')
    expect(validateSpoofProfile(p, 'bob').errors).toContain('profileId-mismatch')
    expect(validateSpoofProfile({ ...p, version: 2 }).errors).toContain('version')
    expect(validateSpoofProfile({ ...p, deviceId: 'desktop-bad' }).errors).toContain('deviceId')
    expect(validateSpoofProfile({ ...p, platform: 'beos' }).errors).toContain('platform')
    expect(validateSpoofProfile({ ...p, generation: 0 }).errors).toContain('generation')
    expect(validateSpoofProfile(null).ok).toBe(false)
  })
})

describe('持久化与账号隔离', () => {
  test('ensure 落盘、read 复读、再次 ensure 不重新生成', () => {
    const dir = tmpDir()
    const opts = on(dir)
    const first = ensureSpoofProfile('alice', opts)
    const file = profileFile(dir, 'alice')
    expect(fs.existsSync(file)).toBe(true)
    const onDisk = readJson(file)
    expect(onDisk.deviceId).toBe(first.deviceId)
    expect(onDisk.machineDeviceId).toBe(first.machineDeviceId)
    expect(onDisk.machineGuid).toBe(first.machineGuid)
    expect(readSpoofProfile('alice', opts)).toEqual(first)
    const second = ensureSpoofProfile('alice', opts)
    expect(second.deviceId).toBe(first.deviceId)
    expect(second.machineGuid).toBe(first.machineGuid)
    expect(second.machineDeviceId).toBe(first.machineDeviceId)
    const list = listSpoofIdentities(opts)
    expect(list).toHaveLength(1)
    expect(list[0].profileId).toBe('alice')
    expect(list[0].deviceId).toBe(first.deviceId)
    expect(list[0].hasDeviceToken).toBe(false)
  })

  test('两个账号身份独立；一个账号的读写不影响另一个', () => {
    const dir = tmpDir()
    const opts = on(dir)
    const alice = ensureSpoofProfile('alice', opts)
    const bob = ensureSpoofProfile('bob', opts)
    expect(alice.deviceId).not.toBe(bob.deviceId)
    expect(alice.machineGuid).not.toBe(bob.machineGuid)
    expect(alice.machineDeviceId).not.toBe(bob.machineDeviceId)
    const rotated = rotateSpoofIdentity('alice', opts)
    expect(rotated.deviceId).not.toBe(alice.deviceId)
    const bobAgain = readSpoofProfile('bob', opts)
    expect(bobAgain.deviceId).toBe(bob.deviceId)
    expect(bobAgain.machineGuid).toBe(bob.machineGuid)
    const list = listSpoofIdentities(opts).map((x) => x.profileId)
    expect(list).toEqual(['alice', 'bob'])
  })

  test('损坏或被篡改的 profile：read 返回 null，ensure 重新生成合法身份', () => {
    const dir = tmpDir()
    const opts = on(dir)
    const original = ensureSpoofProfile('alice', opts)
    fs.writeFileSync(profileFile(dir, 'alice'), '{broken', 'utf8')
    expect(readSpoofProfile('alice', opts)).toBe(null)
    const healed = ensureSpoofProfile('alice', opts)
    expect(validateSpoofProfile(healed, 'alice').ok).toBe(true)
    expect(healed.deviceId).not.toBe(original.deviceId)

    // 篡改 machineDeviceId（不再与 machineGuid 匹配）→ 视作损坏
    const data = readJson(profileFile(dir, 'alice'))
    data.machineDeviceId = 'desktop-machine-ffffffffffffffffffffffffffffffff'
    writeJson(profileFile(dir, 'alice'), data)
    expect(readSpoofProfile('alice', opts)).toBe(null)
    expect(ensureSpoofProfile('alice', opts).machineDeviceId).not.toBe(data.machineDeviceId)
    // 校验失败的旧文件不会进入列表
    const rawBad = readJson(profileFile(dir, 'alice'))
    rawBad.machineDeviceId = 'desktop-machine-ffffffffffffffffffffffffffffffff'
    writeJson(profileFile(dir, 'alice'), rawBad)
    expect(listSpoofIdentities(opts)).toEqual([])
  })

  test('deleteSpoofIdentity 只删指定账号', () => {
    const dir = tmpDir()
    const opts = on(dir)
    ensureSpoofProfile('alice', opts)
    ensureSpoofProfile('bob', opts)
    expect(deleteSpoofIdentity('alice', opts)).toBe(true)
    expect(readSpoofProfile('alice', opts)).toBe(null)
    expect(readSpoofProfile('bob', opts)).not.toBe(null)
    expect(deleteSpoofIdentity('alice', opts)).toBe(false)
  })
})

describe('轮换身份', () => {
  test('rotate：换 machineGuid/machineDeviceId/deviceId，generation+1，清 token 与旧证据目录', () => {
    const dir = tmpDir()
    const opts = on(dir)
    const before = ensureSpoofProfile('alice', opts)
    injectSpoofDeviceToken('alice', { deviceToken: TOKEN, remainingMs: 600_000 }, opts)
    const oldEvidence = prepareEvidenceProfileDir('alice', opts)
    expect(fs.existsSync(oldEvidence)).toBe(true)

    const after = rotateSpoofIdentity('alice', opts)
    expect(after.generation).toBe(2)
    expect(after.rotationCount).toBe(1)
    expect(after.deviceId).not.toBe(before.deviceId)
    expect(after.machineGuid).not.toBe(before.machineGuid)
    expect(after.machineDeviceId).not.toBe(before.machineDeviceId)
    expect(after.machineDeviceId).toBe(deriveMachineDeviceId(after.machineGuid))
    expect(after.createdAt).toBe(before.createdAt)
    expect(typeof after.rotatedAt).toBe('string')
    expect(after.deviceToken).toBe(null)
    expect(getSpoofDeviceToken('alice', opts)).toBe(null)
    expect(getSpoofEvidenceHeaders('alice', opts)).toEqual({})
    expect(fs.existsSync(oldEvidence)).toBe(false)
    const newEvidence = prepareEvidenceProfileDir('alice', opts)
    expect(newEvidence).not.toBe(oldEvidence)
    expect(newEvidence.endsWith('-g2')).toBe(true)
    expect(evidenceProfileDir('alice', opts)).toBe(newEvidence)
    // 第二次轮换
    const third = rotateSpoofIdentity('alice', opts)
    expect(third.generation).toBe(3)
    expect(third.rotationCount).toBe(2)
    expect(third.deviceId).not.toBe(after.deviceId)
    // 持久化生效
    expect(readSpoofProfile('alice', opts).generation).toBe(3)
  })

  test('rotate 不存在的身份：直接创建 generation=1、rotationCount=1', () => {
    const dir = tmpDir()
    const p = rotateSpoofIdentity('ghost', on(dir))
    expect(p.generation).toBe(1)
    expect(p.rotationCount).toBe(1)
    expect(p.machineDeviceId).toBe(deriveMachineDeviceId(p.machineGuid))
  })
})

describe('登录槽与 adopt / spoofKey', () => {
  test('登录槽身份：machineDeviceId 持久化且与 profile 派生一致', () => {
    const dir = tmpDir()
    const env = { LOOMY_SPOOF: '1', LOOMY_SPOOF_DIR: dir }
    const loginKey = newSpoofLoginKey()
    expect(loginKey).toMatch(/^login-[0-9a-f-]{36}$/)
    const first = spoofLoginMachineDeviceId({ dir, env: { LOOMY_SPOOF: '1' }, loginKey })
    const second = spoofLoginMachineDeviceId({ dir, env: { LOOMY_SPOOF: '1' }, loginKey })
    expect(first).toBe(second)
    expect(first).toMatch(/^desktop-machine-[0-9a-f]{32}$/)
    const profile = readSpoofProfile(loginKey, { dir, env })
    expect(profile.machineDeviceId).toBe(first)
    expect(first).toBe(deriveMachineDeviceId(profile.machineGuid))
    expect(spoofedMachineDeviceId(env, { loginKey })).toBe(first)

    // env LOOMY_SPOOF_LOGIN_KEY 覆盖默认 key
    const env2 = { LOOMY_SPOOF: '1', LOOMY_SPOOF_DIR: dir, LOOMY_SPOOF_LOGIN_KEY: 'slot-env' }
    const envMachine = spoofedMachineDeviceId(env2)
    expect(readSpoofProfile('slot-env', { dir, env: env2 }).machineDeviceId).toBe(envMachine)
    expect(envMachine).not.toBe(first)
  })

  test('adoptSpoofIdentity：登录槽 → 账号复制同一套 machine/device 身份，token 不复制', () => {
    const dir = tmpDir()
    const opts = on(dir)
    const loginKey = newSpoofLoginKey()
    const mid = spoofLoginMachineDeviceId({ dir, env: opts.env, loginKey })
    injectSpoofDeviceToken(loginKey, { deviceToken: TOKEN, remainingMs: 600_000 }, opts)
    const source = readSpoofProfile(loginKey, opts)
    const adopted = adoptSpoofIdentity(loginKey, 'user-1', opts)
    expect(adopted.profileId).toBe('user-1')
    expect(adopted.machineGuid).toBe(source.machineGuid)
    expect(adopted.machineDeviceId).toBe(source.machineDeviceId)
    expect(adopted.machineDeviceId).toBe(mid)
    expect(adopted.deviceId).toBe(source.deviceId)
    expect(adopted.generation).toBe(1)
    expect(adopted.deviceToken).toBe(null)
    // 账号态接线拿到的 deviceId 与 adopted 一致
    expect(spoofedDeviceId({ userId: 'user-1' }, opts.env, { dir })).toBe(adopted.deviceId)
    // source 保留
    expect(readSpoofProfile(loginKey, opts).machineGuid).toBe(source.machineGuid)

    // 已存在的 target 不被覆盖
    const rotated = rotateSpoofIdentity('user-1', opts)
    const again = adoptSpoofIdentity(loginKey, 'user-1', opts)
    expect(again.deviceId).toBe(rotated.deviceId)
    expect(again.generation).toBe(2)

    // consumeSource 删除 source
    const loginKey2 = newSpoofLoginKey()
    spoofLoginMachineDeviceId({ dir, env: opts.env, loginKey: loginKey2 })
    const adopted2 = adoptSpoofIdentity(loginKey2, 'user-2', { ...opts, consumeSource: true })
    expect(adopted2.profileId).toBe('user-2')
    expect(readSpoofProfile(loginKey2, opts)).toBe(null)
  })

  test('auth.spoofKey 优先于 userId：同一账号槽使用同一 profile', () => {
    const dir = tmpDir()
    const opts = on(dir)
    const slot = ensureSpoofProfile('slot-A', opts)
    const auth = { spoofKey: 'slot-A', userId: 'uid-9', accountId: 'acc-9' }
    expect(resolveSpoofDeviceId(auth, opts)).toBe(slot.deviceId)
    expect(spoofedDeviceId(auth, opts.env, { dir })).toBe(slot.deviceId)
    expect(profileFile(dir, 'uid-9') && fs.existsSync(profileFile(dir, 'uid-9'))).toBe(false)
    const uidProfile = ensureSpoofProfile('uid-9', opts)
    expect(slot.deviceId).not.toBe(uidProfile.deviceId)
  })
})

describe('LOOMY_SPOOF_RESET', () => {
  test('LOOMY_SPOOF_RESET=1：清空所有身份与证据目录，且每进程只执行一次', () => {
    const dir = tmpDir()
    const opts = on(dir)
    ensureSpoofProfile('alice', opts)
    ensureSpoofProfile('bob', opts)
    const ev = prepareEvidenceProfileDir('alice', opts)
    expect(fs.existsSync(ev)).toBe(true)

    const resetOpts = on(dir, { env: { LOOMY_SPOOF_RESET: '1' } })
    expect(listSpoofIdentities(resetOpts)).toEqual([])
    expect(fs.existsSync(profileFile(dir, 'alice'))).toBe(false)
    expect(fs.existsSync(profileFile(dir, 'bob'))).toBe(false)
    expect(fs.existsSync(ev)).toBe(false)

    // 标记已生效：同一进程内再次 ensure 不会被反复清空
    const carol = ensureSpoofProfile('carol', resetOpts)
    expect(ensureSpoofProfile('carol', resetOpts).deviceId).toBe(carol.deviceId)
    expect(readSpoofProfile('carol', resetOpts).deviceId).toBe(carol.deviceId)
    expect(listSpoofIdentities(resetOpts).map((x) => x.profileId)).toEqual(['carol'])

    // 手动 re-arm 后再次 list 会再清一次
    _internal.resetEnvResetState()
    expect(listSpoofIdentities(resetOpts)).toEqual([])
  })

  test('LOOMY_SPOOF_RESET=<userId>：只清指定身份', () => {
    const dir = tmpDir()
    const opts = on(dir)
    ensureSpoofProfile('alice', opts)
    ensureSpoofProfile('bob', opts)
    const evAlice = prepareEvidenceProfileDir('alice', opts)
    const evBob = prepareEvidenceProfileDir('bob', opts)
    const resetOpts = on(dir, { env: { LOOMY_SPOOF_RESET: 'alice' } })
    const remaining = listSpoofIdentities(resetOpts)
    expect(remaining.map((x) => x.profileId)).toEqual(['bob'])
    expect(readSpoofProfile('alice', resetOpts)).toBe(null)
    expect(fs.existsSync(evAlice)).toBe(false)
    expect(fs.existsSync(evBob)).toBe(true)
    expect(readSpoofProfile('bob', resetOpts)).not.toBe(null)
  })

  test('resetSpoofStore 显式清空', () => {
    const dir = tmpDir()
    const opts = on(dir)
    ensureSpoofProfile('alice', opts)
    ensureSpoofProfile('bob', opts)
    prepareEvidenceProfileDir('alice', opts)
    const result = resetSpoofStore({ dir, env: opts.env })
    expect(result.removedProfiles).toBe(2)
    expect(listSpoofIdentities(opts)).toEqual([])
    expect(fs.existsSync(path.join(dir, 'profiles'))).toBe(false)
    expect(fs.existsSync(path.join(dir, 'evidence-browser'))).toBe(false)
  })
})

describe('deviceToken 注入 / 复用边界', () => {
  const NOW = 1_700_000_000_000
  test('注入 remainingMs → 读取、证据头、TTL 上限', () => {
    const dir = tmpDir()
    const opts = on(dir, { now: NOW })
    const rec = injectSpoofDeviceToken('alice', { deviceToken: TOKEN, remainingMs: 600_000 }, opts)
    expect(rec.deviceToken).toBe(TOKEN)
    expect(rec.expiresAt).toBe(NOW + 600_000)
    expect(rec.consentVersion).toBe(DEVICE_EVIDENCE_CONSENT_VERSION)
    expect(rec.sdkVersion).toBe(DEVICE_EVIDENCE_SDK_VERSIONS[0])
    expect(rec.deviceId).toMatch(DEVICE_RE)
    expect(rec.generation).toBe(1)
    expect(rec.injectedAt).toBe(new Date(NOW).toISOString())
    const profile = readSpoofProfile('alice', opts)
    expect(profile.deviceToken.deviceToken).toBe(TOKEN)

    const got = getSpoofDeviceToken('alice', opts)
    expect(got.deviceToken).toBe(TOKEN)
    expect(got.remainingMs).toBe(600_000)
    expect(got.profileId).toBe('alice')
    expect(got.deviceId).toBe(rec.deviceId)
    expect(getSpoofEvidenceHeaders('alice', opts)).toEqual({
      'X-Loomy-Device-Token': TOKEN,
      'X-Loomy-Risk-Authorized': 'true',
    })
    expect(getSpoofEvidenceHeaders({ userId: 'alice' }, opts)).toEqual(getSpoofEvidenceHeaders('alice', opts))
    expect(getSpoofEvidenceHeaders({ spoofKey: 'alice', userId: 'other' }, opts)).toEqual(getSpoofEvidenceHeaders('alice', opts))

    // TTL 上限 1680s
    const capped = injectSpoofDeviceToken('bob', { deviceToken: TOKEN, remainingMs: 9_999_999_999 }, opts)
    expect(capped.expiresAt).toBe(NOW + EVIDENCE_MAX_TTL_MS)
    expect(getSpoofDeviceToken('bob', opts).remainingMs).toBe(EVIDENCE_MAX_TTL_MS)
  })

  test('expiresAt 输入与过期判定（含 1s 边界）', () => {
    const dir = tmpDir()
    const opts = on(dir, { now: NOW })
    const rec = injectSpoofDeviceToken('alice', { token: TOKEN, expiresAt: NOW + 120_000 }, opts)
    expect(rec.expiresAt).toBe(NOW + 120_000)
    expect(getSpoofDeviceToken('alice', { ...opts, now: NOW + 119_999 }).remainingMs).toBe(1)
    expect(getSpoofDeviceToken('alice', { ...opts, now: NOW + 120_000 })).toBe(null)
    expect(getSpoofEvidenceHeaders('alice', { ...opts, now: NOW + 120_000 })).toEqual({})
    // 超过上限的 expiresAt 被截到 now + 1680s
    const far = injectSpoofDeviceToken('bob', { deviceToken: TOKEN, expiresAt: NOW + 10 * EVIDENCE_MAX_TTL_MS }, opts)
    expect(far.expiresAt).toBe(NOW + EVIDENCE_MAX_TTL_MS)
  })

  test('非法输入被拒绝并给出稳定错误码', () => {
    const dir = tmpDir()
    const opts = on(dir, { now: NOW })
    const expectCode = (fn, code) => {
      let caught = null
      try { fn() } catch (error) { caught = error }
      expect(caught).toBeInstanceOf(SpoofError)
      expect(caught.code).toBe(code)
    }
    expectCode(() => injectSpoofDeviceToken('alice', { deviceToken: TOKEN }, opts), 'SPOOF_TOKEN_TTL_REQUIRED')
    expectCode(() => injectSpoofDeviceToken('alice', { deviceToken: TOKEN, remainingMs: 0 }, opts), 'SPOOF_TOKEN_EXPIRED')
    expectCode(() => injectSpoofDeviceToken('alice', { deviceToken: TOKEN, remainingMs: -5 }, opts), 'SPOOF_TOKEN_EXPIRED')
    expectCode(() => injectSpoofDeviceToken('alice', { deviceToken: TOKEN, expiresAt: NOW }, opts), 'SPOOF_TOKEN_EXPIRED')
    expectCode(() => injectSpoofDeviceToken('alice', { deviceToken: '', remainingMs: 1000 }, opts), 'SPOOF_TOKEN_INVALID')
    expectCode(() => injectSpoofDeviceToken('alice', { deviceToken: 'has space', remainingMs: 1000 }, opts), 'SPOOF_TOKEN_INVALID')
    expectCode(() => injectSpoofDeviceToken('alice', { deviceToken: 'line\nbreak', remainingMs: 1000 }, opts), 'SPOOF_TOKEN_INVALID')
    expectCode(() => injectSpoofDeviceToken('alice', { deviceToken: 'x'.repeat(16385), remainingMs: 1000 }, opts), 'SPOOF_TOKEN_INVALID')
    expectCode(() => injectSpoofDeviceToken('alice', 12345, opts), 'SPOOF_TOKEN_INVALID')
    expectCode(() => injectSpoofDeviceToken('alice', { deviceToken: TOKEN, remainingMs: 1000, consentVersion: 'old-version' }, opts), 'SPOOF_TOKEN_CONSENT_INVALID')
    expectCode(() => injectSpoofDeviceToken('alice', { deviceToken: TOKEN, remainingMs: 1000, sdkVersion: '0.0.0' }, opts), 'SPOOF_TOKEN_SDK_INVALID')
    expectCode(() => injectSpoofDeviceToken('', { deviceToken: TOKEN, remainingMs: 1000 }, opts), 'SPOOF_PROFILE_ID_REQUIRED')
    // 非法注入在参数校验阶段就失败，不落盘、不创建 profile
    expect(readSpoofProfile('alice', opts)).toBe(null)
    expect(fs.existsSync(profileFile(dir, 'alice'))).toBe(false)
    expect(getSpoofDeviceToken('alice', opts)).toBe(null)
  })

  test('跨账号隔离 + 开关关闭时不返回 token', () => {
    const dir = tmpDir()
    const opts = on(dir, { now: NOW })
    injectSpoofDeviceToken('alice', { deviceToken: TOKEN, remainingMs: 600_000 }, opts)
    expect(getSpoofDeviceToken('bob', opts)).toBe(null)
    expect(getSpoofEvidenceHeaders('bob', opts)).toEqual({})
    expect(getSpoofDeviceToken('alice', on(dir, { now: NOW, env: { LOOMY_SPOOF: '0' } }))).toBe(null)
    expect(getSpoofEvidenceHeaders('alice', off(dir, { now: NOW }))).toEqual({})
  })

  test('轮换后旧 token 失效；clearSpoofDeviceToken 清除；可重新注入', () => {
    const dir = tmpDir()
    const opts = on(dir, { now: NOW })
    injectSpoofDeviceToken('alice', { deviceToken: TOKEN, remainingMs: 600_000 }, opts)
    const rotated = rotateSpoofIdentity('alice', opts)
    expect(getSpoofDeviceToken('alice', opts)).toBe(null)
    expect(getSpoofEvidenceHeaders('alice', opts)).toEqual({})
    expect(clearSpoofDeviceToken('alice', opts)).toBe(false)
    const rec = injectSpoofDeviceToken('alice', { deviceToken: `${TOKEN}B`, remainingMs: 300_000 }, opts)
    expect(rec.generation).toBe(rotated.generation)
    expect(rec.deviceId).toBe(rotated.deviceId)
    expect(getSpoofDeviceToken('alice', opts).deviceToken).toBe(`${TOKEN}B`)
    expect(clearSpoofDeviceToken('alice', opts)).toBe(true)
    expect(getSpoofDeviceToken('alice', opts)).toBe(null)
    expect(readSpoofProfile('alice', opts).deviceToken).toBe(null)
  })

  test('篡改 token 的 generation/deviceId 后读取返回 null（绑定校验）', () => {
    const dir = tmpDir()
    const opts = on(dir, { now: NOW })
    injectSpoofDeviceToken('alice', { deviceToken: TOKEN, remainingMs: 600_000 }, opts)
    const file = profileFile(dir, 'alice')
    const genTampered = readJson(file)
    genTampered.deviceToken.generation = 999
    writeJson(file, genTampered)
    expect(getSpoofDeviceToken('alice', opts)).toBe(null)

    injectSpoofDeviceToken('alice', { deviceToken: TOKEN, remainingMs: 600_000 }, opts)
    const devTampered = readJson(file)
    devTampered.deviceToken.deviceId = 'desktop-00000000-0000-4000-8000-000000000000'
    writeJson(file, devTampered)
    expect(getSpoofDeviceToken('alice', opts)).toBe(null)

    injectSpoofDeviceToken('alice', { deviceToken: TOKEN, remainingMs: 600_000 }, opts)
    const badToken = readJson(file)
    badToken.deviceToken.deviceToken = 'bad token with space'
    writeJson(file, badToken)
    expect(getSpoofDeviceToken('alice', opts)).toBe(null)
  })
})

describe('UA / 指纹一致性', () => {
  test('默认 profile 的 UA / X-Loomy-Client 与现有 desktop-headers 一致', () => {
    const dir = tmpDir()
    const opts = on(dir)
    expect(spoofUserAgent('alice', opts)).toBe(desktopUserAgent())
    expect(spoofClientHeader('alice', opts)).toBe(CLIENT_HEADER)
    const fp = spoofFingerprint('alice', opts)
    expect(fp.userAgent).toBe(desktopUserAgent())
    expect(fp.userAgent).toContain(`Loomy/${CLIENT_VERSION}`)
    expect(fp.userAgent).toContain(`Chrome/${DESKTOP_CHROMIUM_VERSION}`)
    expect(fp.userAgent).toContain(`Electron/${DESKTOP_ELECTRON_VERSION}`)
    expect(fp.clientHeader).toBe(`loomy-desktop/${CLIENT_VERSION}`)
    expect(fp.deviceId).toMatch(DEVICE_RE)
    expect(fp.machineDeviceId).toBe(deriveMachineDeviceId(ensureSpoofProfile('alice', opts).machineGuid))
    expect(fp.acceptLanguage).toBe('zh-CN')
    // 纯函数与 profile 一致
    const profile = ensureSpoofProfile('alice', opts)
    expect(fingerprintForProfile(profile)).toEqual(fp)
    expect(userAgentForProfile(profile)).toBe(fp.userAgent)
    expect(clientHeaderForProfile(profile)).toBe(fp.clientHeader)
  })

  test('env 可覆盖版本/平台/语言，且 UA、Client 头、浏览器头内部一致', () => {
    const dir = tmpDir()
    const env = {
      LOOMY_SPOOF: '1',
      LOOMY_SPOOF_APP_VERSION: '2.0.3',
      LOOMY_SPOOF_CHROMIUM_VERSION: '145.0.7000.1',
      LOOMY_SPOOF_ELECTRON_VERSION: '41.0.0',
      LOOMY_SPOOF_PLATFORM: 'darwin',
      LOOMY_SPOOF_LANG: 'en-US',
    }
    const opts = { dir, env }
    const fp = spoofFingerprint('mac-user', opts)
    expect(fp.platform).toBe('darwin')
    expect(fp.appVersion).toBe('2.0.3')
    expect(fp.clientHeader).toBe('loomy-desktop/2.0.3')
    expect(fp.userAgent).toBe(
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Loomy/2.0.3 Chrome/145.0.7000.1 Electron/41.0.0 Safari/537.36',
    )
    const headers = spoofChromiumHeaders('mac-user', { Origin: 'https://loomy.xunfei.cn' }, opts)
    expect(headers).toEqual({
      'User-Agent': fp.userAgent,
      'Accept-Encoding': 'gzip, deflate, br, zstd',
      'Accept-Language': 'en-US',
      'Sec-Fetch-Site': 'none',
      'Sec-Fetch-Mode': 'no-cors',
      'Sec-Fetch-Dest': 'empty',
      Origin: 'https://loomy.xunfei.cn',
    })
    expect(headers['User-Agent']).toBe(spoofUserAgent('mac-user', opts))
    expect(spoofClientHeader('mac-user', opts)).toBe(fp.clientHeader)
  })

  test('非法版本 env 回退默认值；linux 平台 UA；auth 对象同样可用', () => {
    const dir = tmpDir()
    const opts = on(dir, {
      env: {
        LOOMY_SPOOF_APP_VERSION: 'not-a-version',
        LOOMY_SPOOF_CHROMIUM_VERSION: 'bad',
        LOOMY_SPOOF_ELECTRON_VERSION: '',
        LOOMY_SPOOF_PLATFORM: 'linux',
      },
    })
    const fp = spoofFingerprint({ userId: 'linux-user' }, opts)
    expect(fp.appVersion).toBe(CLIENT_VERSION)
    expect(fp.chromiumVersion).toBe(DESKTOP_CHROMIUM_VERSION)
    expect(fp.electronVersion).toBe(DESKTOP_ELECTRON_VERSION)
    expect(fp.platform).toBe('linux')
    expect(fp.userAgent).toContain('X11; Linux x86_64')
    expect(fp.userAgent).toBe(spoofUserAgent('linux-user', opts))
  })

  test('spoofChromiumHeaders 关闭时返回 {}，extra 不生效（由调用方走原 chromiumHeaders）', () => {
    const dir = tmpDir()
    expect(spoofChromiumHeaders('u', { Origin: 'x' }, off(dir))).toEqual({})
  })
})

describe('证据浏览器 profile 隔离', () => {
  test('prepareEvidenceProfileDir 每身份独立、同身份稳定、按 generation 分目录', () => {
    const dir = tmpDir()
    const opts = on(dir)
    const aliceDir = prepareEvidenceProfileDir('alice', opts)
    expect(fs.existsSync(aliceDir)).toBe(true)
    expect(fs.statSync(aliceDir).isDirectory()).toBe(true)
    expect(aliceDir.startsWith(path.join(dir, 'evidence-browser'))).toBe(true)
    expect(aliceDir.endsWith('-g1')).toBe(true)
    expect(prepareEvidenceProfileDir('alice', opts)).toBe(aliceDir)
    expect(evidenceProfileDir('alice', opts)).toBe(aliceDir)
    const bobDir = prepareEvidenceProfileDir('bob', opts)
    expect(bobDir).not.toBe(aliceDir)
    expect(fs.existsSync(bobDir)).toBe(true)
    // 与插件主浏览器 profile 目录（browser-profile）不重叠
    expect(aliceDir.startsWith(path.join(dir, 'browser-profile'))).toBe(false)
    // 不是每次临时目录：两次路径相同，重复调用不会 mkdtemp 新目录
    expect(fs.readdirSync(path.join(dir, 'evidence-browser')).length).toBe(2)
  })

  test('开关关闭时不创建目录；evidenceProfileDir 纯路径不落盘', () => {
    const dir = tmpDir()
    expect(prepareEvidenceProfileDir('alice', off(dir))).toBe('')
    expect(fs.existsSync(path.join(dir, 'evidence-browser'))).toBe(false)
    const pure = evidenceProfileDir('unknown', on(dir))
    expect(pure.endsWith('-g0')).toBe(true)
    expect(fs.existsSync(pure)).toBe(false)
    expect(fs.existsSync(path.join(dir, 'profiles'))).toBe(false)
  })

  test('cleanEvidenceProfileDirs 清理该身份全部 generation 目录，不影响他人', () => {
    const dir = tmpDir()
    const opts = on(dir)
    prepareEvidenceProfileDir('alice', opts)
    rotateSpoofIdentity('alice', opts)
    prepareEvidenceProfileDir('alice', opts)
    prepareEvidenceProfileDir('bob', opts)
    const bobFileBefore = readSpoofProfile('bob', opts).deviceId
    const removed = cleanEvidenceProfileDirs('alice', opts)
    expect(removed).toBeGreaterThanOrEqual(1)
    expect(fs.readdirSync(path.join(dir, 'evidence-browser')).filter((n) => n.startsWith(_internal.hashKey('alice').slice(0, 16)))).toEqual([])
    expect(fs.existsSync(evidenceProfileDir('bob', opts))).toBe(true)
    expect(readSpoofProfile('bob', opts).deviceId).toBe(bobFileBefore)
  })
})

describe('证据/指纹 helper 关闭开关时不产生副作用', () => {
  test('关闭时 prepare/evidence 目录/tag 均不影响已存在的 spoof 文件', () => {
    const dir = tmpDir()
    const opts = on(dir)
    const p = ensureSpoofProfile('alice', opts)
    const offOpts = off(dir)
    expect(evidenceProfileDir('alice', offOpts)).toBe(path.join(dir, 'evidence-browser', `${_internal.hashKey('alice').slice(0, 16)}-g1`))
    expect(spoofGeneration({ userId: 'alice' }, offOpts)).toBe(0)
    expect(spoofIdentityTag({ userId: 'alice' }, offOpts)).toBe('')
    expect(getSpoofEvidenceHeaders('alice', offOpts)).toEqual({})
    expect(readSpoofProfile('alice', opts).deviceId).toBe(p.deviceId)
  })
})
