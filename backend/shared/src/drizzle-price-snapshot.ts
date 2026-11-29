import { Answer } from 'common/answer'
import { getCpmmProbability } from 'common/calculate-cpmm'
import { CPMMContract, CPMMMultiContract } from 'common/contract'
import {
  DRIZZLE_PRICE_WINDOW_MS,
  getDeepeningLoss,
  getReferenceProbs,
  isSettledDeepening,
  PoolDeepening,
  PricedPool,
} from 'common/liquidity-drizzle'
import { SupabaseDirectClient } from 'shared/supabase/init'

// A price as the drizzle's check found it: what it was, its time-weighted
// average over the window, whether its moves in the window read as one path
// that ends at it, and the prices that liquidity going into its pool is
// checked against (common/src/liquidity-drizzle.ts).
export type DrizzlePriceCheck = {
  probNow: number
  timeWeightedProb: number
  unbroken: boolean
  referenceProbs: number[]
}

export type DrizzlePriceSnapshot = {
  // The market's own price, where it has one pool (cpmm-1).
  market?: DrizzlePriceCheck
  // Each unresolved answer's price, on a multiple choice market.
  answers: { [answerId: string]: DrizzlePriceCheck }
  // On a market whose answers sum to one: an answer was added inside the
  // window. Adding it re-priced the others, and no bet records that, so
  // their averages can't be trusted until the window has passed.
  answerAddedInWindow: boolean
}

type SnapshotRow = {
  now_ms: number
  mechanism: string
  pool: { YES: number; NO: number } | null
  p: number | null
  sums_to_one: boolean | null
  answers: {
    id: string
    poolYes: number
    poolNo: number
    p: number | null
    resolved: boolean
    createdTime: number
  }[]
  moves: {
    answerId: string | null
    weightedSeconds: number
    coveredSeconds: number
    lastMoveMs: number
    lastProbAfter: number
    widestBreak: number
    minProb: number
    maxProb: number
  }[]
}

// Every price of a market the drizzle could deepen, with its time-weighted
// average over the last DRIZZLE_PRICE_WINDOW_MS.
//
// One statement, so the pools and the bets are read as of the same moment,
// on the database's clock. The price history is the bets that moved a price
// (prob_before <> prob_after) in the window, each giving the price that
// stood before it. That includes a trade's legs on a market's other answers,
// which are recorded as redemptions; rows whose two prices are equal
// (redemption pairs, resting orders) carry an old price and are left out.
// Bets are taken in the order of their times, and the query also reports
// whether they join up in that order (PriceMoves): two made in the same
// millisecond can come out either way round.
//
// Read it outside the drizzle's own transaction: a serializable transaction
// that reads a busy market's bets can be made to fail by any bet anywhere
// (see create-answer-cpmm.ts), and the drizzle has no use for it. The
// transaction checks the pools it reads itself against the prices found here
// (getDrizzleLossWaitReason), so a bet that lands in between is checked
// like any other move.
export const getDrizzlePriceSnapshot = async (
  pg: SupabaseDirectClient,
  contractId: string
): Promise<DrizzlePriceSnapshot | undefined> => {
  const row = await pg.oneOrNone<SnapshotRow>(
    `with clock as (
      select now() as now_ts,
        now() - $2 * interval '1 millisecond' as window_start
    ),
    moves as (
      select b.answer_id, b.created_time, b.prob_before, b.prob_after,
        b.bet_id
      from contract_bets b, clock
      where b.contract_id = $1
        and b.created_time > clock.window_start
        and b.prob_before is not null
        and b.prob_after is not null
        and b.prob_before <> b.prob_after
    ),
    segments as (
      select m.answer_id, m.created_time, m.prob_before, m.prob_after,
        extract(epoch from m.created_time - coalesce(
          lag(m.created_time) over in_order,
          (select window_start from clock)
        )) as seconds,
        abs(m.prob_before - lag(m.prob_after) over in_order) as path_break,
        lead(m.bet_id) over in_order is null as is_last
      from moves m
      window in_order as (
        partition by m.answer_id order by m.created_time, m.bet_id
      )
    ),
    by_answer as (
      select answer_id,
        sum(prob_before * seconds) as weighted_seconds,
        sum(seconds) as covered_seconds,
        max(created_time) as last_move,
        max(prob_after) filter (where is_last) as last_prob_after,
        coalesce(max(path_break), 0) as widest_break,
        least(min(prob_before), min(prob_after)) as min_prob,
        greatest(max(prob_before), max(prob_after)) as max_prob
      from segments
      group by answer_id
    )
    select
      (extract(epoch from clock.now_ts) * 1000)::float8 as now_ms,
      c.mechanism,
      c.data->'pool' as pool,
      (c.data->>'p')::float8 as p,
      (c.data->>'shouldAnswersSumToOne')::boolean as sums_to_one,
      (
        select coalesce(jsonb_agg(jsonb_build_object(
          'id', a.id,
          'poolYes', a.pool_yes,
          'poolNo', a.pool_no,
          'p', a.p,
          'resolved', a.resolution is not null,
          'createdTime', (extract(epoch from a.created_time) * 1000)::float8
        )), '[]'::jsonb)
        from answers a
        where a.contract_id = c.id
      ) as answers,
      (
        select coalesce(jsonb_agg(jsonb_build_object(
          'answerId', s.answer_id,
          'weightedSeconds', s.weighted_seconds::float8,
          'coveredSeconds', s.covered_seconds::float8,
          'lastMoveMs', (extract(epoch from s.last_move) * 1000)::float8,
          'lastProbAfter', s.last_prob_after::float8,
          'widestBreak', s.widest_break::float8,
          'minProb', s.min_prob::float8,
          'maxProb', s.max_prob::float8
        )), '[]'::jsonb)
        from by_answer s
      ) as moves
    from contracts c, clock
    where c.id = $1`,
    [contractId, DRIZZLE_PRICE_WINDOW_MS]
  )
  if (!row) return undefined

  const now = Number(row.now_ms)
  const check = (
    probNow: number,
    answerId: string | null
  ): DrizzlePriceCheck => {
    const moved = row.moves.find((m) => m.answerId === answerId)
    return getReferenceProbs({
      probNow,
      moves: moved && {
        weightedSeconds: Number(moved.weightedSeconds),
        coveredSeconds: Number(moved.coveredSeconds),
        lastMoveTime: Number(moved.lastMoveMs),
        lastProbAfter: Number(moved.lastProbAfter),
        widestBreak: Number(moved.widestBreak),
        minProb: Number(moved.minProb),
        maxProb: Number(moved.maxProb),
      },
      now,
    })
  }

  const snapshot: DrizzlePriceSnapshot = {
    answers: {},
    answerAddedInWindow: false,
  }
  if (row.mechanism === 'cpmm-1' && row.pool) {
    snapshot.market = check(
      getCpmmProbability(row.pool, Number(row.p ?? 0.5)),
      null
    )
  }
  for (const a of row.answers) {
    if (a.resolved) continue
    const pool = { YES: Number(a.poolYes), NO: Number(a.poolNo) }
    snapshot.answers[a.id] = check(
      getCpmmProbability(pool, Number(a.p ?? 0.5)),
      a.id
    )
  }
  if (row.sums_to_one && row.answers.length > 0) {
    // The answers a market opens with share one creation time; a later one
    // was added since.
    const opened = Math.min(...row.answers.map((a) => Number(a.createdTime)))
    snapshot.answerAddedInWindow = row.answers.some(
      (a) =>
        Number(a.createdTime) > opened &&
        Number(a.createdTime) > now - DRIZZLE_PRICE_WINDOW_MS
    )
  }
  return snapshot
}

// Why the drizzle can't go by the check for a market's own pending liquidity
// on this run, if it can't: undefined means the check covers every pool the
// liquidity would go into. `contract` is the market as read inside the
// drizzle's transaction; its liquidity goes into every unresolved answer's
// pool.
export const getDrizzleWaitReason = (
  snapshot: DrizzlePriceSnapshot | undefined,
  contract: CPMMContract | CPMMMultiContract
) => {
  if (!snapshot) return 'no price check'
  if (contract.mechanism === 'cpmm-1')
    return snapshot.market ? undefined : 'a price the check has not seen'
  for (const answer of contract.answers) {
    if (answer.resolution) continue
    const reason = getAnswerDrizzleWaitReason(snapshot, answer)
    if (reason) return reason
  }
  return undefined
}

// The same for one answer's own pending liquidity, which goes into that
// answer's pool alone.
export const getAnswerDrizzleWaitReason = (
  snapshot: DrizzlePriceSnapshot | undefined,
  answer: Pick<Answer, 'id'>
) => {
  if (!snapshot) return 'no price check'
  if (snapshot.answerAddedInWindow) return 'an answer added in the window'
  if (!snapshot.answers[answer.id]) return 'a price the check has not seen'
  return undefined
}

// A pool the drizzle would put liquidity into (an answer's, or a binary
// market's own): as read inside the drizzle's transaction, and as it would be
// with the liquidity in.
export type DrizzledPool = {
  answerId?: string
  before: PricedPool
  after: PricedPool
}

// Why `amount` of liquidity shouldn't go into `pools` on this run, if it
// shouldn't: undefined means that prices going back to where the check found
// them over the window would cost it no more than the share allowed
// (common/src/liquidity-drizzle.ts).
export const getDrizzleLossWaitReason = (
  snapshot: DrizzlePriceSnapshot | undefined,
  pools: DrizzledPool[],
  amount: number
) => {
  if (!snapshot) return 'no price check'
  if (!(amount > 0)) return 'nothing to add'
  const deepenings: PoolDeepening[] = []
  for (const { answerId, before, after } of pools) {
    const check =
      answerId === undefined ? snapshot.market : snapshot.answers[answerId]
    if (!check) return 'a price the check has not seen'
    deepenings.push({ before, after, referenceProbs: check.referenceProbs })
  }
  const loss = getDeepeningLoss(deepenings)
  if (isSettledDeepening(loss, amount)) return undefined
  if (!Number.isFinite(loss)) return 'prices the check cannot work with'
  const percent = ((100 * loss) / amount).toFixed(2)
  return `prices that have not settled (at their recent prices the liquidity would be down ${percent}%)`
}
