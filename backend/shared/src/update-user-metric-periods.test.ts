// Drives the real job with stubbed reads. Users are processed in chunks, one
// write per chunk; a chunk whose values the write helper refuses must be
// logged and skipped, and the chunks after it must still be written.
jest.mock('shared/supabase/init', () => ({
  createSupabaseDirectClient: jest.fn(),
  // The write helpers format with pg-promise; nothing here reaches a database.
  pgp: jest.requireActual('pg-promise')(),
}))
jest.mock('shared/utils', () => ({
  contractColumnsToSelect: 'data',
  isProd: () => false,
  log: Object.assign(jest.fn(), { error: jest.fn() }),
}))
jest.mock('./perps/user-contract-metric-periods', () => ({
  calculatePerpPeriodMetricUpdates: jest.fn(async () => []),
}))
jest.mock('common/calculate-metrics', () => ({
  ...jest.requireActual('common/calculate-metrics'),
  calculateMetricsByContractAndAnswer: jest.fn(() => []),
  calculateMetricsFromProbabilityChanges: jest.fn(),
}))

import { calculateMetricsFromProbabilityChanges } from 'common/calculate-metrics'
import { ContractMetric } from 'common/contract-metric'
import { createSupabaseDirectClient } from 'shared/supabase/init'
import { log } from 'shared/utils'
import { updateUserMetricPeriods } from './update-user-metric-periods'

// Outside prod a chunk is 10 users, so 11 users make two chunks: the first
// holds the user under test, the second a single user whose update is fine.
const userIds = Array.from(
  { length: 11 },
  (_, i) => `user-${String(i).padStart(2, '0')}`
)
const FIRST_CHUNK_USER = userIds[0]
const SECOND_CHUNK_USER = userIds[10]
const metricIdOf = (userId: string) => userIds.indexOf(userId) + 1

const metricRow = (userId: string) => ({
  id: metricIdOf(userId),
  data: {
    userId,
    contractId: 'c1',
    answerId: null,
    hasShares: true,
    profit: 0,
    payout: 0,
    profitPercent: 0,
  },
  loan: 0,
  margin_loan: 0,
})

let writes: string[]
let failWriteContaining: string | undefined

const pg = {
  map: jest.fn(
    async (
      sql: string,
      values: unknown[],
      convert: (r: unknown) => unknown
    ) => {
      // No recent bets or perp events: every position takes the
      // probability-change path, which the stub below controls.
      if (sql.includes('recent_activity')) return []
      if (sql.includes('ucm.has_shares = true')) {
        return (values[0] as string[]).map((id) => convert(metricRow(id)))
      }
      throw new Error(`unexpected read: ${sql}`)
    }
  ),
  multi: jest.fn(async (sql: string, values?: unknown[]) => {
    if (values === undefined) {
      if (failWriteContaining && sql.includes(failWriteContaining)) {
        throw new Error('the database refused this batch')
      }
      writes.push(sql)
      return []
    }
    // Contracts not loaded yet, their answers, metrics with recent activity.
    const contracts = (values[0] as string[]).map((id) => ({
      data: { id, mechanism: 'cpmm-1' },
      importance_score: 0,
    }))
    return [contracts, [], []]
  }),
}

// Every position gets a new day figure, so every user has an update to write.
const freshMetricsWithProfit = (profitOf: (userId: string) => unknown) =>
  jest
    .mocked(calculateMetricsFromProbabilityChanges)
    .mockImplementation((metrics) =>
      metrics.map(
        (m) =>
          ({
            ...m,
            from: { day: { profit: 5 } },
            payout: 1,
            profitPercent: 1,
            profit: profitOf(m.userId),
          } as unknown as ContractMetric)
      )
    )

const profitWriteFor = (userId: string) => `(${metricIdOf(userId)},12)`

beforeEach(() => {
  jest.clearAllMocks()
  writes = []
  failWriteContaining = undefined
  jest
    .mocked(createSupabaseDirectClient)
    .mockReturnValue(
      pg as unknown as ReturnType<typeof createSupabaseDirectClient>
    )
})

it('writes one batch per chunk of users', async () => {
  freshMetricsWithProfit(() => 12)
  await updateUserMetricPeriods(userIds)

  expect(writes).toHaveLength(2)
  expect(writes[0]).toContain(profitWriteFor(FIRST_CHUNK_USER))
  expect(writes[1]).toContain(profitWriteFor(SECOND_CHUNK_USER))
  expect(log.error).not.toHaveBeenCalled()
})

it.each([
  ['NaN', NaN],
  ['Infinity', Infinity],
  ['a missing value', undefined],
])(
  'logs and skips a chunk with %s as a profit, then writes the next chunk',
  async (_name, badProfit) => {
    freshMetricsWithProfit((userId) =>
      userId === FIRST_CHUNK_USER ? badProfit : 12
    )
    await expect(updateUserMetricPeriods(userIds)).resolves.toBeDefined()

    // Nothing from the refused chunk is written, not even its valid rows.
    expect(writes).toHaveLength(1)
    expect(writes[0]).toContain(profitWriteFor(SECOND_CHUNK_USER))
    expect(writes[0]).not.toContain(`(${metricIdOf(userIds[1])},12)`)
    expect(log.error).toHaveBeenCalledTimes(1)
    // The reason reaches the log: the logger writes an Error under a key
    // with its message, where one passed as the details object lost it.
    expect(log.error).toHaveBeenCalledWith('Error updating contract metrics', {
      error: expect.objectContaining({
        message: expect.stringContaining('user_contract_metrics'),
      }),
    })
  }
)

it('still logs and continues when the database rejects a batch', async () => {
  freshMetricsWithProfit(() => 12)
  failWriteContaining = profitWriteFor(FIRST_CHUNK_USER)
  await expect(updateUserMetricPeriods(userIds)).resolves.toBeDefined()

  expect(writes).toHaveLength(1)
  expect(writes[0]).toContain(profitWriteFor(SECOND_CHUNK_USER))
  expect(log.error).toHaveBeenCalledTimes(1)
})
