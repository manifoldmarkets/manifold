import { MANIFOLD_SPORTS_USER_IDS } from 'common/sports'
import { MULTI_CPMM_MECHANISMS_SQL } from 'common/contract'
import type { SupabaseTransaction } from './supabase/init'

/** Apply only newer observations to an unresolved market. Provider-bound writes also
 * recheck the original identity and public eligibility after a concurrent edit. */
export async function updateSportsScore(
  pg: Pick<SupabaseTransaction, 'oneOrNone'>,
  id: string,
  patch: Record<string, unknown>,
  binding?: {
    identity: Record<string, unknown>
    readStartedAt: number
    closeOnFinal?: { closeTime: number }
    rescheduledClose?: number
  }
) {
  const time = patch.sportsLiveUpdatedTime
  if (typeof time !== 'number' || !Number.isFinite(time))
    throw new Error('Score update time must be finite')
  const closing = binding?.closeOnFinal
  // A bet already holding this row may finish before the final can close it.
  // Record the actual cutoff inside the lock and preserve any earlier deadline.
  const cutoff = closing
    ? `with locked as materialized (
    select close_time from contracts where id=$2 for update
  ), cutoff as materialized (
    select least(floor(extract(epoch from close_time)*1000)::bigint,
      floor(extract(epoch from clock_timestamp())*1000)::bigint) as ms from locked
  )`
    : ''
  const reschedule = binding?.rescheduledClose
  const closePatch = closing
    ? " || jsonb_build_object('closeTime', cutoff.ms, 'sportsFinalCutoffTime', cutoff.ms)"
    : reschedule !== undefined
    ? ` || case when close_time > clock_timestamp() and data->'sportsScheduledCloseTime' = data->'closeTime'
          and coalesce(data->>'sportsLiveStatus','') not in ('IN_PLAY','PAUSED')
          then jsonb_build_object('closeTime',$7::bigint) else '{}'::jsonb end`
    : ''
  const bound = binding
    ? `and data @> $4::jsonb and creator_id = any($5)
       and coalesce((data->>'sportsLiveUpdatedTime')::numeric, 0) <= $6::numeric
       and token = 'MANA' and visibility = 'public' and deleted is not true
       and mechanism in ${MULTI_CPMM_MECHANISMS_SQL}
       and coalesce(data->'sportsFixture', 'false'::jsonb) = 'false'::jsonb
       ${
         closing
           ? `and close_time = to_timestamp($7::double precision / 1000)`
           : `and (($1::jsonb)->>'sportsLiveStatus' <> 'FINISHED'
                or close_time < to_timestamp($3::double precision / 1000))`
       }
       and coalesce(data->>'sportsLiveStatus','') not in ('FINISHED','CANCELLED')`
    : ''
  const row = await pg.oneOrNone<{ id: string }>(
    `${cutoff} update contracts set data = data || $1::jsonb${closePatch} ${
      closing ? 'from cutoff' : ''
    }
     where id = $2 and resolution is null
       and not coalesce((data->>'isResolved')::boolean, false)
       and coalesce((data->>'sportsLiveUpdatedTime')::numeric, 0) < $3::numeric
       ${bound}
     returning id`,
    [
      JSON.stringify(patch),
      id,
      time,
      ...(binding
        ? [
            JSON.stringify(binding.identity),
            MANIFOLD_SPORTS_USER_IDS,
            binding.readStartedAt,
            ...(closing
              ? [closing.closeTime]
              : reschedule !== undefined
              ? [reschedule]
              : []),
          ]
        : []),
    ]
  )
  return row !== null
}
