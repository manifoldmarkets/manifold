import { answerP } from 'common/answer'
import { APIError } from 'common/api/utils'
import {
  getCpmmMultiSumToOneShareIssueValue,
  getLiquidityIssue,
} from 'common/calculate-cpmm'
import { isMultiCpmm, marketUsesLpUnits, usesLpUnits } from 'common/contract'
import { getNewLiquidityProvision } from 'common/add-liquidity'
import { DRIZZLE_PRICE_WINDOW_MS } from 'common/liquidity-drizzle'
import {
  getJointPending,
  getLiquidityPoolsAndBuckets,
  getPendingBucketSplit,
} from 'common/liquidity-units'
import { convertLiquidity } from 'common/supabase/liquidity'
import { SupabaseTransaction } from 'shared/supabase/init'
import { insertLiquidity } from 'shared/supabase/liquidity'
import { getContract } from 'shared/utils'

export type LiquidityIssue = {
  shares: number
  // Rows of amount 0 due before the answer's own (getLiquidityIssue).
  adjustments: { userId: string; shares: number }[]
}

// The LP shares a new answer's liquidity is issued, on a multiple choice
// market whose answers sum to one and that keeps LP shares
// (marketUsesLpUnits). Every other add waits as its provider's own pending
// liquidity and is issued shares as the drizzle deploys it, once the prices
// have settled (common/src/liquidity-units.ts); an answer's cost goes
// straight into the pools, so it is priced here instead: at the most the
// pools are worth at their prices now or at any price their bets started or
// ended at over the drizzle's window (getCpmmMultiSumToOneShareIssueValue),
// with the pending liquidity that belongs to every provider, less the
// answer's own riskless `cost` in every outcome. Also the rows of amount 0
// due first: the grant to the first provider where nobody holds shares, and
// an offset bringing the answer's creator back to 0 shares if old rows left
// them below it.
//
// Undefined, for main's row at par, on any other market. Call it holding
// the market's row lock, once the answer is in: priced before the split,
// the split's own repricing of the old pools would go to the answer's
// creator. Throws on a resolved market, and where the pools can't be
// priced.
export const getNewAnswerLiquidityIssue = async (
  tx: SupabaseTransaction,
  contractId: string,
  userId: string,
  cost: number
): Promise<LiquidityIssue | undefined> => {
  const contract = await getContract(tx, contractId)
  if (!contract || !usesLpUnits(contract) || !isMultiCpmm(contract))
    return undefined
  if (contract.isResolved || contract.resolutionTime)
    throw new APIError(403, 'This market has already resolved')
  if (contract.answers.some((a) => a.resolution || a.resolutionTime))
    throw new APIError(403, 'This market has a resolved answer')
  const liquidities = await tx.map(
    `select * from contract_liquidity where contract_id = $1`,
    [contractId],
    convertLiquidity
  )
  if (!marketUsesLpUnits(contract, liquidities)) return undefined
  const market = getLiquidityPoolsAndBuckets(contract)
  if (!market || market.pools.kind !== 'linked') return undefined

  const since = Date.now() - DRIZZLE_PRICE_WINDOW_MS
  // An answer added in the window split another's pool and moved prices
  // with no bet: the prices before it don't fit the pools as they are. Each
  // pool is then taken at its centre, the most it can be worth. The answers
  // a market opens with are all stamped with one time (createAnswers in
  // common/src/new-contract.ts), the earliest; they split nothing. Any
  // answer stamped after them was added later, however soon, and that
  // includes the answer this prices, so its own split is always priced at
  // the centres.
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
  // Pending liquidity of its provider's own is no part of what the shares
  // own (getJointPending).
  const jointPending = getJointPending(
    getPendingBucketSplit(market.buckets, liquidities)
  )
  const poolValue =
    getCpmmMultiSumToOneShareIssueValue(
      market.pools.answers,
      jointPending,
      visitedByAnswer
    ) - cost
  if (!(Number.isFinite(poolValue) && poolValue > 0))
    throw new APIError(
      500,
      `Market ${contractId}'s pools have no value to price liquidity at`
    )

  const issue = getLiquidityIssue(liquidities, userId, cost, poolValue)
  if (!Number.isFinite(issue.shares))
    throw new APIError(
      500,
      `Liquidity of ${cost} can't be issued shares in market ${contractId}`
    )
  return issue
}

// The rows of amount 0 an issue is due first (getNewAnswerLiquidityIssue,
// and the drizzle's), under the same lock, before the rows they are due
// for.
export const insertLiquidityAdjustments = async (
  tx: SupabaseTransaction,
  contract: Parameters<typeof getNewLiquidityProvision>[2],
  issue: Pick<LiquidityIssue, 'adjustments'> | undefined
) => {
  for (const { userId, shares } of issue?.adjustments ?? [])
    await insertLiquidity(tx, {
      ...getNewLiquidityProvision(userId, 0, contract),
      shares,
    })
}
