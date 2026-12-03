jest.mock('shared/txn/run-txn', () => ({ runTxnOutsideBetQueue: jest.fn() }))
jest.mock('shared/supabase/contracts', () => ({ updateContract: jest.fn() }))
jest.mock('shared/supabase/liquidity', () => ({ insertLiquidity: jest.fn() }))
jest.mock('shared/websockets/helpers', () => ({
  broadcastNewAnswer: jest.fn(),
  broadcastUpdatedAnswers: jest.fn(),
}))

import * as contractFlags from 'common/contract'
import { Contract, CPMMMultiContract } from 'common/contract'
import { updateContract } from 'shared/supabase/contracts'
import { insertLiquidity } from 'shared/supabase/liquidity'
import { generateAntes } from './create-contract-helpers'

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

const answerRow = (id: string, index: number) =>
  ({
    id,
    index,
    contract_id: 'M',
    created_time: '2026-01-01T00:00:00Z',
    pool_yes: 50,
    pool_no: 50,
    total_liquidity: 50,
    subsidy_pool: 0,
    resolution: null,
  } as AnswerRow)

// The new market's transaction, running the two statements
// addSubsidyToOpenAnswers runs.
const fakePg = (answers: AnswerRow[]) => {
  const tx = {
    map: jest.fn(
      async (sql: string, params: unknown[], cb: (r: any) => unknown) => {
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
    // marketKeepsLpUnits with the switch off: a new market's rows carry no
    // LP shares.
    one: jest.fn(async () => ({ units: false })),
  }
  return { ...tx, txIf: (fn: (t: typeof tx) => unknown) => fn(tx) }
}

const market = (shouldAnswersSumToOne: boolean, answerIds: string[]) =>
  ({
    id: 'M',
    mechanism: 'cpmm-multi-1',
    outcomeType: 'MULTIPLE_CHOICE',
    createdTime: Date.now(),
    shouldAnswersSumToOne,
    answers: answerIds.map((id) => ({ id })),
  } as unknown as Contract)

const insertedProvisions = () =>
  (insertLiquidity as jest.Mock).mock.calls.map(([, lp]) => lp)

// Whether whole-market liquidity is recorded with its answers. Set for each
// case, so the cases hold whichever way the constant is committed.
const flags = contractFlags as {
  INDEPENDENT_LIQUIDITY_EARMARK_ENABLED: boolean
  LP_UNITS_ENABLED: boolean
}
const committedEarmark = flags.INDEPENDENT_LIQUIDITY_EARMARK_ENABLED
const committedUnits = flags.LP_UNITS_ENABLED
const setEarmark = (on: boolean) => {
  flags.INDEPENDENT_LIQUIDITY_EARMARK_ENABLED = on
}
afterAll(() => {
  setEarmark(committedEarmark)
  flags.LP_UNITS_ENABLED = committedUnits
})

beforeEach(() => {
  jest.clearAllMocks()
  setEarmark(true)
})

describe('extra liquidity on a new multiple choice market', () => {
  it('goes to the answers of an independent market in equal shares', async () => {
    const answers = [answerRow('A', 0), answerRow('B', 1), answerRow('C', 2)]
    const contract = market(false, ['A', 'B', 'C'])
    ;(contract as CPMMMultiContract).totalLiquidity = 150
    // The market as the update leaves it.
    ;(updateContract as jest.Mock).mockResolvedValueOnce({
      ...contract,
      totalLiquidity: 450,
    })
    await generateAntes(fakePg(answers) as any, 'creator', contract, 150, 450)

    expect(answers.map((a) => a.subsidy_pool)).toEqual([100, 100, 100])
    // The market's creation announces its answers with their subsidy, and
    // the total that subsidy is part of. With the total as it was, pages
    // showed 150 - 300 of active liquidity.
    expect(
      (contract as CPMMMultiContract).answers.map((a) => a.subsidyPool)
    ).toEqual([100, 100, 100])
    expect((contract as CPMMMultiContract).totalLiquidity).toBe(450)
    const provisions = insertedProvisions()
    // One ante per answer, then the extra, recorded with its answers.
    expect(provisions.map((lp) => lp.answerId)).toEqual([
      'A',
      'B',
      'C',
      undefined,
    ])
    expect(provisions[3]).toMatchObject({
      amount: 300,
      answerIds: ['A', 'B', 'C'],
    })
    const [, , update] = (updateContract as jest.Mock).mock.calls[0]
    expect(Object.keys(update)).toEqual(['totalLiquidity'])
  })

  it("stays with a linked market's own pending subsidy", async () => {
    const answers = [answerRow('A', 0), answerRow('B', 1)]
    await generateAntes(
      fakePg(answers) as any,
      'creator',
      market(true, ['A', 'B']),
      100,
      400
    )

    expect(answers.map((a) => a.subsidy_pool)).toEqual([0, 0])
    expect(insertedProvisions()[1].answerIds).toBeUndefined()
    const [, , update] = (updateContract as jest.Mock).mock.calls[0]
    expect(Object.keys(update).sort()).toEqual([
      'subsidyPool',
      'totalLiquidity',
    ])
  })

  // The first step of the rollout: nothing an instance of the code before
  // this cannot read.
  it("goes to an independent market's pool and names no answers while recording is off", async () => {
    setEarmark(false)
    const answers = [answerRow('A', 0), answerRow('B', 1), answerRow('C', 2)]
    await generateAntes(
      fakePg(answers) as any,
      'creator',
      market(false, ['A', 'B', 'C']),
      150,
      450
    )

    expect(answers.map((a) => a.subsidy_pool)).toEqual([0, 0, 0])
    const provisions = insertedProvisions()
    // One ante per answer, as before, then the extra with no answers named.
    expect(provisions.map((lp) => lp.answerId)).toEqual([
      'A',
      'B',
      'C',
      undefined,
    ])
    expect(provisions[3]).toMatchObject({ amount: 300 })
    expect(provisions[3].answerIds).toBeUndefined()
    const [, , update] = (updateContract as jest.Mock).mock.calls[0]
    expect(Object.keys(update).sort()).toEqual([
      'subsidyPool',
      'totalLiquidity',
    ])
  })
})

describe('extra liquidity on a new market that keeps LP shares', () => {
  const binary = () =>
    ({
      id: 'M',
      mechanism: 'cpmm-1',
      outcomeType: 'BINARY',
      createdTime: Date.now(),
      pool: { YES: 100, NO: 100 },
      p: 0.5,
    } as unknown as Contract)
  const linked = () =>
    ({
      ...market(true, ['A', 'B']),
      mechanism: 'cpmm-multi-2',
    } as unknown as Contract)

  // At par in the joint pending, an LP who joined before it drizzled would
  // be paid part of it.
  it("is the creator's own pending liquidity with the switch on", async () => {
    flags.LP_UNITS_ENABLED = true
    for (const contract of [binary(), linked()]) {
      jest.clearAllMocks()
      await generateAntes(fakePg([]) as any, 'creator', contract, 100, 400)
      const extra = insertedProvisions().slice(-1)[0]
      expect(extra).toMatchObject({ amount: 300, shares: 0, pending: 300 })
      const [, , update] = (updateContract as jest.Mock).mock.calls[0]
      expect(Object.keys(update).sort()).toEqual([
        'subsidyPool',
        'totalLiquidity',
      ])
    }
  })

  it('is a row at par with the switch off, as before', async () => {
    flags.LP_UNITS_ENABLED = false
    for (const contract of [binary(), linked()]) {
      jest.clearAllMocks()
      await generateAntes(fakePg([]) as any, 'creator', contract, 100, 400)
      const extra = insertedProvisions().slice(-1)[0]
      expect(extra).toMatchObject({ amount: 300 })
      expect(extra.shares).toBeUndefined()
      expect(extra.pending).toBeUndefined()
    }
  })
})
