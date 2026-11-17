import { answerP } from 'common/answer'
import {
  getCpmmMultiSumToOnePoolValue,
  getCpmmPoolValue,
  getLiquiditySharesGrant,
  getNewLiquidityShares,
} from 'common/calculate-cpmm'
import { isMultiCpmm } from 'common/contract'
import { LiquidityProvision } from 'common/liquidity-provision'
import { convertLiquidity } from 'common/supabase/liquidity'
import { SupabaseTransaction } from 'shared/supabase/init'
import { getContract } from 'shared/utils'

// The LP shares liquidity going into a market now is issued: at what the
// market's pools and pending liquidity are worth at its prices just before
// it (getNewLiquidityShares in common/src/calculate-cpmm.ts), so a newcomer
// neither shares in what traders won or lost from earlier providers nor pays
// for it. Also the grant due first, where nobody holds shares but the pools
// are worth something (getLiquiditySharesGrant).
//
// For binary markets and multiple choice markets whose answers sum to one,
// the markets a withdrawal works on. Others (independent answers) are paid
// out answer by answer and keep counting each row's amount: undefined.
//
// Call it holding the market's row lock, so that no bet, add or withdrawal
// changes the pools or the rows in between, after the add's own increments
// to pending liquidity, which `alreadyAdded` names (0 if it hasn't touched
// the pools yet). The drizzle can still move pending liquidity into the
// pools meanwhile; that keeps what they are worth.
export const getSharesForAdd = async (
  tx: SupabaseTransaction,
  contractId: string,
  amount: number,
  alreadyAdded: number
) => {
  const contract = await getContract(tx, contractId)
  if (!contract) return undefined
  let poolValue: number
  if (contract.mechanism === 'cpmm-1') {
    poolValue = getCpmmPoolValue(
      contract.pool,
      contract.p,
      contract.subsidyPool ?? 0
    )
  } else if (isMultiCpmm(contract) && contract.shouldAnswersSumToOne) {
    const poolsByAnswer = Object.fromEntries(
      contract.answers.map((a) => [
        a.id,
        { pool: { YES: a.poolYes, NO: a.poolNo }, p: answerP(a) },
      ])
    )
    const pending =
      (contract.subsidyPool ?? 0) +
      contract.answers.reduce((total, a) => total + (a.subsidyPool ?? 0), 0)
    poolValue = getCpmmMultiSumToOnePoolValue(poolsByAnswer, pending)
  } else {
    return undefined
  }
  poolValue -= alreadyAdded
  if (!Number.isFinite(poolValue))
    throw new Error(`Market ${contractId}'s pools have no value to price at`)

  const liquidities = await tx.map(
    `select * from contract_liquidity where contract_id = $1`,
    [contractId],
    convertLiquidity
  )
  const grant = getLiquiditySharesGrant(liquidities, poolValue)
  const rows: LiquidityProvision[] = grant
    ? [
        ...liquidities,
        {
          id: 'grant',
          userId: grant.userId,
          contractId,
          amount: 0,
          shares: grant.shares,
          createdTime: Date.now(),
        },
      ]
    : liquidities
  return { shares: getNewLiquidityShares(rows, amount, poolValue), grant }
}
