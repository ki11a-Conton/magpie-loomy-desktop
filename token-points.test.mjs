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

test('model-only account reads balances and auto checkin claims through the account token client', async () => {
  const date = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai' }).format(new Date())
  const resetIso = new Date(Date.now() + 3600_000).toISOString()
  const claims = []
  const service = createPointsService({
    clientFor: (auth) => {
      expect(auth.cookie).toBeUndefined()
      expect(auth.access).toBe('valid')
      return {
        pointsSummary: async () => ({ permanent: 10, daily: 0, dailyCheckIn: { status: 'available', amount: 2000, businessDate: date, resetsAt: resetIso } }),
        dailyCheckIn: async (args) => {
          claims.push(args)
          return { dailyCheckIn: { status: 'claimed', amount: 2000, businessDate: date, resetsAt: resetIso } }
        },
      }
    },
  })
  const auth = { access: 'valid', expires: Date.now() + 60000 }
  expect((await service.usage(auth)).windows.map((w) => w.balance)).toEqual([0, 10, 10])
  const checkin = await service.autoCheckin(() => auth)
  expect(checkin.outcome).toBe('done')
  expect(checkin.message).toContain(`今日（${date}）签到已确认`)
  expect(checkin.message).toContain('2000')
  expect(claims).toHaveLength(1)
  expect(claims[0].businessDate).toBe(date)
})
