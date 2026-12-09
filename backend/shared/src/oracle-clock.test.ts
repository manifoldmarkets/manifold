import { databaseOracleClock, isOracleClockError } from './oracle-clock'
import type { SupabaseDirectClient } from './supabase/init'

const pgWith = (one: () => Promise<unknown>) =>
  ({ one } as unknown as SupabaseDirectClient)

describe('database oracle clock', () => {
  it('reads whole milliseconds from the database clock', async () => {
    const one = jest.fn(async () => ({ ms: 1_800_000_000_123 }))
    await expect(databaseOracleClock(pgWith(one))()).resolves.toBe(
      1_800_000_000_123
    )
    expect(one).toHaveBeenCalledWith(
      expect.stringContaining('clock_timestamp()')
    )
  })

  it.each([1.5, 0, NaN])('refuses the reading %s', async (ms) => {
    await expect(
      databaseOracleClock(pgWith(async () => ({ ms })))()
    ).rejects.toThrow(/Invalid database clock/)
  })

  it('marks every failure as the clock’s, for feeds that share one read', async () => {
    const failed = databaseOracleClock(
      pgWith(async () => {
        throw new Error('Connection terminated unexpectedly')
      })
    )()
    await expect(failed).rejects.toThrow(
      'Database clock read failed: Connection terminated unexpectedly'
    )
    const error = await failed.catch((e: unknown) => e)
    expect(isOracleClockError(error)).toBe(true)
    const invalid = await databaseOracleClock(
      pgWith(async () => ({ ms: NaN }))
    )().catch((e: unknown) => e)
    expect(isOracleClockError(invalid)).toBe(true)
  })

  it('fails a read that hangs instead of holding the poll', async () => {
    jest.useFakeTimers()
    try {
      const reading = databaseOracleClock(pgWith(() => new Promise(() => {})))()
      jest.advanceTimersByTime(1_000)
      await expect(reading).rejects.toThrow(/took over 1000ms/)
    } finally {
      jest.useRealTimers()
    }
  })
})
