import { answerP } from 'common/answer'
import { APIError } from 'common/api/utils'
import {
  getCpmmMultiSumToOneShareIssueValue,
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

// The LP shares liquidity `userId` puts into a market now is issued: at the
// most the market's pools and pending liquidity are worth at its prices now
// or at any price its bets passed through in the last day
// (getCpmmShareIssueValue in common/src/calculate-cpmm.ts), so a newcomer
// neither shares in what traders won or lost from earlier providers nor
// pays for it, and can't buy in cheap at a price moved for the purpose and
// moved back. Also the rows of amount 0 due first: the grant to the first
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
    // A pool is worth the most at its centre (p) and less the further its
    // price is from it, so of every price the window's bets started or
    // ended at, the one nearest the centre from below and from above.
    const visited = await tx.one(
      `select max(v.q) filter (where v.q <= $3) as below,
        min(v.q) filter (where v.q >= $3) as above
      from contract_bets b
      cross join lateral (values (b.prob_before), (b.prob_after)) as v(q)
      where b.contract_id = $1 and b.answer_id is null
        and b.created_time > millis_to_ts($2) and not b.is_redemption`,
      [contractId, since, contract.p],
      (r: { below: string | number | null; above: string | number | null }) =>
        [r.below, r.above].filter((q) => q != null).map(Number)
    )
    poolValue = getCpmmShareIssueValue(
      contract.pool,
      contract.p,
      contract.subsidyPool ?? 0,
      visited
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
    // An answer added in the window split another's pool and moved prices
    // with no bet: the prices before it don't fit the pools as they are.
    // Each pool is then taken at its centre, the most it can be worth. The
    // answers a market opens with are all stamped with one time
    // (createAnswers in common/src/new-contract.ts), the earliest; they
    // split nothing. Any answer stamped after them was added later, however
    // soon.
    const opened = Math.min(...contract.answers.map((a) => a.createdTime))
    const split = contract.answers.some(
      (a) => a.createdTime > since && a.createdTime > opened
    )
    let visitedByAnswer: { [answerId: string]: number[] }
    if (split) {
      visitedByAnswer = Object.fromEntries(
        contract.answers.map((a) => [a.id, [answerP(a)]])
      )
    } else {
      // Each answer's prices nearest its centre from below and above, of
      // every one its bets started or ended at. Redemptions included: a
      // trade's legs on the other answers are written as redemptions, and
      // move their prices (as update-contract-metrics-core counts them).
      const rows = await tx.map(
        `select b.answer_id,
          max(v.q) filter (where v.q <= c.centre) as below,
          min(v.q) filter (where v.q >= c.centre) as above
        from unnest($3::text[], $4::float8[]) as c(id, centre)
        join contract_bets b on b.contract_id = $1 and b.answer_id = c.id
          and b.created_time > millis_to_ts($2)
        cross join lateral (values (b.prob_before), (b.prob_after)) as v(q)
        group by b.answer_id`,
        [
          contractId,
          since,
          contract.answers.map((a) => a.id),
          contract.answers.map((a) => answerP(a)),
        ],
        (r: {
          answer_id: string
          below: string | number | null
          above: string | number | null
        }) =>
          [
            r.answer_id,
            [r.below, r.above].filter((q) => q != null).map(Number),
          ] as const
      )
      visitedByAnswer = Object.fromEntries(rows)
    }
    const pending =
      (contract.subsidyPool ?? 0) +
      contract.answers.reduce((total, a) => total + (a.subsidyPool ?? 0), 0)
    poolValue = getCpmmMultiSumToOneShareIssueValue(
      poolsByAnswer,
      pending,
      visitedByAnswer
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
