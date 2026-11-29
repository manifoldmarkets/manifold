import { Answer } from './answer'
import { CPMMMultiContract } from './contract'
import { LiquidityProvision } from './liquidity-provision'
import { getPayouts, groupPayoutsByUser } from './payouts'

const answer = (id: string, index: number): Answer => ({
  id,
  index,
  contractId: 'M',
  userId: 'creator',
  text: id,
  createdTime: 1_700_000_000_000,
  poolYes: 100,
  poolNo: 100,
  p: 0.5,
  prob: 0.5,
  totalLiquidity: 100,
  subsidyPool: 0,
  volume: 0,
  probChanges: { day: 0, week: 0, month: 0 },
})

// A market whose answers sum to one, with or without `subsidyPool` in its
// data: markets made before the field existed don't have it.
const market = (subsidyPool: number | undefined) => {
  const contract = {
    id: 'M',
    mechanism: 'cpmm-multi-1',
    outcomeType: 'MULTIPLE_CHOICE',
    shouldAnswersSumToOne: true,
    answers: [answer('a1', 0), answer('a2', 1)],
  } as unknown as CPMMMultiContract
  if (subsidyPool !== undefined) contract.subsidyPool = subsidyPool
  return contract
}

const liquidity: LiquidityProvision[] = [
  {
    id: 'ante',
    userId: 'house',
    contractId: 'M',
    amount: 200,
    createdTime: 1_700_000_000_000,
    isAnte: true,
  },
]

const liquidityPaid = (
  contract: CPMMMultiContract,
  resolutions: { [answerId: string]: number }
) =>
  groupPayoutsByUser(
    getPayouts('MKT', contract, [], liquidity, resolutions).liquidityPayouts
  )

describe('the liquidity payout of a market whose answers sum to one', () => {
  it('pays the pools to their provider when the market has no pending subsidy on record', () => {
    const withoutField = market(undefined)
    expect('subsidyPool' in withoutField).toBe(false)
    // a1 wins: its YES shares and a2's NO shares, 100 each.
    expect(liquidityPaid(withoutField, { a1: 1 })).toEqual({ house: 200 })
    expect(liquidityPaid(withoutField, { a1: 0.7, a2: 0.3 })).toEqual({
      house: 200,
    })
  })

  it('pays the same as with no pending subsidy, and adds what is pending', () => {
    expect(liquidityPaid(market(0), { a1: 1 })).toEqual({ house: 200 })
    expect(liquidityPaid(market(50), { a1: 1 })).toEqual({ house: 250 })
  })
})
