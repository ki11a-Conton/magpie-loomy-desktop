import { describe, expect, test } from 'bun:test'
import { EventEmitter } from 'node:events'
import { createGeetestSolver, _internal as solverInternal } from './src/geetest-solver.mjs'
import { createPointsService } from './src/points.mjs'
import { LoomyApiError } from './src/errors.mjs'
import { REWARD_VERIFICATION_REQUIRED } from './src/constants.mjs'
import { beijingDateString } from './src/util.mjs'

const MATERIALS = { lot_number: 'lot-1', captcha_output: 'out-1', pass_token: 'pass-1', gen_time: '1798478600' }

function fakeChild({ stdout = '', stderr = '', code = 0, error = null } = {}) {
  const child = new EventEmitter()
  child.stdout = new EventEmitter()
  child.stderr = new EventEmitter()
  child.kill = () => {}
  queueMicrotask(() => {
    if (error) { child.emit('error', error); return }
    if (stdout) child.stdout.emit('data', Buffer.from(stdout))
    if (stderr) child.stderr.emit('data', Buffer.from(stderr))
    child.emit('close', code)
  })
  return child
}

describe('Geetest V4 solver sidecar', () => {
  test('parseResult keeps the last JSON object line', () => {
    expect(solverInternal.parseResult('noise\n{"ok":true,"lot_number":"l"}\n')).toEqual({ ok: true, lot_number: 'l' })
    expect(solverInternal.parseResult('not json')).toBeNull()
  })

  test('uses the first working interpreter and returns the four verify materials', async () => {
    const seen = []
    const solver = createGeetestSolver({
      candidates: [{ command: 'py-missing', args: [] }, { command: 'python', args: [] }],
      spawnImpl: (command, args) => {
        seen.push([command, ...args])
        if (command === 'py-missing') return fakeChild({ error: Object.assign(new Error('spawn py-missing ENOENT'), { code: 'ENOENT' }) })
        return fakeChild({ stdout: `${JSON.stringify({ ok: true, ...MATERIALS })}\n` })
      },
    })
    const materials = await solver.solve('e413ccd653dcac337756536bc4d32413')
    expect(materials).toEqual(MATERIALS)
    expect(seen[1][0]).toBe('python')
    expect(seen[1].slice(-2)).toEqual(['e413ccd653dcac337756536bc4d32413', 'zho'])
  })

  test('reports the solver error message and does not retry other interpreters after a solver failure', async () => {
    let spawns = 0
    const solver = createGeetestSolver({
      candidates: [{ command: 'python', args: [] }, { command: 'python3', args: [] }],
      spawnImpl: () => {
        spawns += 1
        return fakeChild({ stdout: '{"ok":false,"error":"GeeTestSolveFailed: every answer strategy was rejected"}\n', code: 4 })
      },
    })
    await expect(solver.solve('cap')).rejects.toThrow('Geetest 自动求解失败')
    expect(spawns).toBe(1)
  })

  test('times out a hung interpreter', async () => {
    const solver = createGeetestSolver({
      timeoutMs: 20,
      spawnImpl: () => {
        const child = new EventEmitter()
        child.stdout = new EventEmitter()
        child.stderr = new EventEmitter()
        child.kill = () => { queueMicrotask(() => child.emit('close', 0)) }
        return child
      },
    })
    await expect(solver.solve('cap')).rejects.toThrow('超时')
  })
})

describe('check-in with automatic Geetest solving', () => {
  const today = beijingDateString()
  const resetIso = new Date(Date.now() + 3600_000).toISOString()
  const auth = { access: 'token', expires: Date.now() + 60_000, cookie: 'loomy_web_session=abc' }
  const challenge = { verificationId: 'ver-12345678', captchaId: 'cap-12345678', expiresAt: Date.now() + 300_000 }

  function claimed() {
    return { dailyCheckIn: { status: 'claimed', amount: 2000, businessDate: today, resetsAt: resetIso } }
  }

  test('auto checkin solves the 409 challenge, verifies the materials and replays the claim', async () => {
    const calls = []
    const service = createPointsService({
      clientFor: () => ({
        pointsSummary: async () => ({ permanent: 1000, daily: 0, dailyCheckIn: { status: 'available', amount: 2000, businessDate: today, resetsAt: resetIso } }),
        verifyReward: async (materials) => { calls.push({ kind: 'verify', materials }); return { verified: true } },
        dailyCheckIn: async ({ businessDate, verificationId }) => {
          calls.push({ kind: 'checkin', businessDate, verificationId })
          if (!verificationId) {
            throw new LoomyApiError('需要安全验证', {
              status: 409, code: REWARD_VERIFICATION_REQUIRED, payload: challenge,
            })
          }
          return claimed()
        },
      }),
      solver: { solve: async (captchaId) => { calls.push({ kind: 'solve', captchaId }); return MATERIALS } },
    })
    const result = await service.autoCheckin(async () => auth)
    expect(result.outcome).toBe('done')
    expect(result.message).toContain(`今日（${today}）签到已确认`)
    expect(result.message).toContain('2000')
    expect(result.message).toContain('自动通过极验')
    expect(calls.map((c) => c.kind)).toEqual(['checkin', 'solve', 'verify', 'checkin'])
    expect(calls[1].captchaId).toBe('cap-12345678')
    expect(calls[2].materials).toEqual({ verificationId: 'ver-12345678', ...MATERIALS })
    expect(calls[3].verificationId).toBe('ver-12345678')
  })

  test('auto checkin falls back to the captcha outcome when the solver fails', async () => {
    const service = createPointsService({
      clientFor: () => ({
        pointsSummary: async () => ({ permanent: 1000, daily: 0, dailyCheckIn: { status: 'available', amount: 2000, businessDate: today, resetsAt: resetIso } }),
        verifyReward: async () => ({}),
        dailyCheckIn: async () => { throw new LoomyApiError('需要安全验证', { status: 409, code: REWARD_VERIFICATION_REQUIRED, payload: challenge }) },
      }),
      solver: { solve: async () => { throw new Error('python missing') } },
    })
    const result = await service.autoCheckin(async () => auth)
    expect(result.outcome).toBe('captcha')
    expect(result.message).toContain('立即签到')
    expect(result.url).toBeUndefined()
  })

  test('manual checkin solves automatically when needed and reports credit', async () => {
    let checkinCalls = 0
    const service = createPointsService({
      clientFor: () => ({
        pointsSummary: async () => ({ permanent: 1000, daily: 500, dailyCheckIn: { status: 'available', amount: 2000, businessDate: today, resetsAt: resetIso } }),
        verifyReward: async () => ({ verified: true }),
        dailyCheckIn: async ({ verificationId }) => {
          checkinCalls += 1
          if (!verificationId) {
            throw new LoomyApiError('需要安全验证', { status: 409, code: REWARD_VERIFICATION_REQUIRED, payload: challenge })
          }
          return claimed()
        },
      }),
      solver: { solve: async () => MATERIALS },
    })
    const result = await service.manualCheckin(async () => auth)
    expect(checkinCalls).toBe(2)
    expect(result.message).toContain('签到成功')
    expect(result.message).toContain('自动通过极验')
    expect(result.credit).toBe(2000)
    expect(result.url).toBeUndefined()
  })

  test('manual checkin keeps the human verification page when the solver fails', async () => {
    const calls = []
    const service = createPointsService({
      openUrl: (url) => { calls.push(url); return true },
      clientFor: () => ({
        pointsSummary: async () => ({ permanent: 1000, daily: 500, dailyCheckIn: { status: 'available', amount: 2000, businessDate: today, resetsAt: resetIso } }),
        dailyCheckIn: async () => {
          throw new LoomyApiError('需要安全验证', { status: 409, code: REWARD_VERIFICATION_REQUIRED, payload: challenge })
        },
      }),
      solver: { solve: async () => { throw new Error('solver down') } },
    })
    try {
      const result = await service.manualCheckin(async () => auth)
      expect(result.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/v\//)
      expect(calls).toEqual([result.url])
    } finally {
      await service.verifyServer.server?.close().catch(() => {})
      if (service.verifyServer.server) service.verifyServer.server = null
    }
  })
})
