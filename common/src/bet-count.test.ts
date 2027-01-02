import {
  BET_COUNT_CAP,
  BET_COUNT_TIMEOUT_MS,
  getTradesTitle,
  isBetCountCapped,
  resolveWithin,
} from './bet-count'

describe('resolveWithin', () => {
  beforeEach(() => {
    jest.useFakeTimers()
  })

  afterEach(() => {
    jest.useRealTimers()
  })

  test('returns the value in time and clears the timer', async () => {
    const result = resolveWithin(Promise.resolve(42), BET_COUNT_TIMEOUT_MS)
    await expect(result).resolves.toBe(42)
    expect(jest.getTimerCount()).toBe(0)
  })

  test('returns undefined at the time limit', async () => {
    const pending = new Promise<never>(() => {})
    const result = resolveWithin(pending, BET_COUNT_TIMEOUT_MS)
    jest.advanceTimersByTime(BET_COUNT_TIMEOUT_MS - 1)
    expect(jest.getTimerCount()).toBe(1)
    jest.advanceTimersByTime(1)
    await expect(result).resolves.toBeUndefined()
  })

  test('passes the rejection through and clears the timer', async () => {
    const error = new Error('count failed')
    const result = resolveWithin(Promise.reject(error), BET_COUNT_TIMEOUT_MS)
    await expect(result).rejects.toBe(error)
    expect(jest.getTimerCount()).toBe(0)
  })
})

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
