import { expect, test } from 'bun:test'
import { createPointsService } from './src/points.mjs'
import { LoomyApiError } from './src/errors.mjs'
import { _internal } from './src/geetest-server.mjs'
import { GEETEST_SCRIPT_URL, REWARD_VERIFICATION_REQUIRED } from './src/constants.mjs'

test('automatic checkin never opens a verification window', async () => {
  let opened = 0
  let created = 0
  const service = createPointsService({
    clientFor: () => ({
      pointsSummary: async () => ({ permanent: 10, daily: 0, dailyCheckIn: { status: 'available', amount: 2000 } }),
      dailyCheckIn: async () => { throw new LoomyApiError('verify required', { status: 409, code: REWARD_VERIFICATION_REQUIRED, payload: { captchaId: 'captcha', verificationId: 'verify' } }) },
    }),
    geetest: { createSession: async () => { created += 1; return { id: 'test', url: 'http://127.0.0.1/v/test' } } },
    openUrl: () => { opened += 1; return true },
  })
  const result = await service.autoCheckin(() => ({ access: 'token', expires: Date.now() + 60000 }))
  expect(result.outcome).toBe('captcha')
  expect(Date.parse(result.until)).toBeGreaterThan(Date.now())
  expect(result.message).toContain('安全验证')
  expect(result.url).toBeUndefined()
  expect(created).toBe(0)
  expect(opened).toBe(0)
})

test('manual verification page actually loads official Geetest script', () => {
  const page = _internal.verifyPage('abcdefghijklmnop')
  expect(page).toContain('src="' + GEETEST_SCRIPT_URL + '"')
  expect(page).toContain('onerror=')
})
