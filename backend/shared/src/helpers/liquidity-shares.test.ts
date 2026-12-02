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

// What the window's bets left, per answer (none unless a case says so).
let bets: { answer_id: string; below: number; above: number; last: number }[] =
  []
const fakeTx = (rows: LiquidityProvision[]) => ({
  map: jest.fn(
    async (sql: string, _params: unknown[], cb: (r: any) => unknown) => {
      if (/from contract_liquidity/.test(sql))
        return rows.map((l) =>
          cb({ liquidity_id: l.id, contract_id: l.contractId, data: l })
        )
      if (/join contract_bets/.test(sql)) return bets.map((b) => cb(b))
      throw new Error(`unexpected: ${sql}`)
    }
  ),
})

beforeEach(() => {
  jest.clearAllMocks()
  flags.LP_UNITS_ENABLED = false
  bets = []
})

describe("a new answer's liquidity", () => {
  const rows = [
    par('house', 3000),
    { ...par('bob', 100), shares: 0, pending: 100 },
  ]

  it("is issued LP shares at the pools as they are where no bets are in the window, whatever the answer's own stamp (the GPT reviewer)", async () => {
    flags.LP_UNITS_ENABLED = true
    jest.mocked(getContract).mockResolvedValue(market() as never)
    const tx = fakeTx(rows)
    // a2 is the answer being created: its split is what the prices now
    // show, so it doesn't make the pools be priced at their centres.
    const issue = await getNewAnswerLiquidityIssue(
      tx as never,
      'M',
      'u',
      25,
      'a2'
    )
    const now = getCpmmMultiSumToOneShareIssueValue(pools, 50, {}) - 25
    expect(issue).toEqual({ adjustments: [], shares: (25 * 3000) / now })
    // Priced at the centres it would be issued fewer.
    const centres = Object.fromEntries(
      Object.entries(pools).map(([id, { p }]) => [id, [p]])
    )
    const atCentres =
      getCpmmMultiSumToOneShareIssueValue(pools, 50, centres) - 25
    expect(issue!.shares).toBeGreaterThan((25 * 3000) / atCentres)
  })

  it("uses an answer's bets only while its price is the last one they left, and the price now for one the split moved", async () => {
    flags.LP_UNITS_ENABLED = true
    jest.mocked(getContract).mockResolvedValue(market() as never)
    const prob = (id: string) => getCpmmProbability(pools[id].pool, pools[id].p)
    bets = [
      // a0 still at the price its last bet left: its bets count.
      { answer_id: 'a0', below: 0.4, above: 0.6, last: prob('a0') },
      // a1 moved since (by the split): priced where it is now.
      { answer_id: 'a1', below: 0.1, above: 0.31, last: prob('a1') + 0.05 },
    ]
    const issue = await getNewAnswerLiquidityIssue(
      fakeTx(rows) as never,
      'M',
      'u',
      25,
      'a2'
    )
    const value =
      getCpmmMultiSumToOneShareIssueValue(pools, 50, { a0: [0.4, 0.6] }) - 25
    expect(issue!.shares).toBeCloseTo((25 * 3000) / value, 9)
  })

  it('is issued LP shares at the pools as they are where another answer was added in the window and nobody has bet in it, with only the joint pending, less its own cost (finding 3)', async () => {
    flags.LP_UNITS_ENABLED = true
    jest.mocked(getContract).mockResolvedValue(market() as never)
    const tx = fakeTx(rows)
    // a2 was added in the window by someone else (the answer priced here
    // is another), and nobody has bet in the window: its stamp says nothing
    // of the prices, so every pool is priced where it is now. (An answer
    // with a bet in the window that no split has moved since keeps that
    // bet's prices, the highest value of the window.)
    const issue = await getNewAnswerLiquidityIssue(
      tx as never,
      'M',
      'u',
      25,
      'a-new'
    )
    const value = getCpmmMultiSumToOneShareIssueValue(pools, 50, {}) - 25
    expect(issue).toEqual({ adjustments: [], shares: (25 * 3000) / value })
    // Priced at the centres it would be issued fewer.
    const centres = Object.fromEntries(
      Object.entries(pools).map(([id, { p }]) => [id, [p]])
    )
    const atCentres =
      getCpmmMultiSumToOneShareIssueValue(pools, 50, centres) - 25
    expect(issue!.shares).toBeGreaterThan((25 * 3000) / atCentres)
    // Bob's own pending is no part of what the shares own: counted in, the
    // answer would be issued fewer.
    const withOwn = getCpmmMultiSumToOneShareIssueValue(pools, 150, {}) - 25
    expect(issue!.shares).toBeGreaterThan((25 * 3000) / withOwn)
  })

  it("reads only the bets that moved a price (finding 10: a split's conversion rows move none)", async () => {
    flags.LP_UNITS_ENABLED = true
    jest.mocked(getContract).mockResolvedValue(market() as never)
    const tx = fakeTx(rows)
    await getNewAnswerLiquidityIssue(tx as never, 'M', 'u', 25, 'a2')
    const [sql] = tx.map.mock.calls[1] as unknown as [string]
    expect(sql).toMatch(/b\.prob_before is distinct from b\.prob_after/)
  })

  it('reads the prices of the bets of the last fifteen minutes', async () => {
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
