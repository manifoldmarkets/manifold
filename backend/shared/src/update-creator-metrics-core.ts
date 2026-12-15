import { DAY_MS } from 'common/util/time'
import {
  createSupabaseDirectClient,
  SupabaseDirectClient,
} from 'shared/supabase/init'
import { log } from 'shared/utils'

import { buildArray } from 'common/util/array'
import { bulkInsert, bulkUpdateData } from 'shared/supabase/utils'
import { chunk } from 'lodash'
export const CREATOR_UPDATE_FREQUENCY = 57
export async function updateCreatorMetricsCore() {
  const now = Date.now()
  const yesterday = now - DAY_MS
  const weekAgo = now - DAY_MS * 7
  const monthAgo = now - DAY_MS * 30
  const pg = createSupabaseDirectClient()
  log('Loading active creators...')
  const allActiveUserIds = await pg.map(
    `
      select contracts.creator_id, latest_cph.ts
      from (
        select distinct creator_id
        from contracts
        where outcome_type != 'POLL' and outcome_type != 'BOUNTY'
        and close_time > now() - interval '1 week'
      ) contracts
        left join lateral (
        select ts
        from creator_portfolio_history
        where user_id = contracts.creator_id
        order by ts desc
        limit 1
      ) latest_cph on true
      order by latest_cph.ts nulls first`,
    [],
    (r) => r.creator_id as string
  )
  const updatesPerDay = (24 * 60) / CREATOR_UPDATE_FREQUENCY
  const activeUserIds = allActiveUserIds.slice(
    0,
    allActiveUserIds.length / updatesPerDay
  )
  log(`Loaded ${activeUserIds.length} active creators.`)

  log('Loading creator portfolio updates...')
  const creatorPortfolioUpdates = await pg.map(
    `
        select creator_id,
        sum(contracts.view_count) as views,
        sum((contracts.data->'volume')::numeric) as volume,
        sum((contracts.data->'uniqueBettorCount')::bigint) as unique_bettors,
        sum((contracts.data->'collectedFees'->'creatorFee')::numeric) as fees_earned
        from contracts
        where creator_id in ($1:list)
        and contracts.outcome_type != 'POLL' and contracts.outcome_type != 'BOUNTY'
        group by creator_id
    `,
    [activeUserIds],
    (r) => ({
      user_id: r.creator_id as string,
      views: r.views as number,
      volume: r.volume as number,
      unique_bettors: Number(r.unique_bettors),
      fees_earned: r.fees_earned as number,
    })
  )
  log(`Loaded ${creatorPortfolioUpdates.length} creator portfolio updates.`)
  // TODO: after a week of calculating creator traders we can just use creator_portfolio_history instead of user cached traders
  const creatorTraders = await getPeriodTradersByUserId(
    pg,
    activeUserIds,
    yesterday,
    weekAgo,
    monthAgo
  )
  const userUpdates = Object.entries(creatorTraders).map(([id, traders]) => ({
    id,
    creatorTraders: {
      ...traders,
      allTime:
        creatorPortfolioUpdates.find((c) => c.user_id === id)?.unique_bettors ??
        0,
    },
  }))
  const chunkSize = 50
  const userUpdateChunks = chunk(userUpdates, chunkSize)
  log('Writing updates and inserts...')
  await Promise.all(
    buildArray(
      creatorPortfolioUpdates.length > 0 &&
        bulkInsert(pg, 'creator_portfolio_history', creatorPortfolioUpdates)
          .catch((e) => log.error('Error inserting user portfolio history', e))
          .then(() =>
            log('Finished creating Supabase portfolio history entries...')
          ),
      Promise.all(
        userUpdateChunks.map(async (chunk) =>
          bulkUpdateData(pg, 'users', chunk)
        )
      )
        .catch((e) => log.error('Error bulk writing user updates', e))
        .then(() => log('Committed Firestore writes.'))
    )
  )

  log('Done.')
}

const getPeriodTradersByUserId = async (
  pg: SupabaseDirectClient,
  activeUserIds: string[],
  yesterday: number,
  weekAgo: number,
  monthAgo: number
) => {
  log('Loading creator trader counts...')
  const [yesterdayTraders, weeklyTraders, monthlyTraders] = await Promise.all(
    [yesterday, weekAgo, monthAgo].map((t) =>
      getCreatorTraders(pg, activeUserIds, t)
    )
  )
  log(`Loaded creator trader counts.`)
  return Object.fromEntries(
    activeUserIds.map((userId) => {
      const creatorTraders = {
        daily: yesterdayTraders[userId] ?? 0,
        weekly: weeklyTraders[userId] ?? 0,
        monthly: monthlyTraders[userId] ?? 0,
      }
      return [userId, creatorTraders]
    })
  )
}

const getCreatorTraders = async (
  pg: SupabaseDirectClient,
  userIds: string[],
  since: number
) => {
  // Drive from the creators' contracts so we only read trades on those
  // contracts, rather than materializing every recent trade on the site.
  return Object.fromEntries(
    await pg.map(
      `with creator_trades as (
         select c.creator_id, cb.contract_id, cb.user_id
         from contracts as c
         join contract_bets as cb on cb.contract_id = c.id
           and cb.created_time >= $2
         where c.creator_id in ($1:list)
           and c.outcome_type != 'POLL'
           and c.outcome_type != 'BOUNTY'

         union all

         select c.creator_id, e.contract_id, e.user_id
         from contracts as c
         join contract_perp_events as e on e.contract_id = c.id
           and e.ts >= $2
           and e.user_id is not null
           and e.event_type in ('open', 'add', 'close')
           and e.data->>'reason' is distinct from 'funding'
           and e.data->>'reason' is distinct from 'flip'
           and e.data->>'reason' is distinct from 'resolve-market'
         where c.creator_id in ($1:list)
       )
       select creator_id,
         count(distinct (contract_id, user_id))::int as total
       from creator_trades
       group by creator_id`,
      [userIds, new Date(since).toISOString()],
      (r) => [r.creator_id as string, r.total as number]
    )
  )
}
