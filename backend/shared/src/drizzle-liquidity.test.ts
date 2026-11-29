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
jest.mock('shared/websockets/helpers', () => ({
  broadcastUpdatedAnswers: jest.fn(),
}))
// The price check's query is replaced; what the drizzle does with its answer
// is the real code.
jest.mock('shared/drizzle-price-snapshot', () => ({
  ...jest.requireActual('shared/drizzle-price-snapshot'),
  getDrizzlePriceSnapshot: jest.fn(),
}))

import { Answer } from 'common/answer'
import { getCpmmProbability } from 'common/calculate-cpmm'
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
import { runTransactionWithRetries } from 'shared/transact-with-retries'
import { getContract, log } from 'shared/utils'

const mocked = <T extends (...args: never[]) => unknown>(fn: T) =>
  fn as unknown as jest.MockedFunction<T>

// A check that found the price at `prob` all through the window.
const at = (prob: number): DrizzlePriceCheck => ({
  probNow: prob,
  timeWeightedProb: prob,
  unbroken: true,
  referenceProbs: [prob],
})
const snapshot = (
  over: Partial<DrizzlePriceSnapshot>
): DrizzlePriceSnapshot => ({
  answers: {},
  answerAddedInWindow: false,
  ...over,
})

const binary = (id: string, prob: number, subsidyPool: number) => ({
  id,
  slug: id,
  mechanism: 'cpmm-1',
  pool: { YES: 1000 * (1 - prob), NO: 1000 * prob },
  p: 0.5,
  subsidyPool,
  uniqueBettorCount: 10,
})
const answer = (
  id: string,
  contractId: string,
  prob: number,
  subsidyPool = 0
) =>
  ({
    id,
    contractId,
    text: id,
    poolYes: 1000 * (1 - prob),
    poolNo: 1000 * prob,
    p: 0.5,
    prob,
    subsidyPool,
  } as unknown as Answer)
const multi = (
  id: string,
  sumsToOne: boolean,
  answers: Answer[],
  subsidyPool: number,
  mechanism = 'cpmm-multi-2'
) => ({
  id,
  slug: id,
  mechanism,
  shouldAnswersSumToOne: sumsToOne,
  answers,
  subsidyPool,
  uniqueBettorCount: 10,
})
type Market = ReturnType<typeof binary> | ReturnType<typeof multi>

// The markets as the drizzle's transactions read them, the answers with
// their own pending liquidity, and the price check of each market.
let markets: { [id: string]: Market }
let pendingAnswers: Answer[]
let snapshots: { [contractId: string]: DrizzlePriceSnapshot | Error }

const tx = {
  oneOrNone: jest.fn(async (sql: string, params: unknown[]) => {
    if (sql.includes('select mechanism'))
      return { mechanism: markets[params[0] as string]?.mechanism }
    return { subsidy_pool: 0 }
  }),
}
const pg = {
  manyOrNone: jest.fn(async () =>
    Object.values(markets)
      .filter((m) => m.subsidyPool > 1e-7)
      .map((m) => ({ id: m.id }))
  ),
  map: jest.fn(async () => pendingAnswers),
  tx: jest.fn(async (fn: (t: typeof tx) => unknown) => fn(tx)),
}

beforeEach(() => {
  jest.clearAllMocks()
  jest.spyOn(Math, 'random').mockReturnValue(0.5)
  markets = {}
  pendingAnswers = []
  snapshots = {}
  mocked(createSupabaseDirectClient).mockReturnValue(pg as never)
  mocked(runTransactionWithRetries).mockImplementation((async (
    fn: (t: typeof tx) => unknown
  ) => fn(tx)) as never)
  mocked(getContract).mockImplementation(
    (async (_pg: unknown, id: string) => markets[id]) as never
  )
  mocked(getAnswerForUpdate).mockImplementation((async (
    _tx: unknown,
    id: string
  ) => pendingAnswers.find((a) => a.id === id)) as never)
  mocked(getDrizzlePriceSnapshot).mockImplementation((async (
    _pg: unknown,
    id: string
  ) => {
    const found = snapshots[id]
    if (found instanceof Error) throw found
    return found
  }) as never)
})
afterEach(() => {
  jest.restoreAllMocks()
})

const logged = (text: string) =>
  mocked(log).mock.calls.some((call) => call.join(' ').includes(text))
const loggedErrors = () => (log.error as unknown as jest.Mock).mock.calls

// What the drizzle wrote to the markets.
type ContractWrite = {
  subsidyPool?: number
  pool?: { YES: number; NO: number }
  p?: number
}
const contractWrites = () =>
  mocked(updateContract).mock.calls.map(([, id, update]) => ({
    id,
    update: update as ContractWrite,
  }))

describe("the drizzle of a market's pending liquidity", () => {
  it('goes in where the price is where it has been', async () => {
    markets.b = binary('b', 0.4, 100)
    snapshots.b = snapshot({ market: at(0.4) })
    await drizzleLiquidity()

    // Half of 30% of the 100 pending, at 40%.
    expect(updateContract).toHaveBeenCalledTimes(1)
    const [{ id, update }] = contractWrites()
    expect(id).toBe('b')
    expect(update.subsidyPool).toBeCloseTo(85, 9)
    expect(update.pool).toEqual({ YES: 615, NO: 415 })
    expect(
      getCpmmProbability(update.pool ?? { YES: 0, NO: 0 }, update.p ?? NaN)
    ).toBeCloseTo(0.4, 12)
    expect(logged('markets and answers pending')).toBe(false)
  })

  it('stays pending while the price is far from its average', async () => {
    // At 40%, with an average of 20% over the window.
    markets.b = binary('b', 0.4, 100)
    snapshots.b = snapshot({ market: { ...at(0.4), referenceProbs: [0.2] } })
    await drizzleLiquidity()

    expect(updateContract).not.toHaveBeenCalled()
    expect(logged('have not settled')).toBe(true)
    expect(logged('left 1 markets and answers pending')).toBe(true)
    // Waiting is not a failure.
    expect(log.error).not.toHaveBeenCalled()
  })

  it('checks the pool its transaction reads, not the one the check read', async () => {
    // The check found 40% all through; a bet has since taken the pool to
    // 60%.
    markets.b = binary('b', 0.6, 100)
    snapshots.b = snapshot({ market: at(0.4) })
    await drizzleLiquidity()
    expect(updateContract).not.toHaveBeenCalled()
    expect(logged('have not settled')).toBe(true)

    // A bet that moved it a little doesn't hold it up.
    markets.b = binary('b', 0.41, 100)
    await drizzleLiquidity()
    expect(contractWrites().map((w) => w.id)).toEqual(['b'])
  })

  it('decides again each time its transaction is run again', async () => {
    // The first run adds at 40% and fails to commit, as a bet got in first;
    // the second finds that bet's price.
    markets.b = binary('b', 0.4, 100)
    snapshots.b = snapshot({ market: at(0.4) })
    mocked(runTransactionWithRetries).mockImplementation((async (
      fn: (t: typeof tx) => unknown
    ) => {
      await fn(tx)
      markets.b = binary('b', 0.6, 100)
      return fn(tx)
    }) as never)
    await drizzleLiquidity()
    // Only the run that was rolled back wrote.
    expect(updateContract).toHaveBeenCalledTimes(1)
    expect(logged('left 1 markets and answers pending')).toBe(true)

    // The other way round: the run that counts added, so nothing waits.
    jest.clearAllMocks()
    markets.b = binary('b', 0.6, 100)
    mocked(runTransactionWithRetries).mockImplementation((async (
      fn: (t: typeof tx) => unknown
    ) => {
      await fn(tx)
      markets.b = binary('b', 0.4, 100)
      return fn(tx)
    }) as never)
    await drizzleLiquidity()
    expect(updateContract).toHaveBeenCalledTimes(1)
    expect(logged('markets and answers pending')).toBe(false)

    // Or the run that counts found nothing left to add.
    jest.clearAllMocks()
    markets.b = binary('b', 0.6, 100)
    mocked(runTransactionWithRetries).mockImplementation((async (
      fn: (t: typeof tx) => unknown
    ) => {
      await fn(tx)
      markets.b = binary('b', 0.6, 0)
      return fn(tx)
    }) as never)
    await drizzleLiquidity()
    expect(updateContract).not.toHaveBeenCalled()
    expect(logged('markets and answers pending')).toBe(false)
  })

  it('stays pending, and says so loudly, when the check cannot be made', async () => {
    markets.b = binary('b', 0.4, 100)
    snapshots.b = new Error('the database is away')
    markets.c = binary('c', 0.7, 100)
    snapshots.c = snapshot({ market: at(0.7) })
    await drizzleLiquidity()

    // The other market is not held up.
    expect(contractWrites().map((w) => w.id)).toEqual(['c'])
    expect(log.error).toHaveBeenCalledTimes(1)
    expect(loggedErrors()[0][0]).toContain('b')
  })

  it('stays pending without a check of the market', async () => {
    markets.b = binary('b', 0.4, 100)
    // The market was not there when the check looked.
    await drizzleLiquidity()
    expect(updateContract).not.toHaveBeenCalled()
    expect(logged('no price check')).toBe(true)

    // The check has no price for it.
    snapshots.b = snapshot({})
    await drizzleLiquidity()
    expect(updateContract).not.toHaveBeenCalled()
    expect(logged('has not seen')).toBe(true)
  })

  it("adds up what a multiple choice market's pools stand to lose", async () => {
    const answers = [answer('a1', 'm', 0.6), answer('a2', 'm', 0.4)]
    markets.m = multi('m', true, answers, 100)
    // The second answer has averaged 15% over the window.
    snapshots.m = snapshot({
      answers: { a1: at(0.6), a2: { ...at(0.4), referenceProbs: [0.15] } },
    })
    await drizzleLiquidity()
    expect(updateAnswers).not.toHaveBeenCalled()
    expect(updateContract).not.toHaveBeenCalled()
    expect(logged('have not settled')).toBe(true)

    snapshots.m = snapshot({ answers: { a1: at(0.6), a2: at(0.4) } })
    await drizzleLiquidity()
    expect(updateAnswers).toHaveBeenCalledTimes(1)
    const updates = mocked(updateAnswers).mock.calls[0][2]
    expect(updates.map((u) => u.id).sort()).toEqual(['a1', 'a2'])
    for (const u of updates) {
      const before = answers.find((a) => a.id === u.id)
      expect(u.prob).toBeCloseTo(before?.prob ?? NaN, 9)
      expect(u.poolYes).toBeGreaterThan(before?.poolYes ?? NaN)
    }
    expect(contractWrites()[0].update.subsidyPool).toBeCloseTo(85, 9)
  })

  it('checks a market of the first multiple choice kind the same way', async () => {
    const answers = [answer('a1', 'v1', 0.6), answer('a2', 'v1', 0.4)]
    markets.v1 = multi('v1', true, answers, 100, 'cpmm-multi-1')
    snapshots.v1 = snapshot({
      answers: { a1: { ...at(0.6), referenceProbs: [0.9] }, a2: at(0.4) },
    })
    await drizzleLiquidity()
    expect(updateAnswers).not.toHaveBeenCalled()

    snapshots.v1 = snapshot({ answers: { a1: at(0.6), a2: at(0.4) } })
    await drizzleLiquidity()
    expect(updateAnswers).toHaveBeenCalledTimes(1)
  })

  it('needs a check of every answer, and none added in the window', async () => {
    const answers = [answer('a1', 'm', 0.6), answer('a2', 'm', 0.4)]
    markets.m = multi('m', true, answers, 100)
    snapshots.m = snapshot({ answers: { a1: at(0.6) } })
    await drizzleLiquidity()
    expect(updateAnswers).not.toHaveBeenCalled()
    expect(logged('has not seen')).toBe(true)

    snapshots.m = snapshot({
      answers: { a1: at(0.6), a2: at(0.4) },
      answerAddedInWindow: true,
    })
    await drizzleLiquidity()
    expect(updateAnswers).not.toHaveBeenCalled()
    expect(logged('answer added')).toBe(true)
  })
})

describe("the drizzle of an answer's own pending liquidity", () => {
  it('goes into each answer whose own price is where it has been, on one check per market', async () => {
    pendingAnswers = [
      answer('a1', 'm', 0.3, 40),
      answer('a2', 'm', 0.8, 40),
      answer('a3', 'm', 0.5, 40),
    ]
    markets.m = multi('m', false, pendingAnswers, 0)
    snapshots.m = snapshot({
      answers: {
        a1: at(0.3),
        // At 80%, with an average of 40%.
        a2: { ...at(0.8), referenceProbs: [0.4] },
        // Checked at 75%; a bet has since taken it to 50%.
        a3: at(0.75),
      },
    })
    await drizzleLiquidity()

    expect(getDrizzlePriceSnapshot).toHaveBeenCalledTimes(1)
    expect(updateAnswer).toHaveBeenCalledTimes(1)
    const [, id, update] = mocked(updateAnswer).mock.calls[0]
    expect(id).toBe('a1')
    // Half of 40% of the 40 pending.
    expect(update.subsidyPool).toBeCloseTo(32, 9)
    expect(update.prob).toBeCloseTo(0.3, 9)
    expect(logged('left 2 markets and answers pending')).toBe(true)
  })

  it('checks an answer of the first multiple choice kind the same way', async () => {
    pendingAnswers = [answer('a1', 'v1', 0.3, 40), answer('a2', 'v1', 0.7, 40)]
    markets.v1 = multi('v1', false, pendingAnswers, 0, 'cpmm-multi-1')
    snapshots.v1 = snapshot({
      answers: { a1: at(0.3), a2: { ...at(0.7), referenceProbs: [0.3] } },
    })
    await drizzleLiquidity()
    expect(mocked(updateAnswer).mock.calls.map(([, id]) => id)).toEqual(['a1'])
  })

  it('stays pending, and says so loudly, when the check cannot be made', async () => {
    pendingAnswers = [answer('a1', 'm', 0.3, 40), answer('a2', 'm', 0.8, 40)]
    markets.m = multi('m', false, pendingAnswers, 0)
    snapshots.m = new Error('the database is away')
    await drizzleLiquidity()

    expect(updateAnswer).not.toHaveBeenCalled()
    // Once for the market, not once per answer.
    expect(log.error).toHaveBeenCalledTimes(1)
    expect(logged('no price check')).toBe(true)
  })

  it('stays pending after an answer was added to its linked market', async () => {
    pendingAnswers = [answer('a1', 'm', 0.3, 40)]
    markets.m = multi('m', true, pendingAnswers, 0)
    snapshots.m = snapshot({
      answers: { a1: at(0.3) },
      answerAddedInWindow: true,
    })
    await drizzleLiquidity()
    expect(updateAnswer).not.toHaveBeenCalled()
    expect(logged('answer added')).toBe(true)
  })
})
