import { APIParams } from 'common/api/schema'
import { Bet, LimitBet } from 'common/bet'
import { BET_COUNT_CAP } from 'common/bet-count'
import { ContractComment } from 'common/comment'
import { ContractMetric } from 'common/contract-metric'
import { convertBet } from 'common/supabase/bets'
import { millisToTs } from 'common/supabase/utils'
import { buildArray } from 'common/util/array'
import { removeUndefinedProps } from 'common/util/object'
import { bulkUpdateUserMetricsWithNewBetsOnly } from 'shared/helpers/user-contract-metrics'
import { pgp, SupabaseDirectClient } from 'shared/supabase/init'
import { bulkInsert, bulkInsertQuery, insert } from 'shared/supabase/utils'
import { broadcastOrders } from 'shared/websockets/helpers'
import {
  from,
  join,
  limit,
  orderBy,
  renderSql,
  select,
  where,
} from './sql-builder'

export const getBetsDirect = async (
  pg: SupabaseDirectClient,
  ids: string[]
) => {
  return await pg.map(
    `select * from contract_bets where bet_id in ($1:list)`,
    [ids],
    convertBet
  )
}

export const getBetsWithFilter = async (
  pg: SupabaseDirectClient,
  options: APIParams<'bets'>
) => {
  return await pg.map(getBetsWithFilterSql(options), undefined, convertBet)
}

export const getBetsWithFilterSql = (options: APIParams<'bets'>) => {
  const {
    contractId,
    userId,
    filterRedemptions,
    afterTime,
    beforeTime,
    commentRepliesOnly,
    answerId,
    includeZeroShareRedemptions,
    order,
    limit: limitValue,
    kinds,
    count,
    points,
    minAmount,
    excludeApi,
  } = options

  // One market's chart without redemptions: everything it needs is in the
  // index contract_bets_historical_probs_non_redemption.
  const isIndexedChart =
    !!points &&
    !!filterRedemptions &&
    // An empty id is no market: see the first condition below.
    !!contractId &&
    !Array.isArray(contractId) &&
    !userId &&
    !kinds &&
    !commentRepliesOnly &&
    !excludeApi &&
    minAmount === undefined

  const conditions = buildArray(
    !contractId && [
      join('contracts on contracts.id = contract_bets.contract_id'),
      where('contracts.visibility = ${visibility}', { visibility: 'public' }),
    ],

    contractId &&
      (Array.isArray(contractId)
        ? where('contract_id = ANY(${contractId})', { contractId })
        : where('contract_id = ${contractId}', { contractId })),

    userId && where('user_id = ${userId}', { userId }),

    kinds == 'open-limit' &&
      where(
        `contract_bets.is_filled = false and contract_bets.is_cancelled = false`
      ),

    afterTime !== undefined &&
      where('contract_bets.created_time > ${afterTime}', {
        afterTime: millisToTs(afterTime),
      }),

    beforeTime !== undefined &&
      where('contract_bets.created_time < ${beforeTime}', {
        beforeTime: millisToTs(beforeTime),
      }),

    commentRepliesOnly && [
      // Kept as its own condition: it is the predicate of the partial index
      // contract_bets_comment_replies.
      where(`contract_bets.data->>'replyToCommentId' is not null`),
      // The id comes from the bet request, so it can name a comment anywhere.
      // A bet replies to a comment only on its own market, or on the sibling:
      // comments are kept on the mana market, and a bet on the cash market
      // beside it replies to one there. on-create-bet counts a reply by the
      // same rule.
      where(
        `exists (
          select 1 from contract_comments reply_comment
          where reply_comment.comment_id = contract_bets.data->>'replyToCommentId'
          and (
            reply_comment.contract_id = contract_bets.contract_id
            or reply_comment.contract_id = (
              select bet_market.data->>'siblingContractId'
              from contracts bet_market
              where bet_market.id = contract_bets.contract_id
            )
          )
        )`
      ),
    ],

    answerId !== undefined && where('answer_id = ${answerId}', { answerId }),

    filterRedemptions && where('is_redemption = false'),

    // With redemptions filtered out above, every row left passes this. A count
    // or a chart that has to check it reads each row from the table when the
    // index alone would do. Other queries keep it, so their plans don't change.
    !includeZeroShareRedemptions &&
      !(count && filterRedemptions) &&
      !isIndexedChart &&
      where(`(shares != 0 or is_redemption = false or loan_amount != 0)`),

    excludeApi &&
      where(`coalesce((contract_bets.data->>'isApi')::boolean, false) = false`),

    minAmount !== undefined &&
      where(`abs((contract_bets.data->>'amount')::numeric) >= ${minAmount}`, {
        minAmount,
      })
  )
  if (count) {
    // Count takes precedence over points. A count has no chart ordering.
    // Counts at most BET_COUNT_CAP rows, so the work is bounded whatever the
    // market's size. `select 1` keeps the scan off the table where an index
    // covers the filters. The request's `limit` never applied to a count.
    const cappedRows = renderSql(
      select('1'),
      from('contract_bets'),
      ...conditions,
      limit(BET_COUNT_CAP)
    )
    return `select count(*) from (\n${cappedRows}\n) as capped_bets`
  }

  const selection = points
    ? select(
        'contract_bets.created_time, contract_bets.prob_before, contract_bets.prob_after, contract_bets.answer_id'
      )
    : select('contract_bets.*')

  // A limited points query returns a random sample from across the whole
  // history; callers sort it by createdTime later.
  const ordering = points
    ? isIndexedChart
      ? // A hash of the trade's time is as random as its id, and the time is in
        // the index. Sampling by bet_id, which is not, fetched every one of the
        // market's trades from the table: over a minute on a big market, so its
        // chart never loaded. The rest settles ties the same way every time:
        // trades on several answers at once share a time.
        orderBy(
          'hashint8((extract(epoch from contract_bets.created_time) * 1000000)::bigint), contract_bets.created_time, contract_bets.answer_id'
        )
      : // The rest read the table anyway. In id order, one that wants few rows
        // can stop early.
        orderBy('contract_bets.bet_id')
    : orderBy(
        `contract_bets.created_time ${order ? order.toLowerCase() : 'desc'}`
      )

  return renderSql(
    selection,
    from('contract_bets'),
    ...conditions,
    ordering,
    limitValue != null && limit(limitValue)
  )
}

export const getBetsRepliedToComment = async (
  pg: SupabaseDirectClient,
  comment: ContractComment,
  contractId: string,
  siblingContractId?: string
) => {
  return await pg.map(
    `select * from contract_bets
    where data->>'replyToCommentId' = $1
    and created_time>=$2
    and (contract_id = $3 or contract_id = $4)`,
    [
      comment.id,
      millisToTs(comment.createdTime),
      contractId,
      siblingContractId,
    ],
    convertBet
  )
}

export const insertBet = async (
  bet: Omit<Bet, 'id'>,
  pg: SupabaseDirectClient,
  contractMetrics: ContractMetric[]
) => {
  const [updatedMetrics, insertedBet] = await Promise.all([
    bulkUpdateUserMetricsWithNewBetsOnly(pg, [bet], contractMetrics, true),
    insert(pg, 'contract_bets', betToRow(bet)),
  ])
  return { updatedMetrics, insertedBet }
}

export const insertZeroAmountLimitBet = async (
  bet: Bet,
  pg: SupabaseDirectClient
) => {
  return await insert(pg, 'contract_bets', betToRow(bet))
}

export const bulkInsertBets = async (
  pg: SupabaseDirectClient,
  bets: Bet[],
  contractMetrics: ContractMetric[]
) => {
  const [updatedMetrics, insertedBets] = await Promise.all([
    bulkUpdateUserMetricsWithNewBetsOnly(pg, bets, contractMetrics, true),
    bulkInsert(pg, 'contract_bets', bets.map(betToRow)),
  ])
  return { updatedMetrics, insertedBets }
}
export const bulkInsertBetsQuery = (bets: Bet[]) => {
  return bulkInsertQuery('contract_bets', bets.map(betToRow), false)
}

const betToRow = (bet: Bet | Omit<Bet, 'id'>) =>
  removeUndefinedProps({
    contract_id: bet.contractId,
    user_id: bet.userId,
    expires_at: bet.expiresAt ? millisToTs(bet.expiresAt) : null,
    bet_id: 'id' in bet ? bet.id : undefined,
    created_time: millisToTs(bet.createdTime),
    data: JSON.stringify(removeUndefinedProps(bet)),
  })

export const cancelLimitOrdersQuery = (limitOrders: LimitBet[]) => {
  if (!limitOrders.length) return { query: 'select 1 where false', bets: [] }
  return {
    query: pgp.as.format(
      `update contract_bets
    set data = data || '{"isCancelled":true}'
    where bet_id in ($1:list)`,
      [limitOrders.map((l) => l.id)]
    ),
    bets: limitOrders.map((b) => ({ ...b, isCancelled: true })),
  }
}

export const cancelLimitOrders = async (
  pg: SupabaseDirectClient,
  limitOrders: LimitBet[],
  options?: {
    // Pass false inside a transaction that may be retried, and broadcast the
    // returned orders once it has committed (see AnswerWriteOptions).
    broadcast?: boolean
  }
) => {
  if (limitOrders.length === 0) return []
  const { query, bets } = cancelLimitOrdersQuery(limitOrders)
  await pg.none(query)
  if (options?.broadcast !== false) broadcastOrders(bets)
  return bets
}
