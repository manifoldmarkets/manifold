import { Answer } from './answer'
import { CPMMMultiContract } from './contract'
import { LiquidityProvision } from './liquidity-provision'
import { getPayouts, groupPayoutsByUser } from './payouts'

const answer = (
  id: string,
  index: number,
  pool: { YES: number; NO: number },
  subsidyPool = 0
): Answer => ({
  id,
  index,
  contractId: 'M',
  userId: 'creator',
  text: id,
  createdTime: 1_700_000_000_000,
  poolYes: pool.YES,
  poolNo: pool.NO,
  p: 0.5,
  prob: pool.NO / (pool.YES + pool.NO),
  totalLiquidity: 100,
  subsidyPool,
  volume: 0,
  probChanges: { day: 0, week: 0, month: 0 },
})

// A market whose answers sum to one, with or without `subsidyPool` in its
// data: markets made before the field existed don't have it. The pools are
// uneven, and one answer has pending subsidy of its own, so each way of
// resolving pays a different amount.
const market = (subsidyPool: number | undefined) => {
  const contract = {
    id: 'M',
    mechanism: 'cpmm-multi-1',
    outcomeType: 'MULTIPLE_CHOICE',
    shouldAnswersSumToOne: true,
    answers: [
      answer('a1', 0, { YES: 300, NO: 60 }),
      answer('a2', 1, { YES: 80, NO: 200 }, 10),
      answer('a3', 2, { YES: 40, NO: 150 }),
    ],
  } as unknown as CPMMMultiContract
  if (subsidyPool !== undefined) contract.subsidyPool = subsidyPool
  return contract
}

// Two providers, 2 : 1.
const liquidity: LiquidityProvision[] = [
  {
    id: 'ante',
    userId: 'house',
    contractId: 'M',
    amount: 200,
    createdTime: 1_700_000_000_000,
    isAnte: true,
  },
  {
    id: 'add',
    userId: 'bob',
    contractId: 'M',
    amount: 100,
    createdTime: 1_700_000_100_000,
  },
]

const liquidityPaid = (
  contract: CPMMMultiContract,
  outcome: 'MKT' | 'CANCEL',
  resolutions?: { [answerId: string]: number }
) => {
  const paid = groupPayoutsByUser(
    getPayouts(outcome, contract, [], liquidity, resolutions).liquidityPayouts
  )
  for (const payout of Object.values(paid))
    expect(Number.isFinite(payout)).toBe(true)
  return paid
}

describe('the liquidity payout of a market whose answers sum to one', () => {
  // a1 wins: a1's YES, a2's and a3's NO: 300 + 200 + 150 = 650, plus a2's
  // pending 10.
  const yesA1 = 660
  // 70% a1, 30% a2: a1 0.7 × 300 + 0.3 × 60 = 228; a2 0.3 × 80 + 0.7 × 200
  // = 164; a3 all NO, 150. 542, plus a2's pending 10.
  const weighted = 552

  it('pays the pools to the providers when the market has no pending subsidy on record', () => {
    const withoutField = market(undefined)
    expect('subsidyPool' in withoutField).toBe(false)
    const yes = liquidityPaid(withoutField, 'MKT', { a1: 1 })
    expect(yes.house).toBeCloseTo((yesA1 * 2) / 3, 9)
    expect(yes.bob).toBeCloseTo(yesA1 / 3, 9)
    const mkt = liquidityPaid(withoutField, 'MKT', { a1: 0.7, a2: 0.3 })
    expect(mkt.house).toBeCloseTo((weighted * 2) / 3, 9)
    expect(mkt.bob).toBeCloseTo(weighted / 3, 9)
  })

  it('pays the same as with no pending subsidy, and adds what is pending', () => {
    const ways: { [answerId: string]: number }[] = [
      { a1: 1 },
      { a1: 0.7, a2: 0.3 },
    ]
    for (const resolutions of ways) {
      const none = liquidityPaid(market(0), 'MKT', resolutions)
      const missing = liquidityPaid(market(undefined), 'MKT', resolutions)
      expect(missing.house).toBeCloseTo(none.house, 9)
      expect(missing.bob).toBeCloseTo(none.bob, 9)
      const pending = liquidityPaid(market(30), 'MKT', resolutions)
      expect(pending.house - none.house).toBeCloseTo(20, 9)
      expect(pending.bob - none.bob).toBeCloseTo(10, 9)
    }
  })

  it('refunds each provision on cancellation, with or without the field', () => {
    for (const subsidyPool of [undefined, 0, 30])
      expect(liquidityPaid(market(subsidyPool), 'CANCEL')).toEqual({
        house: 200,
        bob: 100,
      })
  })
})
