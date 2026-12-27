import { expect, test } from 'bun:test'
import { buildUsageWindows, normalizeSummary } from './src/points.mjs'

test('daily 2000 grant, remaining balance and Beijing reset stay separate from permanent and total', () => {
  const now = Date.parse('2026-12-27T10:00:00Z')
  const summary = normalizeSummary({ permanent: 10000, daily: 1200, available: 11200, dailyCheckIn: { status: 'claimed', amount: 2000, businessDate: '2026-12-27', resetsAt: '2026-12-27T16:00:00Z' } })
  const { windows } = buildUsageWindows(summary, { now })
  expect(windows.map(w => w.name)).toEqual(['每日积分', '永久积分', '全部总积分'])
  expect(windows[0].balance).toBe(1200)
  expect(windows[0].balanceText).toContain('签到 2000 积分')
  expect(windows[0].balanceText).toContain('2026-12-28 00:00')
  expect(windows[0].balanceText).toContain('北京时间')
  expect(windows[1].balanceText).toContain('不按日重置')
  expect(windows[1].resetsAt).toBeUndefined()
  expect(windows[2].balanceText).toContain('每日 + 永久')
  expect(windows[2].balance).toBe(11200)
})

test('missing reset uses next Beijing midnight and missing grant displays reported policy 2000', () => {
  const { windows } = buildUsageWindows(normalizeSummary({ permanent: 50, daily: 0 }), { now: Date.parse('2026-12-27T15:59:00Z') })
  expect(windows[0].resetsAt).toBe('2026-12-27T16:00:00.000Z')
  expect(windows[0].balanceText).toContain('签到 2000 积分')
  expect(windows[0].balanceText).toContain('2026-12-28 00:00')
  expect(windows[2].balance).toBe(50)
})
