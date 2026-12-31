import { expect, test } from 'bun:test'
import { createPointsService } from './src/points.mjs'
import { LoomyApiError } from './src/errors.mjs'
import plugin from './index.mjs'
import { SessionManager } from './src/session.mjs'

const modelAuth = { access: 'valid-model-session', expires: Date.now() + 3600000 }

test('host refresh does not expire an unexpired SMS model-only login', async () => {
  const auth = await plugin().auth.refresh(modelAuth)
  expect(auth).toBeUndefined()
})

test('expired model-only session still requires genuine login', async () => {
  const auth = { access: 'expired', expires: Date.now() - 1000 }
  const service = createPointsService({ clientFor: () => { throw new Error('must not query') } })
  expect((await service.usage(auth)).signIn).toBe('expired')
  await expect(plugin().auth.refresh(auth)).rejects.toMatchObject({ signIn: 'expired' })
})

test('model-only token is usable during pre-expiry renewal lead', async () => {
  const auth = { access: 'still-valid', expires: Date.now() + 10000 }
  const sessions = new SessionManager()
  expect(await sessions.ensureModelSession(auth)).toBe(auth)
})

test('model-only sign-in stays valid on a temporary points failure', async () => {
  let calls = 0
  const service = createPointsService({ clientFor: () => ({ pointsSummary: async () => { calls += 1; throw new Error('temporary points outage') } }) })
  const result = await service.usage(modelAuth)
  expect(result.signIn).toBe('kept')
  expect(result.error).toContain('积分查询失败')
  expect(result.error).not.toContain('重新登录')
  expect(calls).toBe(1)
  const checkin = await service.autoCheckin(() => modelAuth)
  expect(checkin.outcome).toBe('failed')
  expect(checkin.message).toContain('读取积分失败')
  expect(checkin.message).not.toContain('loomy_web_session')
})

test('expired web cookie does not invalidate a valid model session', async () => {
  const service = createPointsService({
    clientFor: () => ({ pointsSummary: async () => { throw new LoomyApiError('请先登录', { status: 401, code: 'UNAUTHENTICATED' }) } }),
    fetchImpl: async () => Response.json({ success: false, error: '请先登录' }, { status: 401 }),
  })
  const auth = { ...modelAuth, cookie: 'loomy_web_session=expired' }
  expect((await service.usage(auth)).signIn).toBe('kept')
  const checkin = await service.autoCheckin(() => auth)
  expect(checkin.outcome).toBe('failed')
  expect(checkin.message).toContain('鉴权失败')
  expect(checkin.message).toContain('模型登录仍有效')
  expect(checkin.signIn).toBeUndefined()
  expect((await service.action(() => auth, {}, { id: 'loomy-checkin' })).signIn).toBe('kept')
})
