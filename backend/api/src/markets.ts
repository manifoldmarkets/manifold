import {
  createSupabaseDirectClient,
  SupabaseDirectClient,
} from 'shared/supabase/init'
import { Column } from 'common/supabase/utils'
import { toLiteMarket } from 'common/api/market-types'
import { type APIHandler } from './helpers/endpoint'
import {
  join,
  orderBy,
  select,
  where,
  limit as lim,
  renderSql,
  from,
} from 'shared/supabase/sql-builder'

const SORT_COLUMNS = {
  'created-time': 'created_time',
  'updated-time': 'last_updated_time',
  'last-bet-time': 'last_bet_time',
  'last-comment-time': 'last_comment_time',
} as const

// mqp: this pagination approach is technically incorrect if multiple contracts
// have the exact same createdTime, but that's very unlikely
const getBeforeValue = async <T extends Column<'contracts'>>(
  pg: SupabaseDirectClient,
  beforeId: string | undefined,
  sortColumn: T
) => {
  if (beforeId) {
    return pg.oneOrNone(
      `select ${sortColumn} from contracts where id = $1`,
      [beforeId],
      (r) => (r ? new Date(r[sortColumn]).toISOString() : undefined)
    )
  } else {
    return undefined
  }
}

// Only fetches contracts with 'public' visibility
export const getMarkets: APIHandler<'markets'> = async ({
  limit,
  userId,
  groupId,
  before,
  sort,
  order,
}) => {
  const pg = createSupabaseDirectClient()
  const sortColumn = SORT_COLUMNS[sort ?? 'created-time']
  const beforeVal = before
    ? await getBeforeValue(pg, before, sortColumn)
    : undefined

  const query = getMarketsSql({
    sortColumn,
    order: order ?? 'desc',
    beforeVal,
    limit,
    userId,
    groupId,
  })
  return await pg.map(query, undefined, (r) => toLiteMarket(r.data))
}

export const getMarketsSql = (args: {
  sortColumn: (typeof SORT_COLUMNS)[keyof typeof SORT_COLUMNS]
  order: 'asc' | 'desc'
  beforeVal: string | null | undefined
  limit: number | undefined
  userId: string | undefined
  groupId: string | undefined
}) => {
  const { sortColumn, order, beforeVal, limit, userId, groupId } = args
  // `desc nulls last` is an order no index on these columns gives, so the
  // default listing (newest first) read and sorted every public market for
  // each page. created_time is never null in practice. Leaving nulls out says
  // so to the planner, which can then walk contracts_created_time and stop at
  // the limit, and it keeps a null from ever sorting first. The other sort
  // columns do hold nulls, which must stay last, so they keep the clause.
  const newestFirst = sortColumn === 'created_time' && order === 'desc'

  return renderSql(
    select('contracts.data'),
    from('contracts'),
    where(`visibility = 'public'`),
    groupId &&
      join('group_contracts on group_contracts.contract_id = contracts.id'),
    groupId && where('group_contracts.group_id = ${groupId}', { groupId }),
    userId && where('creator_id = ${userId}', { userId }),
    beforeVal !== undefined && where(`${sortColumn} < $1`, [beforeVal]),
    newestFirst && where('created_time is not null'),
    orderBy(
      newestFirst ? 'created_time desc' : `${sortColumn} ${order} nulls last`
    ),
    limit && lim(limit)
  )
}
