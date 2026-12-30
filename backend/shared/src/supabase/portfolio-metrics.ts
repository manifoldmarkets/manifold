import { millisToTs } from 'common/supabase/utils'
import { SupabaseDirectClient } from './init'
import { convertPortfolioHistory } from 'common/supabase/portfolio-metrics'
import { first } from 'lodash'

// The portfolio as it stood at that time. A snapshot is only saved when
// something changed, so that is the last one from before. Undefined if that
// one may be gone: after a month, downsamplePortfolioHistory turns a day's
// snapshots into averages. The latest row is never averaged.
export async function getPortfolioAt(
  userId: string,
  time: number,
  pg: SupabaseDirectClient
) {
  const findLast = (table: string, condition = '') =>
    pg.map(
      `select *
      from ${table}
      where user_id = $1
      and ts <= $2
      ${condition}
      order by ts desc
      limit 1
      `,
      [userId, millisToTs(time)],
      convertPortfolioHistory
    )
  const portfolio =
    first(await findLast('user_portfolio_history_latest')) ??
    first(
      await findLast(
        'user_portfolio_history',
        `and ts > now() - interval '1 month'`
      )
    )
  return portfolio && { ...portfolio, timestamp: time }
}

export async function getPortfolioHistory(
  userId: string,
  start: number,
  limit: number,
  pg: SupabaseDirectClient
) {
  return pg.map(
    `select *
    from user_portfolio_history
    where user_id = $1
    and ts > $2
    order by ts
    limit $3
    `,
    [userId, millisToTs(start), limit],
    convertPortfolioHistory
  )
}
