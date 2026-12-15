import {
  firstWeekMode,
  firstWeekPurchase,
  FIRST_WEEK_SAMPLE,
} from './first-week'
import { DAY_MS, WEEK_MS } from './util/time'

const user = { createdTime: 10, lastBetTime: 12 }
const buy = {
  userId: 'u',
  contractId: 'a',
  amount: 10,
  shares: 12,
  isRedemption: false,
}

it('splits the first 168 hours by elapsed time, not local midnight', () => {
  expect(firstWeekMode(user, 9 + DAY_MS)).toBe('related')
  expect(firstWeekMode(user, 10 + DAY_MS)).toBe('recap')
  expect(firstWeekMode(user, 10 + WEEK_MS)).toBeUndefined()
  for (const change of [
    { isBot: true },
    { shouldShowWelcome: true },
    { lastBetTime: undefined },
    { lastBetTime: NaN },
    { createdTime: Infinity },
  ])
    expect(firstWeekMode({ ...user, ...change }, 30)).toBeUndefined()
})

it('ignores sales, automation, unfilled orders and other accounts', () => {
  const ignored = [
    { isApi: true },
    { isAutoRedemption: true },
    { isRebalance: true },
    { isRedemption: true },
    { amount: -5 },
    { shares: 0 },
    { shares: Infinity },
    { amount: NaN },
    { userId: 'other' },
  ].map((fields) => ({ ...buy, ...fields }))
  expect(firstWeekPurchase(ignored, 'u', 'recap')).toBeUndefined()
  expect(firstWeekPurchase([...ignored, buy], 'u', 'recap')).toBe(buy)
})

it('suggests one different question only when the sample is complete', () => {
  expect(firstWeekPurchase([buy, buy], 'u', 'related')).toBe(buy)
  const two = [buy, { ...buy, contractId: 'b' }]
  expect(firstWeekPurchase(two, 'u', 'related')).toBeUndefined()
  expect(firstWeekPurchase(two, 'u', 'recap')).toBe(buy)
  expect(
    firstWeekPurchase(Array(FIRST_WEEK_SAMPLE).fill(buy), 'u', 'related')
  ).toBeUndefined()
})
