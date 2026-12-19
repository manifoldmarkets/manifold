jest.mock('api/helpers/endpoint', () => ({
  APIError: jest.requireActual('common/api/utils').APIError,
}))
jest.mock('api/helpers/rate-limit', () => ({
  onlyUsersWhoCanPerformAction: (_: string, fn: unknown) => fn,
}))
jest.mock('shared/supabase/init', () => ({
  createSupabaseDirectClient: jest.fn(),
}))
jest.mock('shared/utils', () => ({
  getContract: jest.fn(),
  getUser: jest.fn(),
  log: jest.fn(),
}))
jest.mock('shared/transact-with-retries', () => ({
  runTransactionWithRetries: jest.fn(),
}))
jest.mock('shared/txn/run-txn', () => ({ runTxnInBetQueue: jest.fn() }))
jest.mock('shared/supabase/contracts', () => ({ updateContract: jest.fn() }))
jest.mock('shared/supabase/liquidity', () => ({ insertLiquidity: jest.fn() }))
jest.mock('shared/websockets/helpers', () => ({
  broadcastNewAnswer: jest.fn(),
  broadcastUpdatedAnswers: jest.fn(),
}))
jest.mock('./on-update-liquidity-provision', () => ({
  onCreateLiquidityProvision: jest.fn(),
}))

import * as contractFlags from 'common/contract'
import { LiquidityProvision } from 'common/liquidity-provision'
import { getContract, getUser } from 'shared/utils'
import { runTransactionWithRetries } from 'shared/transact-with-retries'
import { updateContract } from 'shared/supabase/contracts'
import { insertLiquidity } from 'shared/supabase/liquidity'
import { broadcastUpdatedAnswers } from 'shared/websockets/helpers'
import { addContractLiquidity } from './add-liquidity'

type AnswerRow = {
  id: string
  index: number
  contract_id: string
  user_id: string
  text: string
  created_time: string
  pool_yes: number
  pool_no: number
  prob: number
  total_liquidity: number
  subsidy_pool: number
  resolution: string | null
}

const answerRow = (id: string, index: number, resolution: string | null) =>
  ({
    id,
    index,
    contract_id: 'M',
    user_id: 'creator',
    text: id,
    created_time: '2026-01-01T00:00:00Z',
    pool_yes: 100,
    pool_no: 100,
    prob: 0.5,
    total_liquidity: 50,
    subsidy_pool: 0,
    resolution,
  } as AnswerRow)

// Rows that own pending liquidity, and the market's pending bucket, as the
// reconciliation reads them (none, unless a case says so); and the rows it
// lowered.
let owners: Record<string, unknown>[] = []
let bucket = 0
let lowered: unknown[][] = []
// What the add did, in order.
let events: string[] = []

// The two statements addSubsidyToOpenAnswers runs, honouring their predicates.
const fakeTx = (answers: AnswerRow[]) => ({
  oneOrNone: jest.fn(async (sql: string, params: unknown[]) => {
    if (/system_trading_status/.test(sql)) return { status: true }
    // The market's row lock, on a market that can keep LP shares.
    if (/from contracts where id = \$1 for update/.test(sql)) {
      events.push('lock')
      return {}
    }
    if (/update contract_liquidity/.test(sql)) {
      events.push('lower')
      lowered.push(params)
      return { liquidity_id: (params as string[])[1] }
    }
    // An add to one answer: getAnswer, then its increment.
    if (/select \* from answers where id = \$1/.test(sql))
      return answers.find((a) => a.id === (params as string[])[0]) ?? null
    if (/update answers/.test(sql)) {
      const [amount, id] = params as [number, string]
      const a = answers.find((x) => x.id === id && x.resolution === null)
      if (!a) return null
      a.subsidy_pool += amount
      a.total_liquidity += amount
      return { ...a }
    }
    throw new Error(`unexpected: ${sql}`)
  }),
  // The reconciliation's lock of the answers' rows.
  manyOrNone: jest.fn(async (sql: string) => {
    if (
      /from answers where contract_id = \$1 order by id for update/.test(sql)
    ) {
      events.push('answers')
      return []
    }
    throw new Error(`unexpected: ${sql}`)
  }),
  one: jest.fn(async (sql: string, _p?: unknown, cb?: (r: any) => unknown) => {
    if (/as resolved/.test(sql)) return { resolved: false }
    if (/subsidyPool'\)::numeric, 0\) as pending/.test(sql))
      return cb ? cb({ pending: bucket }) : { pending: bucket }
    // Whether a row carries LP shares (none here).
    if (/as units/.test(sql)) return { units: owners.length > 0 }
    throw new Error(`unexpected: ${sql}`)
  }),
  map: jest.fn(
    async (sql: string, params: unknown[], cb: (r: any) => unknown) => {
      // Rows that own pending liquidity, to reconcile.
      if (/from contract_liquidity/.test(sql))
        return owners.map((data) =>
          cb({ liquidity_id: data.id, contract_id: data.contractId, data })
        )
      if (/coalesce\(subsidy_pool, 0\) as pending/.test(sql)) {
        events.push('buckets')
        return []
      }
      if (/select id from answers/.test(sql)) {
        if (!/for update/.test(sql)) throw new Error('must lock the answers')
        const open = /resolution is null/.test(sql)
          ? answers.filter((a) => a.resolution === null)
          : answers
        return open.map((a) => cb({ id: a.id }))
      }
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

const run = async (
  contract: Record<string, unknown>,
  answers: AnswerRow[],
  answerId?: string,
  // The market as every read after the first finds it: changed (converted,
  // say) between the add's first read and its lock.
  underLock?: Record<string, unknown>
) => {
  const tx = fakeTx(answers)
  ;(runTransactionWithRetries as jest.Mock).mockImplementation(
    (fn: (t: typeof tx) => unknown) => fn(tx)
  )
  let reads = 0
  ;(getContract as jest.Mock).mockImplementation(async () => {
    events.push('read')
    return {
      id: 'M',
      creatorId: 'creator',
      mechanism: 'cpmm-multi-1',
      outcomeType: 'MULTIPLE_CHOICE',
      token: 'MANA',
      visibility: 'public',
      answers: [],
      ...(reads++ > 0 && underLock ? underLock : contract),
    }
  })
  ;(insertLiquidity as jest.Mock).mockImplementation(
    async (_: unknown, lp: Omit<LiquidityProvision, 'id'>) => ({
      liquidity_id: 'L',
      contract_id: lp.contractId,
      data: lp,
    })
  )
  const { result, continue: then } = await addContractLiquidity(
    'M',
    90,
    'whale',
    answerId
  )
  await then()
  return result
}

const contractUpdate = () =>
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
  owners = []
  bucket = 0
  lowered = []
  events = []
  jest.mocked(updateContract).mockImplementation((async () => {
    events.push('deposit')
  }) as never)
  setEarmark(true)
  setUnits(false)
  ;(getUser as jest.Mock).mockResolvedValue({ id: 'whale', balance: 1000 })
})

describe('adding liquidity to a whole independent multiple choice market', () => {
  it('splits it among the open answers as their own pending subsidy', async () => {
    const answers = [
      answerRow('A', 0, null),
      answerRow('B', 1, 'NO'),
      answerRow('C', 2, null),
      answerRow('D', 3, null),
    ]
    const liquidity = await run({ shouldAnswersSumToOne: false }, answers)

    expect(answers.map((a) => a.subsidy_pool)).toEqual([30, 0, 30, 30])
    expect(answers.map((a) => a.total_liquidity)).toEqual([80, 50, 80, 80])
    // The market's own pending subsidy is left alone.
    expect(contractUpdate()).toHaveLength(1)
    expect(Object.keys(contractUpdate()[0])).not.toContain('subsidyPool')
    expect(Object.keys(contractUpdate()[0])).toContain('totalLiquidity')
    expect(liquidity).toMatchObject({ amount: 90, answerIds: ['A', 'C', 'D'] })
    expect(liquidity.answerId).toBeUndefined()
    expect(broadcastUpdatedAnswers).toHaveBeenCalledWith(
      'M',
      expect.arrayContaining([expect.objectContaining({ id: 'A' })])
    )
  })

  it('is refused once every answer has resolved', async () => {
    const answers = [answerRow('A', 0, 'YES'), answerRow('B', 1, 'NO')]
    await expect(
      run({ shouldAnswersSumToOne: false }, answers)
    ).rejects.toThrow('This market has already resolved')
    expect(insertLiquidity).not.toHaveBeenCalled()
  })

  it("leaves a linked market's subsidy with the market", async () => {
    const answers = [answerRow('A', 0, null), answerRow('B', 1, null)]
    const liquidity = await run({ shouldAnswersSumToOne: true }, answers)

    expect(answers.map((a) => a.subsidy_pool)).toEqual([0, 0])
    expect(Object.keys(contractUpdate()[0])).toContain('subsidyPool')
    expect(liquidity.answerIds).toBeUndefined()
  })

  // The first step of the rollout: nothing an instance of the code before
  // this cannot read.
  it("goes to the market's pool and names no answers while recording is off", async () => {
    setEarmark(false)
    const answers = [
      answerRow('A', 0, null),
      answerRow('B', 1, 'NO'),
      answerRow('C', 2, null),
    ]
    const liquidity = await run({ shouldAnswersSumToOne: false }, answers)

    expect(answers.map((a) => a.subsidy_pool)).toEqual([0, 0, 0])
    expect(answers.map((a) => a.total_liquidity)).toEqual([50, 50, 50])
    expect(contractUpdate()).toHaveLength(1)
    expect(Object.keys(contractUpdate()[0])).toEqual(
      expect.arrayContaining(['subsidyPool', 'totalLiquidity'])
    )
    expect(liquidity).toMatchObject({ amount: 90 })
    expect(liquidity.answerId).toBeUndefined()
    expect(liquidity.answerIds).toBeUndefined()
    expect(broadcastUpdatedAnswers).not.toHaveBeenCalled()
  })
})

describe('adding liquidity to a market that keeps LP shares', () => {
  const binary = {
    mechanism: 'cpmm-1',
    outcomeType: 'BINARY',
    pool: { YES: 100, NO: 100 },
    p: 0.5,
  }
  const linked = { mechanism: 'cpmm-multi-2', shouldAnswersSumToOne: true }

  it("is the adder's own pending liquidity with the switch on, priced by nobody until the drizzle deploys it", async () => {
    setUnits(true)
    for (const contract of [binary, linked]) {
      jest.clearAllMocks()
      const answers = [answerRow('A', 0, null), answerRow('B', 1, null)]
      const liquidity = await run(contract, answers)
      expect(liquidity).toMatchObject({ amount: 90, shares: 0, pending: 90 })
      expect(liquidity.deploys).toBeUndefined()
      // Into the market's own bucket, as before.
      expect(Object.keys(contractUpdate()[0])).toContain('subsidyPool')
      expect(insertLiquidity).toHaveBeenCalledTimes(1)
    }
    // To one answer of a linked market: that answer's bucket, the row
    // naming it.
    jest.clearAllMocks()
    const answers = [answerRow('A', 0, null), answerRow('B', 1, null)]
    const one = await run(linked, answers, 'B')
    expect(one).toMatchObject({
      amount: 90,
      answerId: 'B',
      shares: 0,
      pending: 90,
    })
    expect(answers.map((a) => a.subsidy_pool)).toEqual([0, 90])
    expect(Object.keys(contractUpdate()[0])).not.toContain('subsidyPool')
  })

  it('is recorded as the market reads under its lock, when it was converted after the add first read it (the GPT reviewer)', async () => {
    setUnits(true)
    const answers = [answerRow('A', 0, null), answerRow('B', 1, null)]
    // Read as cpmm-multi-1 before the debit; converted to cpmm-multi-2 (by
    // the admin tool) by the time the add holds the market's row.
    const liquidity = await run(
      { mechanism: 'cpmm-multi-1', shouldAnswersSumToOne: true },
      answers,
      undefined,
      linked
    )
    // The add is its provider's own pending liquidity, as on any market that
    // keeps LP shares, not a row at par beside rows that hold shares.
    expect(liquidity).toMatchObject({ amount: 90, shares: 0, pending: 90 })
    // Read again only once the row is locked.
    expect(events).toEqual(['read', 'lock', 'read', 'deposit'])
    // The add didn't write the mechanism: it was cpmm-multi-2 already.
    expect(Object.keys(contractUpdate()[0])).not.toContain('mechanism')
  })

  it("writes main's row, with no new field, with the switch off or on a market that keeps none", async () => {
    for (const contract of [binary, linked]) {
      jest.clearAllMocks()
      const liquidity = await run(contract, [answerRow('A', 0, null)])
      expect(liquidity.shares).toBeUndefined()
      expect(liquidity.pending).toBeUndefined()
    }
    setUnits(true)
    for (const contract of [
      { mechanism: 'cpmm-multi-1', shouldAnswersSumToOne: true },
      { mechanism: 'cpmm-multi-2', shouldAnswersSumToOne: false },
    ]) {
      jest.clearAllMocks()
      const liquidity = await run(contract, [answerRow('A', 0, null)])
      expect(liquidity.shares).toBeUndefined()
      expect(liquidity.pending).toBeUndefined()
    }
  })
})

describe('an add on a market whose rows say more pending than its bucket holds', () => {
  it("brings the earlier rows down to the bucket under the market's lock before the deposit is counted (the GPT reviewer)", async () => {
    // An old scheduler put Bob's 100 in as if it were joint: the bucket is
    // empty and his row still says 100. With the switch off, the market
    // still keeps LP shares: a row carries them.
    owners = [
      {
        id: 'b1',
        userId: 'bob',
        contractId: 'M',
        createdTime: 1,
        amount: 100,
        shares: 0,
        pending: 100,
      },
    ]
    bucket = 0
    const liquidity = await run(
      {
        mechanism: 'cpmm-1',
        outcomeType: 'BINARY',
        pool: { YES: 100, NO: 100 },
        p: 0.5,
      },
      []
    )
    // Bob's row lowered from the 100 it was read as, to what is left: 0.
    expect(lowered).toEqual([['M', 'b1', 0, 100]])
    // The new deposit is the whale's own, whole.
    expect(liquidity).toMatchObject({ amount: 90, shares: 0, pending: 90 })
    // In order: the market read, its lock and the read under it, the
    // answers' lock (before their buckets are read), the reconciliation,
    // then the deposit.
    expect(events.slice(0, 7)).toEqual([
      'read',
      'lock',
      'read',
      'answers',
      'buckets',
      'lower',
      'deposit',
    ])
  })
})
