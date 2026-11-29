jest.mock('shared/utils', () => ({ getContract: jest.fn() }))

import {
  cpmmMulti2SumToOneCreationPools,
  getCpmmMultiSumToOneShareIssueValue,
  getCpmmProbability,
  MultiPools,
} from 'common/calculate-cpmm'
import * as contractFlags from 'common/contract'
import { DRIZZLE_PRICE_WINDOW_MS } from 'common/liquidity-drizzle'
import { LiquidityProvision } from 'common/liquidity-provision'
import { getContract } from 'shared/utils'
import { getNewAnswerLiquidityIssue } from './liquidity-shares'

const flags = contractFlags as { LP_UNITS_ENABLED: boolean }
const committedUnits = flags.LP_UNITS_ENABLED
afterAll(() => {
  flags.LP_UNITS_ENABLED = committedUnits
})

const OPENED = 1_000_000
// A linked market's pools once a third answer has split in: the two it
// opened with, and the new one, stamped now.
const pools: MultiPools = Object.fromEntries(
  cpmmMulti2SumToOneCreationPools([0.5, 0.3, 0.2], 3000).map((x, i) => [
    'a' + i,
    { pool: { YES: x.poolYes, NO: x.poolNo }, p: x.p },
  ])
)
const market = (extra: object = {}) => ({
  id: 'M',
  mechanism: 'cpmm-multi-2',
  outcomeType: 'MULTIPLE_CHOICE',
  shouldAnswersSumToOne: true,
  // 100 pending of Bob's own, and 50 that belongs to every provider.
  subsidyPool: 150,
  answers: Object.entries(pools).map(([id, { pool, p }], i) => ({
    id,
    poolYes: pool.YES,
    poolNo: pool.NO,
    p,
    prob: getCpmmProbability(pool, p),
    subsidyPool: 0,
    createdTime: i < 2 ? OPENED : Date.now(),
  })),
  ...extra,
})
const par = (userId: string, amount: number): LiquidityProvision => ({
  id: userId,
  userId,
  amount,
  contractId: 'M',
  createdTime: 1,
})

const fakeTx = (rows: LiquidityProvision[]) => ({
  map: jest.fn(
    async (sql: string, _params: unknown[], cb: (r: any) => unknown) => {
      if (/from contract_liquidity/.test(sql))
        return rows.map((l) =>
          cb({ liquidity_id: l.id, contract_id: l.contractId, data: l })
        )
      if (/join contract_bets/.test(sql)) return []
      throw new Error(`unexpected: ${sql}`)
    }
  ),
})

beforeEach(() => {
  jest.clearAllMocks()
  flags.LP_UNITS_ENABLED = false
})

describe("a new answer's liquidity", () => {
  const rows = [
    par('house', 3000),
    { ...par('bob', 100), shares: 0, pending: 100 },
  ]

  it('is issued LP shares at the pools at their centres, with only the joint pending, less its own cost', async () => {
    flags.LP_UNITS_ENABLED = true
    jest.mocked(getContract).mockResolvedValue(market() as never)
    const tx = fakeTx(rows)
    const issue = await getNewAnswerLiquidityIssue(tx as never, 'M', 'u', 25)
    // The answer it prices was stamped in the window, so the split prices
    // every pool at its centre, and no bets are read.
    const centres = Object.fromEntries(
      Object.entries(pools).map(([id, { p }]) => [id, [p]])
    )
    const value = getCpmmMultiSumToOneShareIssueValue(pools, 50, centres) - 25
    expect(issue).toEqual({ adjustments: [], shares: (25 * 3000) / value })
    expect(tx.map).toHaveBeenCalledTimes(1)
    // Bob's own pending is no part of what the shares own: counted in, the
    // answer would be issued fewer.
    const withOwn =
      getCpmmMultiSumToOneShareIssueValue(pools, 150, centres) - 25
    expect(issue!.shares).toBeGreaterThan((25 * 3000) / withOwn)
  })

  it('reads the prices of the bets of the last fifteen minutes where no answer was added in them', async () => {
    flags.LP_UNITS_ENABLED = true
    const opened = market()
    opened.answers.forEach((a) => (a.createdTime = OPENED))
    jest.mocked(getContract).mockResolvedValue(opened as never)
    const tx = fakeTx(rows)
    const before = Date.now()
    await getNewAnswerLiquidityIssue(tx as never, 'M', 'u', 25)
    const [sql, params] = tx.map.mock.calls[1] as unknown as [string, number[]]
    expect(sql).toMatch(/join contract_bets/)
    expect(params[1]).toBeGreaterThanOrEqual(before - DRIZZLE_PRICE_WINDOW_MS)
    expect(params[1]).toBeLessThanOrEqual(Date.now() - DRIZZLE_PRICE_WINDOW_MS)
  })

  it("is main's row at par on a market that keeps no LP shares", async () => {
    // The switch off and no row with shares.
    jest.mocked(getContract).mockResolvedValue(market() as never)
    expect(
      await getNewAnswerLiquidityIssue(
        fakeTx([par('house', 3000)]) as never,
        'M',
        'u',
        25
      )
    ).toBeUndefined()
    // A cpmm-multi-1 market, and an independent one, with the switch on.
    flags.LP_UNITS_ENABLED = true
    for (const extra of [
      { mechanism: 'cpmm-multi-1' },
      { shouldAnswersSumToOne: false },
    ]) {
      jest.mocked(getContract).mockResolvedValue(market(extra) as never)
      const tx = fakeTx(rows)
      expect(
        await getNewAnswerLiquidityIssue(tx as never, 'M', 'u', 25)
      ).toBeUndefined()
      expect(tx.map).not.toHaveBeenCalled()
    }
  })

  it('counts in LP shares once a row carries them, with the switch off', async () => {
    jest.mocked(getContract).mockResolvedValue(market() as never)
    const issue = await getNewAnswerLiquidityIssue(
      fakeTx(rows) as never,
      'M',
      'u',
      25
    )
    expect(issue!.shares).toBeGreaterThan(0)
  })

  it('refuses a resolved market', async () => {
    flags.LP_UNITS_ENABLED = true
    jest
      .mocked(getContract)
      .mockResolvedValue(market({ isResolved: true }) as never)
    await expect(
      getNewAnswerLiquidityIssue(fakeTx(rows) as never, 'M', 'u', 25)
    ).rejects.toThrow('already resolved')
  })
})
