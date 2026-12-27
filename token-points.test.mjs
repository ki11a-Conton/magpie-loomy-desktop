import { expect, test } from 'bun:test'
import { WorkspaceClient } from './src/workspace.mjs'
import { createPointsService } from './src/points.mjs'

test('model token authenticates points and daily checkin without cookie', async () => {
  const calls = []
  const client = new WorkspaceClient({ access: 'model-session', fetchImpl: async (url, init) => {
    calls.push({ url, headers: new Headers(init.headers), body: init.body })
    return Response.json({ success: true, data: { permanent: 10, daily: 2000, dailyCheckIn: { status: 'claimed', amount: 2000, businessDate: '2026-12-27' } } })
  } })
  await client.pointsSummary()
  await client.dailyCheckIn({ businessDate: '2026-12-27' })
  expect(calls).toHaveLength(2)
  for (const call of calls) {
    expect(call.headers.get('authorization')).toBe('Bearer model-session')
    expect(call.headers.get('cookie')).toBeNull()
  }
})

test('model-only account reads real balances; auto checkin still needs the web session cookie', async () => {
  const date = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai' }).format(new Date())
  const service = createPointsService({ clientFor: () => ({ pointsSummary: async () => ({ permanent: 10, daily: 2000, dailyCheckIn: { status: 'claimed', amount: 2000, businessDate: date } }) }) })
  const auth = { access: 'valid', expires: Date.now() + 60000 }
  expect((await service.usage(auth)).windows.map(w => w.balance)).toEqual([2000, 10, 2010])
  const checkin = await service.autoCheckin(() => auth)
  expect(checkin.outcome).toBe('failed')
  expect(checkin.message).toContain('loomy_web_session')
})
