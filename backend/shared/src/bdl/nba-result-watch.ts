import { MULTI_CPMM_MECHANISMS_SQL } from 'common/contract'
import { MANIFOLD_SPORTS_USER_IDS } from 'common/sports'
import { DAY_MS } from 'common/util/time'
import type { SportsLiveScore } from 'common/sports-schedule'
import type { SupabaseDirectClient } from '../supabase/init'

export const NBA_CORRECTION_WINDOW_MS = 3 * DAY_MS
// Use with contracts aliased as c. A later native unresolve keeps the first
// immutable resolution edit under an undone key, even before the first poll.
export const nbaFirstResolution = `(
           select to_jsonb((regexp_match(e.idempotency_key,
             '^(?:undone:[0-9]+:)?resolution:market:([1-9][0-9]{0,12})$'))[1]::bigint)
           from contract_edits e where e.contract_id=c.id and
             e.idempotency_key ~ '^(?:undone:[0-9]+:)?resolution:market:[1-9][0-9]{0,12}$'
           order by e.id limit 1)`

const officialMarket = `creator_id = any($5) and data @> $4::jsonb
  and token = 'MANA' and visibility = 'public' and deleted is not true
  and coalesce(data->'sportsFixture', 'false'::jsonb) = 'false'::jsonb
  and mechanism in ${MULTI_CPMM_MECHANISMS_SQL}`

export async function recordNbaResultCheck(
  pg: SupabaseDirectClient,
  id: string,
  identity: Record<string, unknown>,
  score: SportsLiveScore,
  readStartedAt: number,
  binding: {
    sportsFundedAnswerIds: string[]
    sportsEntrantIds: (number | null)[]
  },
  firstPaidAt: number
) {
  // Only changed observations enter settlement. A later read of the same
  // result advances the watermark without invalidating a pending correction.
  await pg.oneOrNone(
    `update contracts c set data = data || jsonb_build_object(
         'sportsFirstResolutionTime', $9::bigint, 'sportsResultCheckedTime', $3::bigint
       ) || case when (c.resolution is not null or c.data ? 'sportsPendingCorrection') and (coalesce(data->'sportsCorrectionObservation', data->'sportsFinalObservation')
                          - 'sportsLiveUpdatedTime') @> ($1::jsonb - 'sportsLiveUpdatedTime')
                 then '{}'::jsonb else jsonb_build_object('sportsCorrectionObservation', $1::jsonb) end
      where id=$2 and ${officialMarket} and ((resolution is not null and data->'isResolved'='true'::jsonb) or jsonb_typeof(data->'sportsPendingCorrection')='object'
             or (c.resolution is null and ${nbaFirstResolution} = to_jsonb($9::bigint)
                 and coalesce((data->>'lastUpdatedTime')::numeric,0) <= $6::bigint))
        and data->'sportsFinalObservation' @> $4::jsonb and data @> $8::jsonb
        and data->'sportsFundedAnswerIds' = $8::jsonb->'sportsFundedAnswerIds'
        and data->'sportsEntrantIds' = $8::jsonb->'sportsEntrantIds'
        and $9::bigint between $3::bigint - $7::bigint and $3::bigint
        and coalesce((data->>'sportsResultCheckedTime')::numeric,(data->>'sportsLiveUpdatedTime')::numeric,0)
            <= $6::bigint
        and coalesce((data->>'sportsResultCheckedTime')::numeric,0) < $3::bigint
      returning id`,
    [
      JSON.stringify({ ...identity, ...score }),
      id,
      score.sportsLiveUpdatedTime,
      JSON.stringify(identity),
      MANIFOLD_SPORTS_USER_IDS,
      readStartedAt,
      NBA_CORRECTION_WINDOW_MS,
      JSON.stringify(binding),
      firstPaidAt,
    ]
  )
}
