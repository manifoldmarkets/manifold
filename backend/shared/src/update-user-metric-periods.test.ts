// Drives the real job with stubbed reads. Users are processed in chunks, one
// write per chunk; a chunk whose values the write helper refuses must be
// logged and skipped, and the chunks after it must still be written. The SQL
// that reads the bets has its own test, update-user-metric-periods-bets.test.ts.
jest.mock('shared/supabase/init', () => ({
  createSupabaseDirectClient: jest.fn(),
  // The write helpers format with pg-promise; nothing here reaches a database.
  pgp: jest.requireActual('pg-promise')(),
}))
jest.mock('shared/utils', () => ({
  contractColumnsToSelect: 'data',
  isProd: () => false,
  log: Object.assign(jest.fn(), { error: jest.fn(), warn: jest.fn() }),
}))
jest.mock('./perps/user-contract-metric-periods', () => ({
  calculatePerpPeriodMetricUpdates: jest.fn(async () => []),
}))
jest.mock('common/calculate-metrics', () => ({
  ...jest.requireActual('common/calculate-metrics'),
  calculateMetricsByContractAndAnswer: jest.fn(() => []),
  calculateMetricsFromProbabilityChanges: jest.fn(),
}))

import {
  calculateMetricsByContractAndAnswer,
  calculateMetricsFromProbabilityChanges,
} from 'common/calculate-metrics'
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

// An id carried inside a position's data, as older rows and a bad write can
// leave it: missing, null, or another row's. Keyed by user for a test to set.
let idInData: Record<string, unknown>

const metricRow = (userId: string) => ({
  id: metricIdOf(userId),
  data: {
    ...(userId in idInData ? { id: idInData[userId] } : {}),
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
// Which of the job's two reads the positions come from: the one for markets
// the users bet on recently, or the one for the rest.
let recentActivity: boolean
// Users whose chunk fails on its first read.
let failReadsOf: string[]

const pg = {
  map: jest.fn(
    async (
      sql: string,
      values: unknown[],
      convert: (r: unknown) => unknown
    ) => {
      if (sql.includes('from contract_bets\n')) return ['c1']
      if (sql.includes('select distinct ucm.user_id\n')) return userIds
      if (sql.includes('recent_activity')) {
        const chunkUserIds = values[0] as string[]
        if (failReadsOf.some((id) => chunkUserIds.includes(id))) {
          throw new Error('canceling statement due to statement timeout')
        }
        if (!recentActivity) return []
        return chunkUserIds.map((id) =>
          convert({ user_id: id, contract_id: 'c1' })
        )
      }
      // The bets themselves are not under test: the stubs below stand in
      // for what the job computes from them.
      if (sql.includes('select distinct ucm.user_id, ucm.contract_id')) {
        return []
      }
      if (sql.includes('from contract_bets as cb')) return []
      if (sql.includes('ucm.has_shares = true')) {
        if (recentActivity) return []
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
    const [newContractIds, chunkUserIds, activeContractIds] = values as [
      string[],
      string[],
      string[]
    ]
    const contracts = newContractIds.map((id) => ({
      data: { id, mechanism: 'cpmm-1' },
      importance_score: 0,
    }))
    const metrics = activeContractIds.length ? chunkUserIds.map(metricRow) : []
    return [contracts, [], metrics]
  }),
}

// Every position gets a new day figure, so every user has an update to write.
// Both of the job's calculations are stubbed the same way: from bets for
// markets with recent activity, from probability changes for the rest.
const freshMetricsWithProfit = (profitOf: (userId: string) => unknown) => {
  const fresh = (metrics: ContractMetric[]) =>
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
  jest.mocked(calculateMetricsFromProbabilityChanges).mockImplementation(fresh)
  jest
    .mocked(calculateMetricsByContractAndAnswer)
    .mockImplementation((_bets, _contracts, _userId, current) =>
      recentActivity ? fresh(current) : []
    )
}

const profitWriteFor = (userId: string) => `(${metricIdOf(userId)},12)`

beforeEach(() => {
  jest.clearAllMocks()
  writes = []
  failWriteContaining = undefined
  idInData = {}
  recentActivity = false
  failReadsOf = []
  jest
    .mocked(createSupabaseDirectClient)
    .mockReturnValue(
      pg as unknown as ReturnType<typeof createSupabaseDirectClient>
    )
})

it('gives each multiple choice market its own answers, in the order read', async () => {
  const contractIds = ['c1', 'c2', 'no-answers', 'binary']
  // Rows of different markets are interleaved, as the query may return them.
  const answerRows = [
    { id: 'a1', contract_id: 'c1' },
    { id: 'b1', contract_id: 'c2' },
    { id: 'a2', contract_id: 'c1' },
    { id: 'other', contract_id: 'not-loaded' },
    { id: 'b2', contract_id: 'c2' },
    { id: 'a3', contract_id: 'c1' },
  ]
  const reads = {
    map: async (
      sql: string,
      _values: unknown[],
      convert: (r: unknown) => unknown
    ) => {
      if (sql.includes('recent_activity')) return []
      if (sql.includes('ucm.has_shares = true')) {
        return contractIds.map((contractId, i) => {
          const row = metricRow(FIRST_CHUNK_USER)
          return convert({ ...row, id: i, data: { ...row.data, contractId } })
        })
      }
      throw new Error(`unexpected read: ${sql}`)
    },
    multi: async () => [
      contractIds.map((id) => ({
        data: { id, mechanism: id === 'binary' ? 'cpmm-1' : 'cpmm-multi-1' },
        importance_score: 0,
      })),
      answerRows,
      [],
    ],
  }
  jest
    .mocked(createSupabaseDirectClient)
    .mockReturnValue(
      reads as unknown as ReturnType<typeof createSupabaseDirectClient>
    )
  jest.mocked(calculateMetricsFromProbabilityChanges).mockReturnValue([])

  const { contractsById } = await updateUserMetricPeriods(
    [FIRST_CHUNK_USER],
    undefined,
    true
  )

  const answerIdsOf = (id: string) =>
    (contractsById[id] as { answers?: { id: string }[] }).answers?.map(
      (a) => a.id
    )
  expect(answerIdsOf('c1')).toEqual(['a1', 'a2', 'a3'])
  expect(answerIdsOf('c2')).toEqual(['b1', 'b2'])
  expect(answerIdsOf('no-answers')).toEqual([])
  expect(answerIdsOf('binary')).toBeUndefined()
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

it.each([
  ['without recent activity', false],
  ['with recent activity', true],
])(
  'matches each row on its own id, whatever id its data carries (positions %s)',
  async (_name, recent) => {
    recentActivity = recent
    freshMetricsWithProfit(() => 12)
    // Written with these as the keys, the first would match no row and the
    // second would overwrite another user's position.
    idInData = { [FIRST_CHUNK_USER]: null, [userIds[1]]: 999_999 }
    await updateUserMetricPeriods(userIds)

    expect(writes).toHaveLength(2)
    expect(writes[0]).toContain(profitWriteFor(FIRST_CHUNK_USER))
    expect(writes[0]).toContain(profitWriteFor(userIds[1]))
    expect(writes[0]).not.toContain('999999')
    expect(writes[0]).not.toContain('(null,')
    expect(log.error).not.toHaveBeenCalled()
  }
)

describe('when a chunk fails', () => {
  beforeEach(() => freshMetricsWithProfit(() => 12))

  it('the nightly run writes the other chunks, then fails', async () => {
    failReadsOf = [FIRST_CHUNK_USER]
    await expect(updateUserMetricPeriods()).rejects.toThrow(
      '1 of 2 chunks of users failed: canceling statement due to statement timeout'
    )
    expect(writes).toHaveLength(1)
    expect(writes[0]).toContain(profitWriteFor(SECOND_CHUNK_USER))
  })

  it('the nightly run stops at the third failure', async () => {
    const manyUserIds = Array.from({ length: 50 }, (_, i) => `many-${i}`)
    failReadsOf = manyUserIds
    let chunksTried = 0
    jest.mocked(createSupabaseDirectClient).mockReturnValue({
      ...pg,
      map: async (sql: string, values: unknown[], convert: () => unknown) => {
        if (sql.includes('select distinct ucm.user_id\n')) return manyUserIds
        if (sql.includes('recent_activity')) chunksTried++
        return await pg.map(sql, values, convert)
      },
    } as unknown as ReturnType<typeof createSupabaseDirectClient>)

    await expect(updateUserMetricPeriods()).rejects.toThrow(
      '3 of 5 chunks of users failed (stopped early)'
    )
    expect(chunksTried).toBe(3)
  })

  it('a caller that asked for specific users gets the error itself', async () => {
    failReadsOf = [FIRST_CHUNK_USER]
    await expect(updateUserMetricPeriods(userIds)).rejects.toThrow(
      /^canceling statement due to statement timeout$/
    )
    expect(writes).toHaveLength(0)
  })
})
