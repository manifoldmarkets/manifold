import { getStartingBalance } from './economy'
import { starterTrophiesLaunched } from './trophy-launch'

describe('signup and starter rewards use the same launch boundary', () => {
  const start = Date.UTC(2026, 10, 1)
  it('keeps the full grant if launch is unset or invalid', () => {
    for (const time of [null, NaN, Infinity, -Infinity]) {
      expect(getStartingBalance(start, time)).toBe(1000)
      expect(starterTrophiesLaunched(start, time)).toBe(false)
    }
  })

  it('switches for the first eligible account, including on a warm API', () => {
    expect(getStartingBalance(start - 1, start)).toBe(1000)
    expect(starterTrophiesLaunched(start - 1, start)).toBe(false)
    for (const at of [start, start + 1, start + 86400000]) {
      expect(getStartingBalance(at, start)).toBe(500)
      expect(starterTrophiesLaunched(at, start)).toBe(true)
    }
    expect(getStartingBalance(start - 1, start)).toBe(1000)
  })
})
