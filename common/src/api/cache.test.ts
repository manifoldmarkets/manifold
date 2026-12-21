import { maxCachedAgeMs } from './cache'

describe('maxCachedAgeMs', () => {
  it('adds max-age and stale-while-revalidate, plus a second for rounding', () => {
    expect(maxCachedAgeMs('public, max-age=5, stale-while-revalidate=10')).toBe(
      16_000
    )
    expect(maxCachedAgeMs('max-age=1')).toBe(2_000)
  })

  it('is 0 for a response that is not cached', () => {
    expect(maxCachedAgeMs(undefined)).toBe(0)
    expect(maxCachedAgeMs('no-store')).toBe(0)
  })
})
