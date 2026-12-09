import {
  cpmmMulti2SumToOneCreationPools,
  getCpmmProbability,
  getLiquiditySharesByUser,
} from './calculate-cpmm'
import { Contract } from './contract'
import { LiquidityProvision } from './liquidity-provision'
import {
  getLiquidityWithdrawalPlan,
  LiquidityWithdrawalPlan,
  LiquidityWithdrawalRefusal,
  LiquidityWithdrawalRequest,
  LiquidityWithdrawalSwitches,
} from './liquidity-withdrawal'

// What the caps on providers' parts hold back (heldBack) and what the plan
// asked of the buckets and pools before them (amountBeforeCaps): the plan's
// own figures, so a caller never works them out from LP shares itself.

const ON: LiquidityWithdrawalSwitches = {
  lpUnitsEnabled: true,
  linkedPoolWithdrawalEnabled: true,
}

let nextTime = 1
const row = (
  userId: string,
  amount: number,
  extra: Partial<LiquidityProvision> = {}
): LiquidityProvision => ({
  id: `${userId}-${nextTime}`,
  userId,
  amount,
  contractId: 'm',
  createdTime: nextTime++,
  ...extra,
})

const binary = (
  pool: { YES: number; NO: number },
  subsidyPool: number,
  creatorId: string
) =>
  ({
    id: 'm',
    mechanism: 'cpmm-1',
    outcomeType: 'BINARY',
    creatorId,
    token: 'MANA',
    isResolved: false,
    pool,
    p: 0.5,
    subsidyPool,
    totalLiquidity: 0,
  } as unknown as Contract)

const linked = (probs: number[], ante: number) =>
  ({
    id: 'm',
    mechanism: 'cpmm-multi-2',
    outcomeType: 'MULTIPLE_CHOICE',
    shouldAnswersSumToOne: true,
    creatorId: 'house',
    token: 'MANA',
    isResolved: false,
    subsidyPool: 0,
    totalLiquidity: 0,
    answers: cpmmMulti2SumToOneCreationPools(probs, ante).map((x, i) => ({
      id: 'a' + i,
      poolYes: x.poolYes,
      poolNo: x.poolNo,
      p: x.p,
      prob: getCpmmProbability({ YES: x.poolYes, NO: x.poolNo }, x.p),
      subsidyPool: 0,
    })),
  } as unknown as Contract)

const plan = (
  contract: Contract,
  liquidities: LiquidityProvision[],
  request: LiquidityWithdrawalRequest,
  userId: string
) => {
  const result: LiquidityWithdrawalPlan | LiquidityWithdrawalRefusal =
    getLiquidityWithdrawalPlan({ contract, liquidities, userId }, request, ON)
  if (!result.ok) throw new Error(`refused: ${result.code}: ${result.message}`)
  return result
}

// The identities every plan's figures keep.
const expectConsistent = (p: LiquidityWithdrawalPlan) => {
  const { heldBack } = p
  expect(heldBack.inPools + heldBack.inPending).toBeCloseTo(heldBack.total, 9)
  expect(heldBack.providers.reduce((s, x) => s + x.excess, 0)).toBeCloseTo(
    heldBack.total,
    9
  )
  expect(p.amountPlanned + heldBack.total).toBeCloseTo(p.amountBeforeCaps, 9)
  expect(heldBack.providers.map((x) => x.userId)).toEqual(
    p.capped.map((x) => x.userId)
  )
  for (const x of heldBack.providers) {
    const capped = p.capped.find((c) => c.userId === x.userId)!
    expect(x.entitled).toBe(capped.entitled)
    expect(x.paid).toBe(capped.byShares)
    expect(x.excess).toBeCloseTo(x.entitled - x.paid, 9)
  }
}

describe('what the caps hold back, as the plan says', () => {
  it('names each capped provider with what they were due, paid, and the LP shares they keep', () => {
    // The house's 1,000 at par and Bob's 500 LP shares, in pools worth
    // 3,000: a share is worth 2. Bob, the creator, asks for 2,400; the
    // house's part, 1,600, is capped at its net of 1,000.
    const rows = [row('house', 1000), row('bob', 1000, { shares: 500 })]
    const p = plan(
      binary({ YES: 3000, NO: 3000 }, 0, 'bob'),
      rows,
      { amount: 2400 },
      'bob'
    )
    expect(getLiquiditySharesByUser(rows)).toEqual({ house: 1000, bob: 500 })
    expect(p.burnFraction).toBeCloseTo(0.8, 12)
    expect(p.heldBack.total).toBeCloseTo(600, 9)
    expect(p.heldBack.inPools).toBeCloseTo(600, 9)
    expect(p.heldBack.inPending).toBe(0)
    expect(p.heldBack.providers).toEqual([
      {
        userId: 'house',
        entitled: expect.closeTo(1600, 9),
        paid: 1000,
        excess: expect.closeTo(600, 9),
        sharesBefore: 1000,
        sharesBurned: expect.closeTo(500, 9),
        // The 800 the fraction would burn, less the 500 its payment is
        // worth: 300 shares, worth the 600 held back.
        sharesKept: expect.closeTo(300, 9),
      },
    ])
    expect(p.amountBeforeCaps).toBe(2400)
    expect(p.amountPlanned).toBeCloseTo(1800, 9)
    expectConsistent(p)
  })

  it('says how much of it stays as joint pending where the pools were not asked for it', () => {
    // 300 joint pending; the house's shares would take 200 of it, but it
    // has only 50 of net left.
    const rows = [
      row('house', 1000),
      row('house', -950),
      row('house', 0, { shares: 950 }),
      row('bob', 500),
    ]
    const p = plan(
      binary({ YES: 3000, NO: 3000 }, 300, 'house'),
      rows,
      { amount: 300 },
      'house'
    )
    expect(p.poolAmount).toBe(0)
    expect(p.heldBack.total).toBeCloseTo(150, 9)
    expect(p.heldBack.inPools).toBe(0)
    expect(p.heldBack.inPending).toBeCloseTo(150, 9)
    expect(p.after.subsidyPool).toBeCloseTo(150, 9)
    expectConsistent(p)
  })

  it('is empty when nobody is capped, and the plan took what it asked for', () => {
    const rows = [row('house', 2000, { isAnte: true })]
    const p = plan(
      linked([0.5, 0.5], 2000),
      rows,
      { allPendingThenPoolsDownTo: 1000 },
      'house'
    )
    expect(p.heldBack).toEqual({
      total: 0,
      inPools: 0,
      inPending: 0,
      providers: [],
    })
    expect(p.amountBeforeCaps).toBeCloseTo(p.amountPlanned, 9)
    expect(p.amountPlanned).toBeCloseTo(1000, 6)
  })

  it('is empty before LP shares', () => {
    const rows = [row('house', 1000)]
    const p = getLiquidityWithdrawalPlan(
      {
        contract: binary({ YES: 1000, NO: 1000 }, 0, 'house'),
        liquidities: rows,
        userId: 'house',
      },
      { amount: 100 },
      { lpUnitsEnabled: false, linkedPoolWithdrawalEnabled: false }
    )
    if (!p.ok) throw new Error(p.message)
    expect(p.snapshot.mode).toBe('legacy')
    expect(p.heldBack.providers).toEqual([])
    expect(p.amountBeforeCaps).toBe(100)
  })
})

describe('an intent that comes to nothing', () => {
  it('says what it asked for', () => {
    // A market already at its target with nothing pending.
    const rows = [row('house', 1000, { isAnte: true })]
    const p = getLiquidityWithdrawalPlan(
      {
        contract: linked([0.5, 0.5], 1000),
        liquidities: rows,
        userId: 'house',
      },
      { allPendingThenPoolsDownTo: 1000 },
      ON
    )
    expect(p.ok).toBe(false)
    if (p.ok) return
    expect(p.code).toBe('nothing-to-withdraw')
    expect(p.amountAsked).toBeCloseTo(0, 6)
  })
})
