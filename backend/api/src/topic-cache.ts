import { MINUTE_MS } from 'common/util/time'
import { SupabaseDirectClient } from 'shared/supabase/init'
import { log } from 'shared/utils'

// The page is the same for everyone, so it is built once and served from
// memory. A request that finds the last build a little old still gets it at
// once, and starts the next build for whoever comes after.
const FRESH_MS = 2 * MINUTE_MS
const MAX_STALE_MS = 15 * MINUTE_MS

export function topicCache<T>(
  name: string,
  build: (now: number) => Promise<T>
) {
  let cached: { data: T; time: number } | undefined
  let building: Promise<T> | undefined

  return async () => {
    const now = Date.now()
    if (cached && now - cached.time < FRESH_MS) return cached.data

    if (!building) {
      const started = Date.now()
      building = build(started)
        .then((data) => {
          cached = { data, time: Date.now() }
          log(name + ' built', { ms: Date.now() - started })
          return data
        })
        .finally(() => {
          building = undefined
        })
      // Logged once per build, however many requests were waiting on it. Those
      // served the last build below never see the failure.
      building.catch((e) =>
        log.error(name + ' build failed', {
          error: e instanceof Error ? e.message : String(e),
        })
      )
    }

    if (cached && now - cached.time < MAX_STALE_MS) return cached.data
    return await building
  }
}
export type DayPriorRow = { contract_id: string; day: number; prior: number }
// Opens from Browse lists and search results: the last 24 hours, and the 7
// days before.
//
// user_contract_interactions has no index on time, and reading each market's
// whole click history took 40 seconds for 800 markets. Its ids rise with time,
// so find how far back 8 days is in rows, and read only from there.
const CLICK_ROW_STEPS = [
  25_000, 50_000, 100_000, 200_000, 400_000, 800_000, 1_600_000, 3_200_000,
]
export async function getBrowseClicks(pg: SupabaseDirectClient, ids: string[]) {
  const { from_id } = await pg.one<{ from_id: string | null }>(
    `with m as (select max(id) as max_id from user_contract_interactions),
     probes as (
       select step,
              (select created_time from user_contract_interactions
               where id <= m.max_id - step
               order by id desc limit 1) as t
       from m, unnest($1::bigint[]) as step
     )
     -- The fewest rows back that reach past 8 days ago, or past the first row.
     select ((select max_id from m) - min(step))::text as from_id
     from probes
     where t is null or t < now() - interval '8 days'`,
    [CLICK_ROW_STEPS]
  )
  if (from_id === null) {
    // No clicks at all, or more than 400,000 interactions a day (40 times
    // today's): leave the signal out rather than read a part of the week.
    log('get-ai-hub: no 8-day window found for browse clicks')
    return []
  }
  // The recent rows are read first and filtered after, so the planner cannot
  // go back to the per-market index.
  return await pg.manyOrNone<DayPriorRow>(
    `with recent as materialized (
       select contract_id, created_time
       from user_contract_interactions
       where id > $2::bigint
         and name = 'browse click'
         and created_time > now() - interval '8 days'
     )
     select contract_id,
            (count(*) filter (where created_time > now() - interval '1 day'))::int as day,
            (count(*) filter (where created_time <= now() - interval '1 day'))::int as prior
     from recent
     where contract_id = any($1)
     group by 1`,
    [ids, from_id]
  )
}
