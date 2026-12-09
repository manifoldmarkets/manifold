jest.mock('shared/utils', () => ({
  getContract: jest.fn(),
  getContractSupabase: jest.fn(),
  isProd: () => false,
}))
jest.mock('shared/supabase/init', () => ({
  createSupabaseDirectClient: jest.fn(),
}))
jest.mock('shared/transact-with-retries', () => ({
  runTransactionWithRetries: jest.fn(),
}))
jest.mock('shared/supabase/contracts', () => ({ updateContract: jest.fn() }))
jest.mock('shared/supabase/liquidity', () => ({ insertLiquidity: jest.fn() }))
jest.mock('shared/websockets/helpers', () => ({
  broadcastNewAnswer: jest.fn(),
  broadcastUpdatedAnswers: jest.fn(),
}))

import { DEV_HOUSE_LIQUIDITY_PROVIDER_ID } from 'common/antes'
import * as contractFlags from 'common/contract'
import { createSupabaseDirectClient } from 'shared/supabase/init'
import { updateContract } from 'shared/supabase/contracts'
import { insertLiquidity } from 'shared/supabase/liquidity'
import { runTransactionWithRetries } from 'shared/transact-with-retries'
import { getContract, getContractSupabase } from 'shared/utils'
import { broadcastUpdatedAnswers } from 'shared/websockets/helpers'
import { addHouseSubsidy, addHouseSubsidyToAnswer } from './add-house-subsidy'

type AnswerRow = {
  id: string
  index: number
  contract_id: string
  created_time: string
  pool_yes: number
  pool_no: number
  total_liquidity: number
  subsidy_pool: number
  resolution: string | null
}

const answerRow = (id: string, index: number, resolution: string | null) =>
  ({
    id,
    index,
    contract_id: 'M',
    created_time: '2026-01-01T00:00:00Z',
    pool_yes: 100,
    pool_no: 100,
    total_liquidity: 50,
    subsidy_pool: 0,
    resolution,
  } as AnswerRow)

// Whether the market reads as resolved under its lock.
let resolvedUnderLock = false
// The market as it is under its lock, where a case says it differs from
// the read before it; otherwise the same.
let lockedContract: Record<string, unknown> | undefined
// Whether a row carries LP shares.
let carriesShares = false
beforeEach(() => {
  lockedContract = undefined
  carriesShares = false
  ;(getContract as jest.Mock).mockImplementation(
    async (_tx: unknown, id: string) =>
      lockedContract ?? (getContractSupabase as jest.Mock)(id)
  )
})

// The market's row lock, and the two statements addSubsidyToOpenAnswers runs.
const fakeTx = (answers: AnswerRow[]) => ({
  none: jest.fn(async () => undefined),
  // Whether a row carries LP shares (none here).
  one: jest.fn(async (sql: string) => {
    if (/as units/.test(sql)) return { units: carriesShares }
    throw new Error(`unexpected: ${sql}`)
  }),
  oneOrNone: jest.fn(async (sql: string, params: unknown[]) => {
    if (/as resolved/.test(sql)) return { resolved: resolvedUnderLock }
    if (/from contracts where id = \$1 for update/.test(sql)) return {}
    if (/update answers/.test(sql)) return { id: (params as string[])[1] }
    throw new Error(`unexpected: ${sql}`)
  }),
  map: jest.fn(
    async (sql: string, params: unknown[], cb: (r: any) => unknown) => {
      // Rows that own pending liquidity, to reconcile (none here).
      if (/from contract_liquidity/.test(sql)) return []
      if (/select id from answers/.test(sql))
        return answers
          .filter((a) => a.resolution === null)
          .map((a) => cb({ id: a.id }))
      if (/update answers/.test(sql)) {
        const [share, ids] = params as [number, string[]]
        const updated = answers.filter((a) => ids.includes(a.id))
        for (const a of updated) {
          a.subsidy_pool += share
          a.total_liquidity += share
        }
        return updated.map((a) => cb({ ...a }))
      }
      throw new Error(`unexpected: ${sql}`)
    }
  ),
})

const run = async (contract: Record<string, unknown>, answers: AnswerRow[]) => {
  const tx = fakeTx(answers)
  ;(runTransactionWithRetries as jest.Mock).mockImplementation(
    (fn: (t: typeof tx) => unknown) => fn(tx)
  )
  ;(createSupabaseDirectClient as jest.Mock).mockReturnValue({
    tx: (fn: (t: typeof tx) => unknown) => fn(tx),
  })
  ;(getContractSupabase as jest.Mock).mockResolvedValue({
    id: 'M',
    outcomeType: 'MULTIPLE_CHOICE',
    answers: [],
    ...contract,
  })
  await addHouseSubsidy('M', 60)
}

const insertedProvisions = () =>
  (insertLiquidity as jest.Mock).mock.calls.map(([, lp]) => lp)
const contractUpdates = () =>
  (updateContract as jest.Mock).mock.calls.map(([, , update]) => update)

// Whether whole-market liquidity is recorded with its answers, and whether
// adds are recorded as their provider's own pending liquidity. Set for each
// case, so the cases hold whichever way the constants are committed.
const flags = contractFlags as {
  INDEPENDENT_LIQUIDITY_EARMARK_ENABLED: boolean
  LP_UNITS_ENABLED: boolean
}
const committedEarmark = flags.INDEPENDENT_LIQUIDITY_EARMARK_ENABLED
const committedUnits = flags.LP_UNITS_ENABLED
const setEarmark = (on: boolean) => {
  flags.INDEPENDENT_LIQUIDITY_EARMARK_ENABLED = on
}
const setUnits = (on: boolean) => {
  flags.LP_UNITS_ENABLED = on
}
afterAll(() => {
  setEarmark(committedEarmark)
  setUnits(committedUnits)
})

beforeEach(() => {
  jest.clearAllMocks()
  resolvedUnderLock = false
  setEarmark(true)
  setUnits(false)
})

const binary = {
  mechanism: 'cpmm-1',
  outcomeType: 'BINARY',
  pool: { YES: 100, NO: 100 },
  p: 0.5,
}
const linked = { mechanism: 'cpmm-multi-2', shouldAnswersSumToOne: true }

describe("the house's liquidity on a market that keeps LP shares", () => {
  it("is the house's own pending liquidity with the switch on, with no shares until it is deployed", async () => {
    setUnits(true)
    for (const contract of [binary, linked]) {
      jest.clearAllMocks()
      await run(contract, [])
      expect(insertedProvisions()).toEqual([
        expect.objectContaining({
          userId: DEV_HOUSE_LIQUIDITY_PROVIDER_ID,
          amount: 60,
          shares: 0,
          pending: 60,
        }),
      ])
      // Into the market's own bucket, as before.
      expect(contractUpdates()).toEqual([
        {
          subsidyPool: expect.anything(),
          totalLiquidity: expect.anything(),
        },
      ])
    }
    // To one answer of a linked market: that answer's bucket.
    jest.clearAllMocks()
    const tx = fakeTx([])
    ;(createSupabaseDirectClient as jest.Mock).mockReturnValue({
      tx: (fn: (t: typeof tx) => unknown) => fn(tx),
    })
    ;(getContractSupabase as jest.Mock).mockResolvedValue({
      id: 'M',
      outcomeType: 'MULTIPLE_CHOICE',
      answers: [],
      ...linked,
    })
    await addHouseSubsidyToAnswer('M', 'A', 20)
    expect(insertedProvisions()).toEqual([
      expect.objectContaining({
        answerId: 'A',
        amount: 20,
        shares: 0,
        pending: 20,
      }),
    ])
  })

  it("writes main's row, with no new field, with the switch off or on a market that keeps none", async () => {
    // The switch off: binary and linked.
    for (const contract of [binary, linked]) {
      jest.clearAllMocks()
      await run(contract, [])
      expect(insertedProvisions()).toHaveLength(1)
      expect(insertedProvisions()[0].shares).toBeUndefined()
      expect(insertedProvisions()[0].pending).toBeUndefined()
    }
    // The switch on, a market that keeps no LP shares: a cpmm-multi-1
    // market whose answers sum to one, and an independent one.
    setUnits(true)
    for (const contract of [
      { mechanism: 'cpmm-multi-1', shouldAnswersSumToOne: true },
      { mechanism: 'cpmm-multi-2', shouldAnswersSumToOne: false },
    ]) {
      jest.clearAllMocks()
      await run(contract, [answerRow('A', 0, null)])
      expect(insertedProvisions()).toHaveLength(1)
      expect(insertedProvisions()[0].shares).toBeUndefined()
      expect(insertedProvisions()[0].pending).toBeUndefined()
    }
  })

  it("checks only the answer it subsidises on a market whose answers don't sum to one", async () => {
    // The first reviewer's: one answer of an independent market resolved
    // left every other answer without its subsidy.
    const tx = fakeTx([])
    ;(createSupabaseDirectClient as jest.Mock).mockReturnValue({
      tx: (fn: (t: typeof tx) => unknown) => fn(tx),
    })
    ;(getContractSupabase as jest.Mock).mockResolvedValue({
      id: 'M',
      mechanism: 'cpmm-multi-2',
      outcomeType: 'MULTIPLE_CHOICE',
      shouldAnswersSumToOne: false,
      answers: [],
    })
    await addHouseSubsidyToAnswer('M', 'A', 20)
    // The lock in a statement of its own, then the check: one that waited
    // for the lock would read as of before a resolution that committed
    // meanwhile (READ COMMITTED; the GPT reviewer's).
    const calls = tx.oneOrNone.mock.calls as unknown as [string, unknown[]][]
    expect(calls[0][0]).toMatch(
      /^select 1 from contracts where id = \$1 for update$/
    )
    const [sql, params] = calls[1]
    expect(sql).not.toMatch(/for update/)
    // The answer is funded only if it is still open.
    expect(calls[2][0].replace(/\s+/g, ' ')).toMatch(
      /and resolution is null and resolution_time is null returning id/
    )
    expect(sql.replace(/\s+/g, ' ')).toMatch(
      /\$2 and exists .*\(\$3::text is null or id = \$3\)/
    )
    expect(params).toEqual(['M', true, 'A'])
    expect(insertedProvisions()).toHaveLength(1)
    // The whole market's subsidy checks every answer.
    await run(
      {
        mechanism: 'cpmm-1',
        outcomeType: 'BINARY',
        pool: { YES: 100, NO: 100 },
        p: 0.5,
      },
      []
    )
    expect(
      (createSupabaseDirectClient as jest.Mock).mock.results.length
    ).toBeGreaterThan(0)
  })

  it("gives an independent market's open answers the whole-market subsidy unless the market itself resolved", async () => {
    // Its other answers resolving leaves the open ones theirs (the first
    // reviewer's); resolving the whole market leaves every answer's own
    // resolution unset, which only the market's shows (the second's).
    const answers = [answerRow('A', 0, null), answerRow('B', 1, 'YES')]
    await run(
      { mechanism: 'cpmm-multi-1', shouldAnswersSumToOne: false },
      answers
    )
    expect(answers.map((a) => a.subsidy_pool)).toEqual([60, 0])
    const call = (runTransactionWithRetries as jest.Mock).mock.calls.length
    expect(call).toBeGreaterThan(0)
    jest.clearAllMocks()
    resolvedUnderLock = true
    const again = [answerRow('A', 0, null)]
    await run(
      { mechanism: 'cpmm-multi-1', shouldAnswersSumToOne: false },
      again
    )
    expect(again[0].subsidy_pool).toBe(0)
    expect(insertedProvisions()).toHaveLength(0)
  })

  it('adds nothing to a market that resolved before it took the lock', async () => {
    // Shares priced at a resolved market's pools, its pending liquidity
    // paid out, would claim what an unresolve restores (both reviewers').
    resolvedUnderLock = true
    for (const contract of [
      {
        mechanism: 'cpmm-1',
        outcomeType: 'BINARY',
        pool: { YES: 100, NO: 100 },
        p: 0.5,
      },
      { mechanism: 'cpmm-multi-2', shouldAnswersSumToOne: true },
    ])
      await run(contract, [])
    expect(insertedProvisions()).toHaveLength(0)
    expect(contractUpdates()).toHaveLength(0)
  })
})

describe("the house's liquidity for a boost", () => {
  it("goes to an independent market's open answers in equal shares", async () => {
    const answers = [
      answerRow('A', 0, null),
      answerRow('B', 1, 'YES'),
      answerRow('C', 2, null),
    ]
    await run(
      { mechanism: 'cpmm-multi-1', shouldAnswersSumToOne: false },
      answers
    )

    expect(answers.map((a) => a.subsidy_pool)).toEqual([30, 0, 30])
    expect(insertedProvisions()).toEqual([
      expect.objectContaining({
        userId: DEV_HOUSE_LIQUIDITY_PROVIDER_ID,
        amount: 60,
        answerIds: ['A', 'C'],
      }),
    ])
    expect(insertedProvisions()[0].answerId).toBeUndefined()
    expect(contractUpdates()).toHaveLength(1)
    expect(Object.keys(contractUpdates()[0])).toEqual(['totalLiquidity'])
    expect(broadcastUpdatedAnswers).toHaveBeenCalledTimes(1)
  })

  it('adds nothing once every answer has resolved', async () => {
    const answers = [answerRow('A', 0, 'YES'), answerRow('B', 1, 'NO')]
    await run(
      { mechanism: 'cpmm-multi-1', shouldAnswersSumToOne: false },
      answers
    )

    expect(insertLiquidity).not.toHaveBeenCalled()
    expect(updateContract).not.toHaveBeenCalled()
    expect(broadcastUpdatedAnswers).not.toHaveBeenCalled()
  })

  it("stays with a binary market's own pending subsidy", async () => {
    await run({ mechanism: 'cpmm-1', outcomeType: 'BINARY', pool: {} }, [])

    expect(insertedProvisions()[0].answerIds).toBeUndefined()
    expect(Object.keys(contractUpdates()[0]).sort()).toEqual([
      'subsidyPool',
      'totalLiquidity',
    ])
  })

  // The first step of the rollout: nothing an instance of the code before
  // this cannot read.
  it("goes to an independent market's pool and names no answers while recording is off", async () => {
    setEarmark(false)
    const answers = [answerRow('A', 0, null), answerRow('B', 1, null)]
    await run(
      { mechanism: 'cpmm-multi-1', shouldAnswersSumToOne: false },
      answers
    )

    expect(answers.map((a) => a.subsidy_pool)).toEqual([0, 0])
    expect(insertedProvisions()).toEqual([
      expect.objectContaining({
        userId: DEV_HOUSE_LIQUIDITY_PROVIDER_ID,
        amount: 60,
      }),
    ])
    expect(insertedProvisions()[0].answerId).toBeUndefined()
    expect(insertedProvisions()[0].answerIds).toBeUndefined()
    expect(Object.keys(contractUpdates()[0]).sort()).toEqual([
      'subsidyPool',
      'totalLiquidity',
    ])
    expect(broadcastUpdatedAnswers).not.toHaveBeenCalled()
  })
})

describe("the house's add, read under the market's lock (finding 8)", () => {
  it('records its row by the market as it is under the lock, not as it was read before it', async () => {
    // Read before the lock: a cpmm-multi-1 market. Under it: converted to
    // cpmm-multi-2 by a user's add, whose row carries LP shares.
    lockedContract = {
      id: 'M',
      outcomeType: 'MULTIPLE_CHOICE',
      mechanism: 'cpmm-multi-2',
      shouldAnswersSumToOne: true,
      answers: [],
    }
    carriesShares = true
    await run({ mechanism: 'cpmm-multi-1', shouldAnswersSumToOne: true }, [
      answerRow('a', 0, null),
      answerRow('b', 1, null),
    ])
    expect(insertedProvisions()).toEqual([
      expect.objectContaining({ amount: 60, shares: 0, pending: 60 }),
    ])
  })
})
