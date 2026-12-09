import { answerP } from 'common/answer'
import { APIError } from 'common/api/utils'
import {
  getCpmmMultiSumToOneShareIssueValue,
  getCpmmProbability,
  getLiquidityIssue,
} from 'common/calculate-cpmm'
import {
  isMultiCpmm,
  LP_UNITS_ENABLED,
  marketUsesLpUnits,
  usesLpUnits,
} from 'common/contract'
import { getNewLiquidityProvision } from 'common/add-liquidity'
import { DRIZZLE_PRICE_WINDOW_MS } from 'common/liquidity-drizzle'
import {
  getJointPending,
  getLiquidityPoolsAndBuckets,
  getPendingBucketSplit,
  getPendingReconciliation,
  getPendingWriteSlack,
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
// ended at over the drizzle's window, for each answer whose price is still
// the last one its bets left (getCpmmMultiSumToOneShareIssueValue), with the
// pending liquidity that belongs to every provider, less the answer's own
// riskless `cost` in every outcome. Only bets that moved a price count: the
// rows of amount 0 a split writes for the positions it converts move none.
// With no such bets in the window, or where an earlier answer's split has
// moved an answer since its last one, that answer is priced where it is now
// (an earlier answer's own stamp says nothing of the prices). An answer no
// split has moved since its last bet keeps the prices of its bets in the
// window, before a split or after: the most the pools were worth over it.
// Also the rows of amount 0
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
  cost: number,
  // The answer being created, whose own split this prices.
  newAnswerId?: string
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
  // Each answer's prices nearest its centre from below and above, of every
  // one its price-moving bets started or ended at, and the last price they
  // left. Redemptions included: a trade's legs on the other answers are
  // written as redemptions, and move their prices (as
  // update-contract-metrics-core counts them). Rows that move no price (a
  // split's conversion of a position, at the price after it) are left out,
  // or the newest of them would pass for the last price, and make the
  // prices before the split count.
  const rows = await tx.map(
    `select b.answer_id,
      max(v.q) filter (where v.q <= c.centre) as below,
      min(v.q) filter (where v.q >= c.centre) as above,
      (array_agg(b.prob_after order by b.created_time desc, b.bet_id desc))[1]
        as last
    from unnest($3::text[], $4::float8[]) as c(id, centre)
    join contract_bets b on b.contract_id = $1 and b.answer_id = c.id
      and b.created_time > millis_to_ts($2)
      and b.prob_before is distinct from b.prob_after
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
      last: string | number | null
    }) => ({
      answerId: r.answer_id,
      visited: [r.below, r.above].filter((q) => q != null).map(Number),
      last: r.last == null ? NaN : Number(r.last),
    })
  )
  // An answer's prices from its bets count only while its price is still
  // the last one they left: a split (this one, or an earlier answer's)
  // re-solves every pool, and one it moved is priced where it is now. With
  // no bets in the window, every answer is priced where it is now.
  const answersById = Object.fromEntries(contract.answers.map((a) => [a.id, a]))
  const visitedByAnswer: { [answerId: string]: number[] } = Object.fromEntries(
    rows.flatMap(({ answerId, visited, last }) => {
      const answer = answersById[answerId]
      if (!answer || answerId === newAnswerId) return []
      const now = getCpmmProbability(
        { YES: answer.poolYes, NO: answer.poolNo },
        answerP(answer)
      )
      return Math.abs(now - last) <= 1e-9 ? [[answerId, visited]] : []
    })
  )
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

// Takes `taken` off the market's own pending liquidity, or an answer's, in
// SQL, from the exact decimal the balance is stored as. The balance can be
// stored with more digits than the double `read` it was read as (an exact
// decrement left 0.89999999999999998, read as 0.9), so what is left can
// come out a rounding either side of 0 (getPendingWriteSlack). A rounding
// below is kept as 0: no balance is ever written below 0. Where all of it
// goes (`all`), a rounding above is 0 too. Anything else is kept exactly.
// Where taking `taken` off would leave more than a rounding below 0, all of
// it going or not, the balance isn't what was read: nothing is written,
// and this throws, so the transaction rolls back. So a balance stored
// below 0, the residue of an older write, is never set to 0 unless what is
// taken off covers it: callers write only a balance that gives something.
// Returns the balance as written.
export const takeOffPending = async (
  tx: SupabaseTransaction,
  contractId: string,
  answerId: string | undefined,
  taken: { taken: number; read: number; all: boolean }
) => {
  const slack = getPendingWriteSlack(taken.read, taken.taken)
  const row =
    answerId === undefined
      ? await tx.oneOrNone<{ subsidy_pool: number }>(
          `update contracts
          set data = data || jsonb_build_object('subsidyPool',
            case
              when $3 and coalesce((data->>'subsidyPool')::numeric, 0)
                - $2::numeric <= $4::numeric then 0
              else greatest(0,
                coalesce((data->>'subsidyPool')::numeric, 0) - $2::numeric)
            end)
          where id = $1
            and coalesce((data->>'subsidyPool')::numeric, 0) - $2::numeric
              >= -$4::numeric
          returning (data->>'subsidyPool')::float8 as subsidy_pool`,
          [contractId, taken.taken, taken.all, slack]
        )
      : await tx.oneOrNone<{ subsidy_pool: number }>(
          `update answers
          set subsidy_pool = case
            when $3 and coalesce(subsidy_pool, 0) - $2::numeric <= $4::numeric
              then 0
            else greatest(0, coalesce(subsidy_pool, 0) - $2::numeric) end
          where id = $1 and contract_id = $5
            and coalesce(subsidy_pool, 0) - $2::numeric >= -$4::numeric
          returning subsidy_pool::float8 as subsidy_pool`,
          [answerId, taken.taken, taken.all, slack, contractId]
        )
  if (!row)
    throw new APIError(
      500,
      `The pending liquidity of ${
        answerId === undefined ? `market ${contractId}` : `answer ${answerId}`
      } is not what was read`
    )
  return row.subsidy_pool
}

// Takes `taken` off a row's own pending liquidity in SQL, the same way
// (takeOffPending), from the value it was read as: under the market's lock
// nothing else writes the row, so one that isn't within 1e-12 of it, or that
// taking `taken` off would leave more than a rounding below 0 (all of it
// going or not), has been written outside the lock. Nothing is written
// then, and this returns false.
export const takeOffRowPending = async (
  tx: SupabaseTransaction,
  contractId: string,
  rowId: string,
  taken: { taken: number; read: number; all: boolean }
) =>
  !!(await tx.oneOrNone(
    `update contract_liquidity
    set data = jsonb_set(data, '{pending}', to_jsonb(
      case
        when $5 and (data->>'pending')::numeric - $3::numeric <= $6::numeric
          then 0::numeric
        else greatest(0::numeric, (data->>'pending')::numeric - $3::numeric)
      end))
    where contract_id = $1 and liquidity_id = $2
      and abs((data->>'pending')::numeric - $4::numeric)
        <= 1e-12 * greatest(1, abs($4::numeric))
      and (data->>'pending')::numeric - $3::numeric >= -$6::numeric
    returning liquidity_id`,
    [
      contractId,
      rowId,
      taken.taken,
      taken.read,
      taken.all,
      getPendingWriteSlack(taken.read, taken.taken),
    ]
  ))

// Whether a market that can keep LP shares (usesLpUnits) does now: once the
// switch is on, or once any of its rows carries them. Read it under the
// market's lock.
export const marketKeepsLpUnits = async (
  tx: SupabaseTransaction,
  contractId: string
) =>
  LP_UNITS_ENABLED ||
  (
    await tx.one<{ units: boolean }>(
      `select exists (
        select 1 from contract_liquidity
        where contract_id = $1 and data ? 'shares'
      ) as units`,
      [contractId]
    )
  ).units

// Brings the pending liquidity the market's rows say they own down to what
// each bucket holds, where they say more (getPendingReconciliation): a
// scheduler from before LP shares drizzled a bucket as if all of it were
// joint, and the rows still say what was there. Call it under the market's
// lock, before an add is counted in, so the new deposit is its provider's
// own whole: an earlier claim then takes none of it. The answers' rows are
// locked before their buckets are read. Each row is lowered from the value
// it was read as, a double, to within 1e-12 of what is stored (which a
// withdrawal's exact decrement can leave with more digits than a double
// holds); returns the rows it lowered.
export const reconcileOwnPending = async (
  tx: SupabaseTransaction,
  contractId: string
) => {
  const owners = await tx.map(
    `select * from contract_liquidity
    where contract_id = $1 and data ? 'shares'
      and coalesce((data->>'pending')::numeric, 0) > 0`,
    [contractId],
    convertLiquidity
  )
  if (owners.length === 0) return []
  // The answers' rows locked before their buckets are read (after the
  // market's, as the drizzle and a withdrawal take them): a drizzle of an
  // answer can't then commit between this read and the add's own write to
  // the answer, and leave a row owning what was drizzled away.
  await tx.manyOrNone(
    `select 1 from answers where contract_id = $1 order by id for update`,
    [contractId]
  )
  const market = await tx.one(
    `select coalesce((data->>'subsidyPool')::numeric, 0) as pending
    from contracts where id = $1`,
    [contractId],
    (r: { pending: string | number }) => Number(r.pending)
  )
  const answers = await tx.map(
    `select id, coalesce(subsidy_pool, 0) as pending
    from answers where contract_id = $1`,
    [contractId],
    (r: { id: string; pending: string | number }) =>
      [r.id, Number(r.pending)] as const
  )
  const changes = getPendingReconciliation(
    { market, answers: Object.fromEntries(answers) },
    owners
  )
  for (const change of changes) {
    const updated = await tx.oneOrNone(
      `update contract_liquidity
      set data = jsonb_set(data, '{pending}', to_jsonb($3::numeric))
      where contract_id = $1 and liquidity_id = $2
        and abs((data->>'pending')::numeric - $4::numeric)
          <= 1e-12 * greatest(1, abs($4::numeric))
      returning liquidity_id`,
      [contractId, change.id, change.after, change.before]
    )
    if (!updated)
      throw new APIError(
        500,
        `Liquidity row ${change.id} changed while its pending was reconciled`
      )
  }
  return changes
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
