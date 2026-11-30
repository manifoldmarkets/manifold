const quietLog = () =>
  Object.assign(jest.fn(), {
    warn: jest.fn(),
    error: jest.fn(),
    info: jest.fn(),
    debug: jest.fn(),
  })
jest.mock('shared/utils', () => ({
  log: quietLog(),
  getContract: jest.fn(),
}))
jest.mock('shared/supabase/init', () => ({
  createSupabaseDirectClient: jest.fn(),
}))
jest.mock('shared/transact-with-retries', () => ({
  runTransactionWithRetries: jest.fn(),
}))
jest.mock('shared/supabase/answers', () => ({
  getAnswerForUpdate: jest.fn(),
  updateAnswer: jest.fn(),
  updateAnswers: jest.fn(),
}))
jest.mock('shared/supabase/contracts', () => ({ updateContract: jest.fn() }))
jest.mock('shared/supabase/liquidity', () => ({ insertLiquidity: jest.fn() }))
jest.mock('shared/websockets/helpers', () => ({
  broadcastUpdatedAnswers: jest.fn(),
  broadcastUpdatedContract: jest.fn(),
}))
// The price check's query is replaced; what the drizzle does with its answer
// is the real code.
jest.mock('shared/drizzle-price-snapshot', () => ({
  ...jest.requireActual('shared/drizzle-price-snapshot'),
  getDrizzlePriceSnapshot: jest.fn(),
}))

import { Answer } from 'common/answer'
import {
  cpmmMulti2SumToOneCreationPools,
  getCpmmPoolValue,
  getCpmmProbability,
  getLiquiditySharesByUser,
} from 'common/calculate-cpmm'
import * as contractFlags from 'common/contract'
import { LiquidityProvision } from 'common/liquidity-provision'
import { drizzleLiquidity } from 'scheduler/jobs/drizzle-liquidity'
import {
  DrizzlePriceCheck,
  DrizzlePriceSnapshot,
  getDrizzlePriceSnapshot,
} from 'shared/drizzle-price-snapshot'
import {
  getAnswerForUpdate,
  updateAnswer,
  updateAnswers,
} from 'shared/supabase/answers'
import { updateContract } from 'shared/supabase/contracts'
import { createSupabaseDirectClient } from 'shared/supabase/init'
import { insertLiquidity } from 'shared/supabase/liquidity'
import { runTransactionWithRetries } from 'shared/transact-with-retries'
import { getContract, log } from 'shared/utils'

const mocked = <T extends (...args: never[]) => unknown>(fn: T) =>
  fn as unknown as jest.MockedFunction<T>

const flags = contractFlags as { LP_UNITS_ENABLED: boolean }
const committedUnits = flags.LP_UNITS_ENABLED
afterAll(() => {
  flags.LP_UNITS_ENABLED = committedUnits
})

// A check that found the price at `prob` all through the window.
const at = (prob: number): DrizzlePriceCheck => ({
  probNow: prob,
  timeWeightedProb: prob,
  unbroken: true,
  referenceProbs: [prob],
})

type Market = {
  id: string
  slug: string
  mechanism: string
  outcomeType: string
  shouldAnswersSumToOne?: boolean
  pool?: { YES: number; NO: number }
  p?: number
  answers?: Answer[]
  subsidyPool: number
  uniqueBettorCount: number
}

let market: Market
let rows: LiquidityProvision[]
let snapshot: DrizzlePriceSnapshot | undefined
// The answers listed for the drizzle's second phase.
let pendingAnswers: Answer[]

const tx = {
  oneOrNone: jest.fn(async (sql: string, params: unknown[]) => {
    if (/update contract_liquidity/.test(sql)) {
      const [, id, pending, shares, deploys, before] = params as [
        string,
        string,
        number,
        number,
        string,
        number
      ]
      const row = rows.find((l) => l.id === id)
      if (!row || row.pending !== before) return null
      Object.assign(row, { pending, shares, deploys: JSON.parse(deploys) })
      return { liquidity_id: id }
    }
    if (sql.includes('select mechanism'))
      return {
        mechanism: market.mechanism,
        sums_to_one: market.shouldAnswersSumToOne ?? null,
      }
    // The market's pending, or an answer's, lowered by what it gave, as
    // takeOffPending writes it: never below 0, 0 within a rounding where
    // all of it went, and nothing more than a rounding below 0.
    const takenOff = (stored: number) => {
      const [, gave, all, slack] = params as [string, number, boolean, number]
      const left = stored - gave
      if (left < -slack) return undefined
      return all && left <= slack ? 0 : Math.max(0, left)
    }
    if (/update contracts/.test(sql)) {
      const after = takenOff(market.subsidyPool)
      if (after === undefined) return null
      market.subsidyPool = after
      return { subsidy_pool: market.subsidyPool }
    }
    if (/update answers/.test(sql)) {
      const a = market.answers!.find((x) => x.id === params[0])!
      const after = takenOff(a.subsidyPool ?? 0)
      if (after === undefined) return null
      a.subsidyPool = after
      return { subsidy_pool: a.subsidyPool }
    }
    return {}
  }),
  one: jest.fn(async (sql: string, _params?: unknown[]) => {
    if (sql.includes('as units'))
      return { units: rows.some((l) => l.shares !== undefined) }
    throw new Error(`unexpected: ${sql}`)
  }),
  map: jest.fn(async (sql: string) => {
    if (/from contract_liquidity/.test(sql)) return rows.map((l) => ({ ...l }))
    throw new Error(`unexpected: ${sql}`)
  }),
  // The answers' row locks, taken after the market's.
  manyOrNone: jest.fn(async (sql: string, _params: unknown[]) => {
    if (
      /^select 1 from answers where contract_id = \$1 order by id for update$/.test(
        sql
      )
    )
      return []
    throw new Error(`unexpected: ${sql}`)
  }),
}
const pg = {
  manyOrNone: jest.fn(async () => [{ id: market.id }]),
  map: jest.fn(async () => pendingAnswers),
  tx: jest.fn(async (fn: (t: typeof tx) => unknown) => fn(tx)),
}

const par = (userId: string, amount: number, id = userId) =>
  ({
    id,
    userId,
    amount,
    contractId: 'M',
    createdTime: 1,
  } as LiquidityProvision)
const add = (userId: string, amount: number, id: string, answerId?: string) =>
  ({
    ...par(userId, amount, id),
    shares: 0,
    pending: amount,
    ...(answerId ? { answerId } : {}),
  } as LiquidityProvision)

const binaryMarket = (subsidyPool: number): Market => ({
  id: 'M',
  slug: 'm',
  mechanism: 'cpmm-1',
  outcomeType: 'BINARY',
  pool: { YES: 1000, NO: 1000 },
  p: 0.5,
  subsidyPool,
  uniqueBettorCount: 10,
})

beforeEach(() => {
  jest.clearAllMocks()
  // A run's joint part: half the drizzle's pace.
  jest.spyOn(Math, 'random').mockReturnValue(0.5)
  flags.LP_UNITS_ENABLED = false
  pendingAnswers = []
  snapshot = { market: at(0.5), answers: {}, answerAddedInWindow: false }
  mocked(createSupabaseDirectClient).mockReturnValue(pg as never)
  mocked(runTransactionWithRetries).mockImplementation((async (
    fn: (t: typeof tx) => unknown
  ) => fn(tx)) as never)
  mocked(getContract).mockImplementation((async () =>
    structuredClone(market)) as never)
  mocked(getDrizzlePriceSnapshot).mockImplementation(
    (async () => snapshot) as never
  )
  // What the drizzle writes, applied to the market it reads next.
  mocked(updateContract).mockImplementation((async (
    _tx: unknown,
    _id: string,
    update: Partial<Market> & { subsidyPool?: unknown }
  ) => {
    const { subsidyPool, ...rest } = update
    Object.assign(market, rest)
    if (typeof subsidyPool === 'number') market.subsidyPool = subsidyPool
    return market
  }) as never)
  mocked(updateAnswers).mockImplementation((async (
    _tx: unknown,
    _id: string,
    updates: (Partial<Answer> & { id: string })[]
  ) => {
    for (const u of updates)
      Object.assign(market.answers!.find((a) => a.id === u.id)!, u)
  }) as never)
  mocked(insertLiquidity).mockImplementation((async (
    _tx: unknown,
    lp: Omit<LiquidityProvision, 'id'>
  ) => {
    const saved = { ...lp, id: `adj-${rows.length}` } as LiquidityProvision
    rows.push(saved)
    return { liquidity_id: saved.id, contract_id: 'M', data: saved }
  }) as never)
})
afterEach(() => {
  jest.restoreAllMocks()
})

const rowUpdates = () =>
  tx.oneOrNone.mock.calls.filter(([sql]) =>
    /update contract_liquidity/.test(sql as string)
  )

describe('the drizzle on a market that keeps LP shares', () => {
  it("issues each quarter of an add LP shares at the pool's value before the run, and leaves everyone else's value alone", async () => {
    // A's 1,000 at par in a pool worth 1,000 at 50%; B adds 100.
    market = binaryMarket(100)
    rows = [par('a', 1000), add('b', 100, 'b1')]
    for (let run = 0; run < 4; run++) {
      const before = {
        value: getCpmmPoolValue(market.pool!, market.p!, 0),
        shares: getLiquiditySharesByUser(rows),
      }
      await drizzleLiquidity()
      const b = rows.find((l) => l.id === 'b1')!
      // A quarter, at the price a share had before it went in.
      const totalShares = before.shares.a + before.shares.b
      expect(b.deploys).toHaveLength(run + 1)
      expect(b.deploys![run].amount).toBe(25)
      expect(b.deploys![run].shares).toBeCloseTo(
        (25 * totalShares) / before.value,
        9
      )
      expect(b.pending).toBe(75 - 25 * run)
      expect(market.subsidyPool).toBe(75 - 25 * run)
      // The pool took the quarter, at the same price.
      expect(market.pool!.YES).toBeCloseTo(1000 + 25 * (run + 1), 9)
      expect(getCpmmProbability(market.pool!, market.p!)).toBeCloseTo(0.5, 12)
    }
    // B holds shares worth the 100 it put in; A's are worth its 1,000.
    const shares = getLiquiditySharesByUser(rows)
    const value = getCpmmPoolValue(market.pool!, market.p!, 0)
    const total = shares.a + shares.b
    expect((shares.b * value) / total).toBeCloseTo(100, 9)
    expect((shares.a * value) / total).toBeCloseTo(1000, 9)
    // Its amount, what a cancellation refunds, is unchanged.
    expect(rows.find((l) => l.id === 'b1')!.amount).toBe(100)
  })

  it('locks the market row first, then its answers, then reads the prices, then the market and its rows', async () => {
    market = binaryMarket(100)
    rows = [par('a', 1000), add('b', 100, 'b1')]
    await drizzleLiquidity()
    expect(tx.oneOrNone.mock.calls[0][0]).toMatch(
      /^select 1 from contracts where id = \$1 for update$/
    )
    expect(tx.manyOrNone.mock.calls[0]).toEqual([
      'select 1 from answers where contract_id = $1 order by id for update',
      [market.id],
    ])
    const lock = tx.oneOrNone.mock.invocationCallOrder[0]
    const answerLocks = tx.manyOrNone.mock.invocationCallOrder[0]
    const prices = mocked(getDrizzlePriceSnapshot).mock.invocationCallOrder[0]
    const read = mocked(getContract).mock.invocationCallOrder[0]
    const rowsRead = tx.map.mock.invocationCallOrder[0]
    expect(lock).toBeLessThan(answerLocks)
    expect(answerLocks).toBeLessThan(prices)
    expect(lock).toBeLessThan(prices)
    expect(prices).toBeLessThan(read)
    expect(read).toBeLessThan(rowsRead)
    // Each row's pending is lowered from what it was read as (a double, so
    // to within 1e-12 of what is stored).
    const [sql, params] = rowUpdates()[0] as [string, unknown[]]
    expect(sql).toMatch(
      /abs\(\(data->>'pending'\)::numeric - \$6::numeric\)\s+<= 1e-12 \* greatest\(1, abs\(\$6::numeric\)\)/
    )
    expect(params[5]).toBe(100)
  })

  it('writes nothing while the prices have not settled', async () => {
    market = binaryMarket(100)
    rows = [par('a', 1000), add('b', 100, 'b1')]
    // The price has sat far from where it is for the window.
    snapshot = {
      market: { ...at(0.5), timeWeightedProb: 0.8, referenceProbs: [0.8] },
      answers: {},
      answerAddedInWindow: false,
    }
    await drizzleLiquidity()
    expect(updateContract).not.toHaveBeenCalled()
    expect(rowUpdates()).toHaveLength(0)
    expect(insertLiquidity).not.toHaveBeenCalled()
    expect(rows.find((l) => l.id === 'b1')).toMatchObject({
      pending: 100,
      shares: 0,
    })
    expect(
      mocked(log).mock.calls.some((c) => c.join(' ').includes('pending:'))
    ).toBe(true)
    // Nor without a check of the market at all.
    snapshot = undefined
    await drizzleLiquidity()
    expect(updateContract).not.toHaveBeenCalled()
    expect(rowUpdates()).toHaveLength(0)
  })

  it('writes nothing when its check of the prices took too long', async () => {
    market = binaryMarket(100)
    rows = [par('a', 1000), add('b', 100, 'b1')]
    // The check began at 0; the writes would come 2.5 seconds after.
    let clock = 0
    jest.spyOn(performance, 'now').mockImplementation(() => {
      const t = clock
      clock += 2500
      return t
    })
    await drizzleLiquidity()
    expect(updateContract).not.toHaveBeenCalled()
    expect(rowUpdates()).toHaveLength(0)
    expect(insertLiquidity).not.toHaveBeenCalled()
    expect(
      mocked(log).mock.calls.some((c) =>
        c.join(' ').includes('a check that took too long')
      )
    ).toBe(true)
  })

  it('grants the first provider the pools before issuing, where nobody holds shares', async () => {
    // A took out all it put in and holds no shares; the pool is still
    // worth 1,000, which resolution would pay A.
    market = binaryMarket(100)
    rows = [
      par('a', 1000, 'a1'),
      { ...par('a', -1000, 'a2'), shares: -1000 },
      add('b', 100, 'b1'),
    ]
    await drizzleLiquidity()
    const inserted = mocked(insertLiquidity).mock.calls.map(([, lp]) => lp)
    expect(inserted).toEqual([
      expect.objectContaining({ userId: 'a', amount: 0, shares: 1000 }),
    ])
    expect(callOrder(insertLiquidity)[0]).toBeLessThan(
      tx.oneOrNone.mock.invocationCallOrder[
        tx.oneOrNone.mock.calls.findIndex(([sql]) =>
          /update contract_liquidity/.test(sql as string)
        )
      ]
    )
    // B's quarter is issued at the price the grant sets: 25 of 1,025.
    expect(rows.find((l) => l.id === 'b1')!.shares).toBeCloseTo(25, 9)
  })

  it('with the switch on and no row carrying shares, drizzles the joint pending at its pace and issues nothing', async () => {
    flags.LP_UNITS_ENABLED = true
    market = binaryMarket(100)
    rows = [par('a', 1000), par('b', 100)]
    await drizzleLiquidity()
    // No need to look for rows with shares.
    expect(tx.one).not.toHaveBeenCalled()
    // Half the pace of 0.3: 15 of the 100.
    expect(market.subsidyPool).toBeCloseTo(85, 9)
    expect(market.pool!.YES).toBeCloseTo(1015, 9)
    expect(rowUpdates()).toHaveLength(0)
    expect(insertLiquidity).not.toHaveBeenCalled()
  })

  describe('a linked market', () => {
    const linked = (subsidyPool: number, answerSubsidy: number): Market => {
      const pools = cpmmMulti2SumToOneCreationPools([0.5, 0.5], 2000)
      return {
        id: 'M',
        slug: 'm',
        mechanism: 'cpmm-multi-2',
        outcomeType: 'MULTIPLE_CHOICE',
        shouldAnswersSumToOne: true,
        subsidyPool,
        uniqueBettorCount: 10,
        answers: pools.map(
          (x, i) =>
            ({
              id: 'a' + i,
              contractId: 'M',
              text: 'a' + i,
              poolYes: x.poolYes,
              poolNo: x.poolNo,
              p: x.p,
              prob: 0.5,
              subsidyPool: i === 0 ? answerSubsidy : 0,
            } as Answer)
        ),
      }
    }
    beforeEach(() => {
      snapshot = {
        answers: { a0: at(0.5), a1: at(0.5) },
        answerAddedInWindow: false,
      }
    })

    it("deploys every bucket in one run, the answers' too, and the second phase leaves its answers alone", async () => {
      // 40 of the market's own pending is joint; Bob's 100 is to one answer.
      market = linked(40, 100)
      rows = [{ ...par('house', 2000) }, add('bob', 100, 'b1', 'a0')]
      pendingAnswers = [market.answers![0]]
      await drizzleLiquidity()
      // The joint 40 at half the pace, Bob's quarter into his answer.
      expect(market.subsidyPool).toBeCloseTo(40 - 40 * 0.5 * 0.3, 9)
      expect(market.answers![0].subsidyPool).toBe(75)
      const bob = rows.find((l) => l.id === 'b1')!
      expect(bob.pending).toBe(75)
      expect(bob.deploys).toHaveLength(1)
      expect(bob.shares).toBeGreaterThan(0)
      // The prices held, and every answer was written with the same fields
      // (its pending is taken off in SQL, apart).
      for (const a of market.answers!)
        expect(
          getCpmmProbability({ YES: a.poolYes, NO: a.poolNo }, a.p)
        ).toBeCloseTo(0.5, 12)
      const [, , updates] = mocked(updateAnswers).mock.calls[0]
      expect(updates.map((u) => Object.keys(u).sort())).toEqual([
        ['id', 'p', 'poolNo', 'poolYes', 'prob'],
        ['id', 'p', 'poolNo', 'poolYes', 'prob'],
      ])
      // Nothing of the second phase's.
      expect(getAnswerForUpdate).not.toHaveBeenCalled()
      expect(updateAnswer).not.toHaveBeenCalled()
    })

    it('holds every bucket while an answer added in the window has not settled', async () => {
      market = linked(40, 100)
      rows = [{ ...par('house', 2000) }, add('bob', 100, 'b1', 'a0')]
      snapshot = { ...snapshot!, answerAddedInWindow: true }
      await drizzleLiquidity()
      expect(updateAnswers).not.toHaveBeenCalled()
      expect(updateContract).not.toHaveBeenCalled()
      expect(rowUpdates()).toHaveLength(0)
    })

    it("leaves an answer's own pending to the second phase on a market that keeps no LP shares", async () => {
      market = linked(0, 100)
      rows = [{ ...par('house', 2000) }, par('bob', 100, 'b1')]
      pendingAnswers = [market.answers![0]]
      mocked(getAnswerForUpdate).mockImplementation(
        (async () => market.answers![0]) as never
      )
      await drizzleLiquidity()
      expect(getAnswerForUpdate).toHaveBeenCalledTimes(1)
    })
  })
})

const callOrder = (fn: (...args: never[]) => unknown) =>
  (fn as unknown as jest.Mock).mock.invocationCallOrder

describe('the drizzle on a market that keeps LP shares, at the threshold (finding 14)', () => {
  it('puts in a row of its provider’s own pending at or under the threshold, whole', async () => {
    market = binaryMarket(5e-8)
    rows = [par('a', 1000), add('b', 5e-8, 'b1')]
    await drizzleLiquidity()
    const b = rows.find((l) => l.id === 'b1')!
    expect(b.pending).toBe(0)
    expect(b.deploys).toHaveLength(1)
    expect(b.deploys![0].amount).toBe(5e-8)
  })
})
