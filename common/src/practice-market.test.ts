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

it.each([0, -1, NaN, Infinity, -Infinity])(
  'ignores invalid practice amounts (%s)',
  (cost) => {
    expect(practiceQuote('YES', cost)).toBeUndefined()
  }
)

it.each([
  ['YES', 67, '5.71'],
  ['NO', 49, '12.00'],
] as const)(
  'shows the new forecast and net profit for %s',
  (side, percent, profit) => {
    const quote = practiceQuote(side)
    if (!quote) throw new Error('Missing practice quote')
    expect(Math.round(100 * quote.forecast)).toBe(percent)
    expect(quote.profit.toFixed(2)).toBe(profit)
  }
)

it('keeps the displayed example tied to the actual market quote', () => {
  expect(practiceQuote('YES')?.payout.toFixed(2)).toEqual('15.71')
  expect(practiceQuote('NO')?.payout.toFixed(2)).toEqual('22.00')
})

it.each(['YES', 'NO'] as const)(
  'requotes %s independently when the size changes',
  (side) => {
    const quotes = [5, 10, 25].map((cost) => {
      const quote = practiceQuote(side, cost)
      if (!quote) throw new Error('Missing quote')
      expect(quote.profit).toBeCloseTo(quote.payout - cost)
      return quote.payout / cost
    })
    expect(quotes[0]).toBeGreaterThan(quotes[1])
    expect(quotes[1]).toBeGreaterThan(quotes[2])
    expect(practiceQuote(side, 10)).toEqual(practiceQuote(side))
  }
)
