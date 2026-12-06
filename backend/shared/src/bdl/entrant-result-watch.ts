import {
  BDL_LIVE_NO_RESULT_NA_MS,
  BDL_NO_RESULT_NA_MS,
} from 'common/bdl/constants'
import { isSportsBdlEnabled } from 'common/bdl/rollout'
import { MULTI_CPMM_MECHANISMS_SQL } from 'common/contract'
import { MANIFOLD_SPORTS_USER_IDS } from 'common/sports'
import { parseSportsKickoffMs } from 'common/sports-kickoff-interface'
import type { SportsLiveScore } from 'common/sports-schedule'
import type { SupabaseDirectClient } from '../supabase/init'
import { updateSportsScore } from '../update-sports-score'
import { log } from '../utils'
import { createFailureTracker, isProviderAuthFailure } from '../ops-alerts'
import { entrantWinnerIndex } from './entrant-result'
import type {
  EntrantLeague,
  EntrantObservation,
  FundedEntrants,
} from './entrant-markets'
import {
  nbaFirstResolution,
  NBA_CORRECTION_WINDOW_MS,
  recordNbaResultCheck,
} from './nba-result-watch'

// A participant event's results read that keeps failing emails on the third
// failure in a row; the watch retries it meanwhile. A refused key or plan
// (401, 403) emails at once. The one owner of a results read's failure: the
// readers (readUfcResults and the rest) throw it here, and don't count it.
const readFailures = createFailureTracker({
  label: '[sports-bdl] participant results for',
  afterFailures: 3,
})

type WatchedEntrants = FundedEntrants & {
  id: string
  competition: string
  start: string
  close: number
  scheduledClose: number | null
  firstPaid: number | null
  nativeIds: string[]
  entrantIds: (number | null)[]
}

/**
 * A funded event with no usable result a day after its trading closed: missing
 * from the feed, never marked final, a final without a winner, or a winner who
 * isn't one of the answers. It resolves N/A instead of waiting on a person. A
 * dated reschedule moves the close first. A real result inside the 72-hour
 * correction window re-resolves it. A failed read throws before this, so a
 * provider outage never resolves anything.
 */
export function unresolvedTooLong(
  league: EntrantLeague,
  m: Pick<
    WatchedEntrants,
    'firstPaid' | 'close' | 'scheduledClose' | 'entrantIds'
  >,
  read: EntrantObservation | undefined,
  now: number
) {
  if (m.firstPaid !== null) return false
  if (read?.kind === 'cancel') return false
  if (
    read?.kind === 'winner' &&
    entrantWinnerIndex(league, m.entrantIds, read.id) >= 0
  )
    return false
  // A reschedule after trading closed only updates the scheduled close.
  const closes = [m.close, m.scheduledClose]
  if (read?.kind === 'scheduled') closes.push(read.close)
  const close = Math.max(
    ...closes.filter((c): c is number => Number.isSafeInteger(c))
  )
  const wait =
    read?.kind === 'live' ? BDL_LIVE_NO_RESULT_NA_MS : BDL_NO_RESULT_NA_MS
  return Number.isSafeInteger(close) && now - close >= wait
}

export async function pollFundedEntrants(
  pg: SupabaseDirectClient,
  league: EntrantLeague,
  read: (markets: FundedEntrants[]) => Promise<Map<string, EntrantObservation>>,
  afterId = '',
  active = isSportsBdlEnabled,
  canStartRead = active
) {
  if (!active()) return ''
  const now = Date.now()
  const type = league === 'pga' ? 'winner' : 'moneyline'
  const funded = {
    sportsProvider: 'bdl' as const,
    sportsLeagueKey: league,
    sportsMarketType: type,
    sportsStartKnown: true,
  }
  const markets = await pg.manyOrNone<WatchedEntrants>(
    `select c.id, data->>'sportsEventId' as "eventId", data->>'sportsCompetitionId' as competition,
      data->'sportsScheduledCloseTime' as "scheduledClose", data->>'sportsStartTimestamp' as start, (extract(epoch from close_time)*1000)::double precision as close,
      data->'sportsEntrantEvent'->'parentId' as "parentId", data->'sportsEntrantEvent'->'season' as season,
      case when data->>'sportsAwayTeam' is not null and data->>'sportsHomeTeam' is not null
        then jsonb_build_array(data->'sportsAwayTeam',data->'sportsHomeTeam') end as "entrantNames",
      data->'sportsFundedAnswerIds' as "nativeIds", data->'sportsEntrantIds' as "entrantIds",
      (first_paid.value #>> '{}')::double precision as "firstPaid"
      from contracts c cross join lateral (select case when data ? 'sportsFinalObservation' then ${nbaFirstResolution} end as value) first_paid
      where c.id > $1 and creator_id=any($2) and data @> $3::jsonb and token='MANA' and visibility='public'
        and deleted is not true and coalesce(data->'sportsFixture','false'::jsonb)='false'::jsonb
        and mechanism in ${MULTI_CPMM_MECHANISMS_SQL}
        and jsonb_typeof(data->'sportsEntrantEvent')='object' and jsonb_typeof(data->'sportsEntrantIds')='array'
        and jsonb_typeof(data->'sportsFundedAnswerIds')='array'
        and ((resolution is null and data->>'isResolved' is distinct from 'true'
              and not data ? 'sportsFinalObservation' and not data ? 'sportsPendingCorrection')
          or (data ? 'sportsFinalObservation'
              and first_paid.value between to_jsonb($4::bigint - $5::bigint) and to_jsonb($4::bigint)))
      order by c.id limit 50`,
    [
      afterId,
      MANIFOLD_SPORTS_USER_IDS,
      JSON.stringify(funded),
      now,
      NBA_CORRECTION_WINDOW_MS,
    ]
  )
  const groups = new Map<string, WatchedEntrants[]>()
  const visited = new Set<string>()
  for (const m of markets) {
    if (
      !Number.isSafeInteger(m.parentId) ||
      !Number.isSafeInteger(m.season) ||
      !Number.isFinite(parseSportsKickoffMs(m.start)) ||
      !Number.isSafeInteger(m.close) ||
      m.entrantIds.length !== m.nativeIds.length
    ) {
      visited.add(m.id)
      continue
    }
    const key = m.season + '-' + (league === 'pga' ? 'calendar' : m.parentId)
    const group = groups.get(key)
    if (group) group.push(m)
    else groups.set(key, [m])
  }
  for (const [groupKey, group] of groups) {
    if (!active() || !canStartRead()) break
    const started = Date.now()
    let results: Map<string, EntrantObservation>
    const readKey = `${league} ${groupKey}`
    try {
      results = await read(
        group.map((m) => ({ ...m, hasOfficialResult: m.firstPaid !== null }))
      )
      readFailures.succeed(readKey)
    } catch (error) {
      for (const m of group) visited.add(m.id)
      readFailures.fail(
        readKey,
        `[sports-bdl] participant results unavailable for ${readKey}: ${error}`,
        {
          props: { league, parentId: group[0].parentId },
          escalate: isProviderAuthFailure(error),
        }
      )
      continue
    }
    for (const m of group) {
      if (!active()) break
      visited.add(m.id)
      const read = results.get(m.eventId)
      const observation = unresolvedTooLong(league, m, read, Date.now())
        ? ({ kind: 'cancel' } as const)
        : read
      if (!observation) continue
      const binding = {
        sportsEntrantIds: m.entrantIds,
        sportsFundedAnswerIds: m.nativeIds,
      }
      const identity = {
        ...funded,
        ...binding,
        sportsEventId: m.eventId,
        sportsCompetitionId: m.competition,
        sportsStartTimestamp: m.start,
        sportsEntrantEvent: { parentId: m.parentId, season: m.season },
      }
      const received = Date.now()
      const terminal =
        observation.kind === 'cancel' || observation.kind === 'winner'
      const score: SportsLiveScore = {
        sportsHomeScore: null,
        sportsAwayScore: null,
        sportsLiveMinute: null,
        sportsLiveStatus:
          observation.kind === 'winner'
            ? 'FINISHED'
            : observation.kind === 'cancel'
            ? 'CANCELLED'
            : observation.kind === 'scheduled'
            ? 'SCHEDULED'
            : 'IN_PLAY',
        sportsLiveUpdatedTime: received,
      }
      try {
        if (
          observation.kind === 'winner' &&
          entrantWinnerIndex(league, m.entrantIds, observation.id) < 0
        ) {
          if (m.firstPaid === null)
            await updateSportsScore(
              pg,
              m.id,
              { ...score, sportsLiveStatus: 'PAUSED' },
              {
                identity,
                readStartedAt: started,
                closeOnFinal: { closeTime: m.close },
              }
            )
          continue
        }
        if (m.firstPaid !== null) {
          if (!terminal) continue
          const patch = { ...score, sportsOfficialWinner: observation }
          await recordNbaResultCheck(
            pg,
            m.id,
            identity,
            patch,
            started,
            binding,
            m.firstPaid
          )
        } else if (terminal) {
          const patch = { ...score, sportsOfficialWinner: observation }
          await updateSportsScore(
            pg,
            m.id,
            { ...patch, sportsFinalObservation: { ...identity, ...patch } },
            {
              identity,
              readStartedAt: started,
              closeOnFinal: { closeTime: m.close },
            }
          )
        } else if (observation.kind === 'live') {
          await updateSportsScore(
            pg,
            m.id,
            { ...score },
            { identity, readStartedAt: started }
          )
        } else if (
          Number.isSafeInteger(observation.start) &&
          Number.isSafeInteger(observation.close) &&
          observation.close >= observation.start &&
          (observation.start !== parseSportsKickoffMs(m.start) ||
            observation.close !== m.scheduledClose ||
            observation.resumptionTime !== undefined)
        ) {
          const patch = {
            ...score,
            sportsStartTimestamp: new Date(observation.start).toISOString(),
            sportsScheduledCloseTime: observation.close,
            ...(Number.isSafeInteger(observation.resumptionTime)
              ? { sportsResumptionTime: observation.resumptionTime }
              : {}),
          }
          await updateSportsScore(pg, m.id, patch, {
            identity,
            readStartedAt: started,
            rescheduledClose: observation.close,
          })
        }
      } catch {
        log.error('[sports-bdl] participant result write failed', {
          league,
          contractId: m.id,
        })
      }
    }
  }
  const next = markets.findIndex((m) => !visited.has(m.id))
  if (next >= 0) return next === 0 ? afterId : markets[next - 1].id
  return markets.length === 50 ? markets[49].id : ''
}
