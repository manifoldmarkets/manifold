import { createWelcomeActivityCache } from './welcome-activity-cache'
import { addDays } from './stats-window'
import {
  isWelcomeActivity,
  nextTrades,
  startingTrades,
  validCount,
  welcomeHistory,
} from './welcome-activity'

// Exercise the null and gaps in the launch data and run over New Year.
const first = '2021-12-17'
const dates = Array.from({ length: 19 }, (_, i) => addDays(first, i)).filter(
  (day) => !['2021-12-25', '2021-12-26'].includes(day)
)
const days = dates.map((day) => ({
  start_date: day,
  bet_count: 10,
  contract_count: day === '2021-12-23' ? null : 2,
}))
const today = '2022-01-04'
it('uses only finished Pacific days even when a partial row is present', () => {
  const data = welcomeHistory(days, today)
  expect(data?.week.map((d) => d.day)).toEqual(dates.slice(-8, -1))
  expect(data?.trades).toBe((days.length - 1) * 10)
  expect(data?.markets).toBe((days.length - 2) * 2)
  expect(data?.nextDay).toBe(today)
})
it('identifies a delayed nightly row for the separate catch-up interval', () => {
  const data = welcomeHistory(days.slice(0, -2), today)
  expect(data?.nextDay).toBe(addDays(today, -1))
  expect(data?.week).toHaveLength(7)
})
it('hides incomplete or invalid activity instead of making up totals', () => {
  expect(welcomeHistory(days.slice(1), today)).toBeUndefined()
  expect(welcomeHistory(days.slice(0, -3), today)).toBeUndefined()
  expect(
    welcomeHistory(
      days.filter((d) => d.start_date !== '2021-12-30'),
      today
    )
  ).toBeUndefined()
  expect(
    welcomeHistory(
      days.map((row) => ({ ...row, contract_count: null })),
      today
    )
  ).toBeUndefined()
  expect(
    welcomeHistory(
      days.map((row) => ({ ...row, bet_count: -2 })),
      today
    )
  ).toBeUndefined()
})
it.each([
  Infinity,
  -Infinity,
  NaN,
  -1,
  0.1,
  Number.MAX_SAFE_INTEGER + 1,
  '10',
  null,
  undefined,
])('rejects invalid counts (%p)', (n) => expect(validCount(n)).toBe(false))
it('requires complete activity data and accepts a quiet day', () => {
  const activity = {
    asOf: 1,
    recentTrades: 0,
    total: { markets: 100, trades: 500 },
    today: { day: today, markets: 0, trades: 0 },
    week: welcomeHistory(days, today)?.week,
  }
  expect(isWelcomeActivity(activity)).toBe(true)
  if (isWelcomeActivity(activity)) {
    expect(startingTrades(activity)).toBe(500)
    expect(
      startingTrades({
        ...activity,
        recentTrades: 2,
        today: { ...activity.today, trades: 2 },
      })
    ).toBe(498)
    expect(
      startingTrades({
        ...activity,
        recentTrades: 80,
        today: { ...activity.today, trades: 80 },
      })
    ).toBe(494)
  }
  expect(isWelcomeActivity({ ...activity, recentTrades: 1 })).toBe(false)
  expect(isWelcomeActivity({ ...activity, recentTrades: -1 })).toBe(false)
  expect(isWelcomeActivity({ ...activity, week: [] })).toBe(false)
  expect(isWelcomeActivity({ ...activity, today: undefined })).toBe(false)
  expect(isWelcomeActivity({ ...activity, total: { trades: Infinity } })).toBe(
    false
  )
})

it('reveals confirmed batches in ones and twos and stops on a quiet refresh', () => {
  let shown = 90
  const counts = Array.from(
    { length: 10 },
    () => (shown = nextTrades(shown, 100))
  )
  expect(counts).toEqual([92, 94, 95, 96, 97, 98, 99, 100, 100, 100])
  expect(nextTrades(shown, 101)).toBe(101)
})
it('catches up after a long pause and applies downward corrections', () => {
  expect(nextTrades(100, 500)).toBe(494)
  expect(nextTrades(500, 499)).toBe(499)
})

it('shares concurrent loads, fills a missing nightly row once, and only refreshes the tail', async () => {
  const history = jest.fn(
    async (day: string) => welcomeHistory(days.slice(0, -2), day)!
  )
  const count = jest.fn(async (_start: string, _end: string) => ({
    markets: 1,
    trades: 2,
  }))
  const cached = createWelcomeActivityCache(history, count)
  const now = Date.parse(today + 'T10:30:10Z')
  const [a, b] = await Promise.all([cached(now), cached(now + 100)])
  expect(a).toEqual(b)
  expect(a?.total.trades).toBe((days.length - 2) * 10 + 6)
  expect(a?.today).toEqual({ day: today, markets: 2, trades: 4 })
  expect(count.mock.calls).toEqual([
    ['2022-01-03T08:00:00.000Z', '2022-01-04T08:00:00.000Z'],
    ['2022-01-04T08:00:00.000Z', '2022-01-04T10:29:00.000Z'],
    ['2022-01-04T10:29:00.000Z', '2022-01-04T10:30:10.000Z'],
  ])
  await cached(now + 9000)
  expect(count).toHaveBeenCalledTimes(3)
  await cached(now + 10000)
  expect(count).toHaveBeenCalledTimes(4)
  expect(history).toHaveBeenCalledTimes(1)
})
it('bounds retries and never shows a stale snapshot across Pacific midnight', async () => {
  const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined)
  try {
    const history = jest.fn(async (day: string) => welcomeHistory(days, day)!)
    const count = jest.fn(async () => ({ markets: 1, trades: 2 }))
    const cached = createWelcomeActivityCache(history, count)
    const now = Date.parse('2022-01-05T07:59:40Z')
    const good = await cached(now)
    expect(good).toBeTruthy()
    count.mockRejectedValueOnce(new Error('timeout'))
    expect(await cached(now + 10000)).toBe(good)
    expect(await cached(now + 20000)).toBeNull()
    expect(history).toHaveBeenCalledTimes(1)
    expect((await cached(now + 70000))?.today.day).toBe('2022-01-05')
    expect(history).toHaveBeenCalledTimes(2)
  } finally {
    warn.mockRestore()
  }
})
