import { SPICE_TO_MANA_CONVERSION_RATE } from 'common/envs/constants'
import { getCutoff } from 'common/period'
import { millisToTs } from 'common/supabase/utils'
import { SupabaseDirectClient } from './init'
import { convertPortfolioHistory } from 'common/supabase/portfolio-metrics'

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

// Each person's mana profit this week, counted the way their profile counts it
// (getPortfolioValues in web): net worth less deposits now, minus the same when
// the week began. A snapshot is only saved when something changed, so that is
// the last one before the week. A newer account began at zero. Leaves out
// anyone whose snapshot is too old to tell: portfolios of people who are away
// are looked at only now and then.
export async function getWeeklyProfits(
  userIds: string[],
  pg: SupabaseDirectClient
): Promise<{ [userId: string]: number | undefined }> {
  const netProfit = (row: string) =>
    `(${row}.balance + ${row}.spice_balance * $3 + ${row}.investment_value - ${row}.total_deposits)`
  return Object.fromEntries(
    await pg.map(
      `select latest.user_id,
        ${netProfit('latest')} -
          case when u.created_time > $2 then 0 else ${netProfit('start')} end
          as profit
      from user_portfolio_history_latest latest
      join users u on u.id = latest.user_id
      left join lateral (
        select * from user_portfolio_history h
        where h.user_id = latest.user_id
        and h.ts <= $2 and h.ts > $2::timestamp - interval '1 day'
        order by h.ts desc
        limit 1
      ) start on true
      where latest.user_id = any($1)
      and latest.last_calculated > now() - interval '1 day'
      and (start.user_id is not null or u.created_time > $2)`,
      [userIds, millisToTs(getCutoff('weekly')), SPICE_TO_MANA_CONVERSION_RATE],
      (r) => [r.user_id, r.profit]
    )
  )
}
