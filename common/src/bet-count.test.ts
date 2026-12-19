import { BET_COUNT_CAP, getTradesTitle, isBetCountCapped } from './bet-count'

describe('isBetCountCapped', () => {
  test('a count below the cap is exact', () => {
    expect(isBetCountCapped('BINARY', 0)).toBe(false)
    expect(isBetCountCapped('BINARY', BET_COUNT_CAP - 1)).toBe(false)
  })

  test('a count at or past the cap is a floor', () => {
    expect(isBetCountCapped('BINARY', BET_COUNT_CAP)).toBe(true)
    // The page adds the trades made since it was built to the capped count.
    expect(isBetCountCapped('MULTIPLE_CHOICE', BET_COUNT_CAP + 7)).toBe(true)
  })

  test('a NUMBER market counts bet groups, which are not capped', () => {
    expect(isBetCountCapped('NUMBER', BET_COUNT_CAP + 7)).toBe(false)
  })
})

describe('getTradesTitle', () => {
  const exact = { isCapped: false, isUnknown: false }

  test('an exact count reads as before', () => {
    expect(getTradesTitle(0, exact)).toBe('Trades')
    expect(getTradesTitle(1, exact)).toBe('1 Trade')
    expect(getTradesTitle(12, exact)).toBe('12 Trades')
    expect(getTradesTitle(1234, exact)).toBe('1.2k Trades')
    expect(getTradesTitle(25_000, exact)).toBe('25k Trades')
  })

  test('a capped count names the cap, whatever was added since', () => {
    const capped = { isCapped: true, isUnknown: false }
    expect(getTradesTitle(BET_COUNT_CAP, capped)).toBe('10k+ Trades')
    expect(getTradesTitle(BET_COUNT_CAP + 950, capped)).toBe('10k+ Trades')
  })

  test('a count that could not be read shows no number', () => {
    expect(getTradesTitle(1, { isCapped: false, isUnknown: true })).toBe(
      'Trades'
    )
    expect(getTradesTitle(1, { isCapped: true, isUnknown: true })).toBe(
      'Trades'
    )
  })
})
