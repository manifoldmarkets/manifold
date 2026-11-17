import { answerP } from 'common/answer'
import { APIError } from 'common/api/utils'
import {
  getCpmmMultiSumToOneShareIssueValue,
  getCpmmProbability,
  getCpmmShareIssueValue,
  getLiquidityIssue,
  LIQUIDITY_SHARE_PRICE_WINDOW_MS,
} from 'common/calculate-cpmm'
import { isMultiCpmm } from 'common/contract'
import { getNewLiquidityProvision } from 'common/add-liquidity'
import { convertLiquidity } from 'common/supabase/liquidity'
import { SupabaseTransaction } from 'shared/supabase/init'
import { insertLiquidity } from 'shared/supabase/liquidity'
import { getContract } from 'shared/utils'

export type LiquidityIssue = {
  shares: number
  // Rows of amount 0 due before the add's own (getLiquidityIssue).
  adjustments: { userId: string; shares: number }[]
}

// The LP shares liquidity `userId` puts into a market now is issued: at what
// the market's pools and pending liquidity are worth at its prices, or at
// its prices before the last LIQUIDITY_SHARE_PRICE_WINDOW_MS of trades if
// that is more (getCpmmShareIssueValue in common/src/calculate-cpmm.ts), so
// a newcomer neither shares in what traders won or lost from earlier
// providers nor pays for it, and can't buy in cheap at a price pushed for
// the purpose. Also the rows of amount 0 due first: the grant to the first
// provider where nobody holds shares, and an offset bringing the adder back
// to 0 shares if old rows left them below it.
//
// For binary markets and multiple choice markets whose answers sum to one,
// the markets a withdrawal works on. Others (independent answers) are paid
// out answer by answer and keep counting each row's amount: undefined.
//
// Call it holding the market's row lock, so that no bet, add or withdrawal
// changes the pools or the rows in between, after the add's own increments
// to pending liquidity, which `alreadyAdded` names (0 if it hasn't touched
// the pools yet). The drizzle can still move pending liquidity into the
// pools meanwhile; that keeps what they are worth. Throws on a resolved
// market, whose pools have paid out (a later unresolve restores them), and
// where the pools can't be priced.
export const getSharesForAdd = async (
  tx: SupabaseTransaction,
  contractId: string,
  userId: string,
  amount: number,
  alreadyAdded: number
): Promise<LiquidityIssue | undefined> => {
  const contract = await getContract(tx, contractId)
  if (!contract) return undefined
  if (contract.isResolved || contract.resolutionTime)
    throw new APIError(403, 'This market has already resolved')
  const since = Date.now() - LIQUIDITY_SHARE_PRICE_WINDOW_MS
  let poolValue: number
  if (contract.mechanism === 'cpmm-1') {
    // What the window's trades moved the price by: each bet records the
    // price before and after it.
    const moved = await tx.one(
      `select coalesce(sum(prob_after - prob_before), 0) as moved
      from contract_bets
      where contract_id = $1 and answer_id is null
        and created_time > millis_to_ts($2) and not is_redemption`,
      [contractId, since],
      (r: { moved: string | number }) => Number(r.moved)
    )
    poolValue = getCpmmShareIssueValue(
      contract.pool,
      contract.p,
      contract.subsidyPool ?? 0,
      getCpmmProbability(contract.pool, contract.p) - moved
    )
  } else if (isMultiCpmm(contract) && contract.shouldAnswersSumToOne) {
    if (contract.answers.some((a) => a.resolution || a.resolutionTime))
      throw new APIError(403, 'This market has a resolved answer')
    const poolsByAnswer = Object.fromEntries(
      contract.answers.map((a) => [
        a.id,
        { pool: { YES: a.poolYes, NO: a.poolNo }, p: answerP(a) },
      ])
    )
    // Redemptions included, as for these markets' price history
    // (update-contract-metrics-core).
    const movedByAnswer = await tx.map(
      `select answer_id, sum(prob_after - prob_before) as moved
      from contract_bets
      where contract_id = $1 and answer_id is not null
        and created_time > millis_to_ts($2)
      group by answer_id`,
      [contractId, since],
      (r: { answer_id: string; moved: string | number | null }) =>
        [r.answer_id, Number(r.moved ?? 0)] as const
    )
    const moved = Object.fromEntries(movedByAnswer)
    const refProbs = Object.fromEntries(
      Object.entries(poolsByAnswer).map(([id, { pool, p }]) => [
        id,
        getCpmmProbability(pool, p) - (moved[id] ?? 0),
      ])
    )
    const pending =
      (contract.subsidyPool ?? 0) +
      contract.answers.reduce((total, a) => total + (a.subsidyPool ?? 0), 0)
    poolValue = getCpmmMultiSumToOneShareIssueValue(
      poolsByAnswer,
      pending,
      refProbs
    )
  } else {
    return undefined
  }
  poolValue -= alreadyAdded
  if (!(Number.isFinite(poolValue) && poolValue > 0))
    throw new APIError(
      500,
      `Market ${contractId}'s pools have no value to price liquidity at`
    )

  const liquidities = await tx.map(
    `select * from contract_liquidity where contract_id = $1`,
    [contractId],
    convertLiquidity
  )
  const issue = getLiquidityIssue(liquidities, userId, amount, poolValue)
  if (!Number.isFinite(issue.shares))
    throw new APIError(
      500,
      `Liquidity of ${amount} can't be issued shares in market ${contractId}`
    )
  return issue
}

// The rows of amount 0 an issue is due first (getSharesForAdd), under the
// same lock, before the add's own.
export const insertLiquidityAdjustments = async (
  tx: SupabaseTransaction,
  contract: Parameters<typeof getNewLiquidityProvision>[2],
  issue: LiquidityIssue | undefined
) => {
  for (const { userId, shares } of issue?.adjustments ?? [])
    await insertLiquidity(tx, {
      ...getNewLiquidityProvision(userId, 0, contract),
      shares,
    })
}
