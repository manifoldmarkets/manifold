import { seasonCountsPerpProfit } from 'common/leagues'
import { SupabaseDirectClient } from 'shared/supabase/init'

export const getPerpParticipantsForPlacement = async (
  pg: SupabaseDirectClient,
  placementSeason: number,
  start: Date,
  end: Date
): Promise<string[]> => {
  // Placement uses activity from the season that just ended.
  if (!seasonCountsPerpProfit(placementSeason - 1)) return []
  return pg.map(
    `with eligible as (
       select id from contracts
        where mechanism = 'perp' and token = 'MANA' and visibility = 'public'
          and coalesce((data->>'isRanked')::boolean, true)
     ), first_after as (
       -- If the first event after the boundary is an open, the pair was
       -- flat. All other event types require an existing position.
       select distinct on (e.contract_id, e.user_id) e.contract_id, e.user_id, e.event_type
         from contract_perp_events e join eligible c on c.id = e.contract_id
        where e.user_id is not null and e.applied_ts >= $2
        order by e.contract_id, e.user_id, e.id
     )
     select e.user_id
       from contract_perp_events e join eligible c on c.id = e.contract_id
      where e.user_id is not null and e.applied_ts >= $1 and e.applied_ts < $2
        and e.event_type in ('open', 'add', 'close')
        and e.data->>'reason' is distinct from 'resolve-market'
        and e.data->>'reason' is distinct from 'funding'
     union
     select user_id from first_after where event_type <> 'open'
     union
     select p.user_id from contract_perp_positions p join eligible c on c.id = p.contract_id
      where p.size > 0 and not exists (
        select 1 from first_after f where f.contract_id = p.contract_id and f.user_id = p.user_id
      )`,
    [start, end],
    (row) => row.user_id as string
  )
}
