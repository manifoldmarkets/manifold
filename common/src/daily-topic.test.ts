import { DAILY_TOPICS, qualifyingBuys, topicRotation } from './daily-topic'
import { getPacificDayPeriod } from './quest'
import { HOUR_MS } from './util/time'

const buy = {
  userId: 'u',
  id: 'b',
  amount: 10,
  shares: 15,
  isRedemption: false,
  createdTime: Date.parse('2026-03-09T06:59:59.999Z'),
}

it.each([
  ['2026-03-08T08:00:00Z', 23],
  ['2026-11-01T07:00:00Z', 25],
] as const)('uses Pacific midnight on %s including DST', (start, hours) => {
  const day = getPacificDayPeriod(new Date(start))
  expect(day.periodStart).toBe(Date.parse(start))
  expect(day.periodEnd - day.periodStart).toBe(hours * HOUR_MS)
  expect(getPacificDayPeriod(new Date(day.periodEnd - 1))).toEqual(day)
  const rotation = topicRotation(day.periodStart)
  expect(new Set(rotation).size).toBe(DAILY_TOPICS.length)
  expect(topicRotation(day.periodEnd)[0]).toEqual(rotation[1])
})

it('counts a filled M10 buy and ignores sells, redemptions, bot API orders and non-finite amounts', () => {
  expect(qualifyingBuys([buy])).toHaveLength(1)
  ;[0, -10, 9.999999, NaN, Infinity].forEach((amount) =>
    expect(qualifyingBuys([{ ...buy, amount }])).toEqual([])
  )
  ;[
    { shares: 0 },
    { shares: -10 },
    { isApi: true },
    { isRedemption: true },
    { isAutoRedemption: true },
    { isRebalance: true },
    { createdTime: NaN },
  ].forEach((fields) =>
    expect(qualifyingBuys([{ ...buy, ...fields }])).toEqual([])
  )
})

it('combines split purchases only within a single order, user and day', () => {
  const half = { ...buy, amount: 5 }
  const other = { ...half, id: 'other' }
  expect(qualifyingBuys([half, other])).toHaveLength(0)
  const first = { ...half, betGroupId: 'group' }
  const second = { ...other, betGroupId: 'group' }
  expect(qualifyingBuys([first, second])).toHaveLength(1)
  expect(qualifyingBuys([first, { ...second, amount: 4.999999 }])).toHaveLength(
    0
  )
  expect(
    qualifyingBuys([first, { ...second, userId: 'different' }])
  ).toHaveLength(0)
  expect(
    qualifyingBuys([first, { ...second, createdTime: buy.createdTime + 1 }])
  ).toHaveLength(0)
})
