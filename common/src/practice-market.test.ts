import {
  PRACTICE_COST,
  practiceQuote,
  STARTING_FORECAST,
} from './practice-market'

it('starts at the crowd estimate and moves in the direction of the trade', () => {
  expect(STARTING_FORECAST).toBeCloseTo(0.6)
  expect(practiceQuote('YES')?.forecast).toBeGreaterThan(STARTING_FORECAST)
  expect(practiceQuote('NO')?.forecast).toBeLessThan(STARTING_FORECAST)
})
it('distinguishes profit from return and resets the pool between attempts', () => {
  const yes = practiceQuote('YES')
  const no = practiceQuote('NO')
  if (!yes || !no) throw new Error('Missing practice quote')
  expect(yes.profit).toBeCloseTo(yes.payout - PRACTICE_COST)
  expect(no.payout).toBeGreaterThan(yes.payout)
  expect(practiceQuote('YES')).toEqual(yes)
})
